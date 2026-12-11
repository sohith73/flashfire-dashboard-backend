import axios from 'axios';
import { JobModel } from '../../Schema_Models/JobModel.js';
import { agentModeEmails, getAiResumeConfig } from '../../Schema_Models/AiResumeConfig.js';
import { DiscordConnect } from '../../Utils/DiscordConnect.js';
import { composeOptimizationJobDescription } from '../../Utils/resumeOptimizationPrompt.js';
import {
  AGENT_JOB_ENGINES,
  INVALID_RESUME_SKIP_REASON,
  MAX_ATTEMPTS,
  NO_RESUME_SKIP_REASON,
  RESUME_API_URL,
  REQUEST_TIMEOUT_MS,
  fetchBaseResume,
  markOptimizationFailed,
  markOptimizationSkipped,
  prepareBaseResumeForAI,
  releaseExpiredAgentLeases,
  restoreProtectedSections,
  saveOptimizedResume
} from './optimizedResumeSave.js';
import { claimNextWork } from '../../Utils/coverLetterQueue.js';
import {
  claimNextCoverLetterJob,
  enqueueCoverLetterIfEligible,
  markCoverLetterFailed,
  processCoverLetterJob,
  recoverStaleCoverLetterJobs
} from '../../Utils/coverLetterAutoWriter.js';

// ─── Configuration ───────────────────────────────────────────────────
const POLL_INTERVAL_MS = parseInt(process.env.AUTO_OPT_POLL_INTERVAL_MS) || 10000;
const DELAY_BETWEEN_JOBS_MS = parseInt(process.env.AUTO_OPT_DELAY_BETWEEN_JOBS_MS) || 5000;
const WORKER_ENABLED = process.env.AUTO_OPT_ENABLED !== 'false';
const STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const DISCORD_ERROR_URL = process.env.DISCORD_OPTIMIZATION_ERROR_URL;
// Cover letter jobs are one gpt-4o-mini call each, so a shorter gap is enough.
const COVER_LETTER_DELAY_MS = parseInt(process.env.AUTO_OPT_CL_DELAY_MS) || 2000;
// Agent sessions can die without telling us, so expired leases are swept on
// the poll loop too, not only at startup. Once a minute is plenty for a
// 15 minute lease.
const LEASE_SWEEP_INTERVAL_MS = 60 * 1000;

let isProcessing = false;
let workerRunning = false;
let pollTimer = null;
let lastLeaseSweepAt = 0;

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ─── Discord Error Notification ─────────────────────────────────────
async function sendOptimizationError({ job, stage, error, attempts, isPermanent }) {
  if (!DISCORD_ERROR_URL) return;
  try {
    const status = isPermanent ? '🔴 PERMANENTLY FAILED' : `🟡 RETRY (attempt ${attempts}/${MAX_ATTEMPTS})`;
    const geminiInfo = error?.response?.data
      ? `\nGemini Response: ${JSON.stringify(error.response.data).slice(0, 300)}`
      : '';
    const statusCode = error?.response?.status ? `\nHTTP Status: ${error.response.status}` : '';

    const message =
      `\n━━━ Optimization Error ━━━` +
      `\n${status}` +
      `\n\n📋 Job Card Details:` +
      `\n• Job ID: ${job._id}` +
      `\n• Job Title: ${job.jobTitle || 'N/A'}` +
      `\n• Company: ${job.companyName || 'N/A'}` +
      `\n• Client (userID): ${job.userID || 'N/A'}` +
      `\n• Job ID (external): ${job.jobID || 'N/A'}` +
      `\n\n⚠️ Error Details:` +
      `\n• Stage: ${stage}` +
      `\n• Error: ${(error?.message || String(error)).slice(0, 400)}` +
      statusCode +
      geminiInfo +
      `\n\n🕐 Time: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` +
      `\n━━━━━━━━━━━━━━━━━━━━━━━━`;

    await Promise.race([
      DiscordConnect(DISCORD_ERROR_URL, message),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Discord timeout')), 3000))
    ]);
  } catch (discordErr) {
    console.error('[AutoOptWorker] Failed to send Discord error notification:', discordErr.message);
  }
}

// ─── Stale Job Recovery ──────────────────────────────────────────────
async function recoverStaleJobs() {
  const cutoff = new Date(Date.now() - STALE_THRESHOLD_MS);
  const result = await JobModel.updateMany(
    {
      'autoOptimization.status': 'processing',
      'autoOptimization.startedAt': { $lt: cutoff },
      // An agent can legitimately hold a job longer than 5 minutes, and this
      // worker restarting says nothing about the agent. Those jobs come back
      // through their lease instead (releaseExpiredAgentLeases below).
      'autoOptimization.engine': { $nin: AGENT_JOB_ENGINES }
    },
    {
      $set: {
        'autoOptimization.status': 'pending',
        'autoOptimization.error': 'Recovered from stale processing state (worker restart)'
      }
    }
  );
  if (result.modifiedCount > 0) {
    console.log(`[AutoOptWorker] Recovered ${result.modifiedCount} stale processing job(s)`);
  }
  await sweepAgentLeases({ force: true });
  try {
    await recoverStaleCoverLetterJobs();
  } catch (err) {
    console.error('[AutoOptWorker] Cover letter stale recovery failed:', err?.message || err);
  }
}

async function sweepAgentLeases({ force = false } = {}) {
  if (!force && Date.now() - lastLeaseSweepAt < LEASE_SWEEP_INTERVAL_MS) return;
  lastLeaseSweepAt = Date.now();
  try {
    await releaseExpiredAgentLeases();
  } catch (err) {
    console.error('[AutoOptWorker] Agent lease sweep failed:', err?.message || err);
  }
}

// ─── Claim Next Pending Job (Atomic) ─────────────────────────────────
// Agent-mode clients (claude/codex) are left for the agent. The lookup throws
// on a DB error, which skips this tick instead of claiming their jobs.
async function claimNextJob() {
  const agentEmails = await agentModeEmails();
  // userID casing is not normalized on every insert path, so match
  // case-insensitively. The agent set is a handful of clients.
  const userFilter = agentEmails.size
    ? { userID: { $nin: [...agentEmails].map((e) => new RegExp(`^${escapeRegex(e)}$`, 'i')) } }
    : {};
  return JobModel.findOneAndUpdate(
    {
      ...userFilter,
      'autoOptimization.status': 'pending',
      'autoOptimization.attempts': { $lt: MAX_ATTEMPTS },
      jobDescription: { $exists: true, $nin: [null, ''] },
      'optimizedResume.hasResume': { $ne: true },
      $or: [
        { 'autoOptimization.retryAfter': { $exists: false } },
        { 'autoOptimization.retryAfter': null },
        { 'autoOptimization.retryAfter': { $lte: new Date() } }
      ]
    },
    {
      $set: {
        'autoOptimization.status': 'processing',
        'autoOptimization.startedAt': new Date(),
        // A job an agent once held keeps its engine; reset it so the stale
        // recovery above treats this claim as the worker's.
        'autoOptimization.engine': 'gemini',
        'autoOptimization.claimedBy': '',
        'autoOptimization.leaseUntil': null
      },
      $inc: { 'autoOptimization.attempts': 1 }
    },
    { new: true, sort: { _id: 1 } }
  ).lean();
}

// ─── Mark Job as Failed (with backoff) ───────────────────────────────
async function markFailed(jobId, errorMessage, attempts) {
  await markOptimizationFailed(jobId, errorMessage, attempts);
}

// ─── Mark Job as Skipped (permanent, no retry) ──────────────────────
async function markSkipped(jobId, reason) {
  await markOptimizationSkipped(jobId, reason);
}

// ─── Process a Single Job ────────────────────────────────────────────
async function processJob(job) {
  const tag = `[AutoOptWorker] [${job.userID}] [${job._id}]`;
  console.log(
    `${tag} Starting optimization for "${job.jobTitle}" at ${job.companyName} (addedBy: ${job.addedBy || '—'})`
  );
  const startMs = Date.now();

  // Step 1: Fetch user's resume from gemini microservice
  const resumeData = await fetchBaseResume(job.userID);
  if (!resumeData) {
    await markSkipped(job._id, NO_RESUME_SKIP_REASON);
    console.log(`${tag} Skipped: no resume assigned`);
    return;
  }

  if (!resumeData.personalInfo) {
    await markSkipped(job._id, INVALID_RESUME_SKIP_REASON);
    console.log(`${tag} Skipped: invalid resume data`);
    return;
  }

  // Step 2: Prepare filtered resume (mirrors frontend logic from JobModal.tsx)
  const prepared = prepareBaseResumeForAI(resumeData);
  const { resumeId: mongoResumeIndexId, resumePayload, checkboxStates, filteredResume } = prepared;

  // Warn when checkboxStates is missing — this means user section preferences
  // (showProjects, showLeadership, etc.) will fall back to defaults instead of
  // the user's actual choices. This usually means the Gemini microservice isn't
  // returning checkboxStates for this user's resume.
  if (!prepared.hasCheckboxStates) {
    console.warn(
      `${tag} checkboxStates missing from resume — using defaults (showSummary=true, showProjects=false, showLeadership=false). ` +
      `User's section preferences will NOT be applied for this optimization.`
    );
  }

  // The client's own instructions ride along after the house rules. A lookup
  // failure fails the attempt: optimizing without them would look fine and
  // ignore what the operator asked for.
  let clientPrompt = '';
  try {
    clientPrompt = (await getAiResumeConfig(job.userID))?.prompt || '';
  } catch (err) {
    err._stage = 'Client Prompt Lookup';
    throw err;
  }

  // Step 3: Call optimize-with-gemini (resume_id triggers Discord/token tracking when configured)
  const optimizeBody = {
    resume_data: filteredResume,
    job_description: composeOptimizationJobDescription(job.jobDescription, clientPrompt)
  };
  if (mongoResumeIndexId) {
    optimizeBody.resume_id = String(mongoResumeIndexId).trim();
  }

  try {
    var optimizeRes = await axios.post(
      `${RESUME_API_URL}/api/optimize-with-gemini`,
      optimizeBody,
      { timeout: REQUEST_TIMEOUT_MS }
    );
  } catch (err) {
    err._stage = 'Gemini Optimization API';
    throw err;
  }

  const optimizedData = optimizeRes.data;
  if (!optimizedData || (!optimizedData.summary && !optimizedData.workExperience)) {
    const err = new Error('Optimization returned empty/invalid data');
    err._stage = 'Gemini Optimization Response Validation';
    throw err;
  }

  restoreProtectedSections(resumePayload, optimizedData, { checkboxStates, tag, engineLabel: 'Gemini' });

  // Steps 4 and 5: upload to R2, then write the job card.
  const r2Result = await saveOptimizedResume({
    job,
    baseResume: prepared,
    optimizedData,
    engine: 'gemini'
  });

  const durationSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log(`${tag} Completed in ${durationSec}s. R2 key: ${r2Result.resumeDataKey}`);

  // Executive clients with a base letter get this card's cover letter queued.
  // Never throws: the resume above is saved whatever happens here.
  await enqueueCoverLetterIfEligible(job, { reason: 'auto-optimized resume saved' });
}

// ─── Process a Single Cover Letter Job ──────────────────────────────
// Errors only ever write coverLetterOptimization, never autoOptimization.
async function runCoverLetterJob(job) {
  try {
    await processCoverLetterJob(job);
  } catch (err) {
    const attempts = job.coverLetterOptimization?.attempts || 1;
    console.error(
      `[AutoOptWorker] [${job.userID}] [${job._id}] Cover letter attempt ${attempts} failed: ${err?.message || err}`
    );
    try {
      await markCoverLetterFailed(job._id, err?.message || String(err), attempts);
    } catch (markErr) {
      console.error(`[AutoOptWorker] Could not record the cover letter failure for ${job._id}:`, markErr?.message || markErr);
    }
  }
}

// ─── Polling Loop ────────────────────────────────────────────────────
async function pollLoop() {
  if (!workerRunning) return;

  await sweepAgentLeases();

  try {
    // Resume jobs first; a cover letter job only when no resume job is claimable.
    const work = await claimNextWork({
      claimResume: claimNextJob,
      claimCoverLetter: claimNextCoverLetterJob
    });
    if (work?.kind === 'cover-letter') {
      isProcessing = true;
      await runCoverLetterJob(work.job);
      isProcessing = false;
      pollTimer = setTimeout(pollLoop, COVER_LETTER_DELAY_MS);
      return;
    }
    const job = work?.job || null;
    if (job) {
      isProcessing = true;
      try {
        await processJob(job);
      } catch (err) {
        const attempts = job.autoOptimization?.attempts || 1;
        const isPermanent = attempts >= MAX_ATTEMPTS;
        await markFailed(job._id, err.message, attempts);
        await sendOptimizationError({
          job,
          stage: err._stage || 'Unknown Stage',
          error: err,
          attempts,
          isPermanent
        });
      }
      isProcessing = false;
      // Short delay between consecutive jobs to avoid overloading Gemini
      pollTimer = setTimeout(pollLoop, DELAY_BETWEEN_JOBS_MS);
    } else {
      // No pending jobs — wait before checking again
      pollTimer = setTimeout(pollLoop, POLL_INTERVAL_MS);
    }
  } catch (err) {
    console.error('[AutoOptWorker] Poll loop error:', err.message);
    isProcessing = false;
    pollTimer = setTimeout(pollLoop, POLL_INTERVAL_MS);
  }
}

// ─── Public API ──────────────────────────────────────────────────────
export function startAutoOptimizationWorker() {
  if (!WORKER_ENABLED) {
    console.log('[AutoOptWorker] Disabled (AUTO_OPT_ENABLED=false)');
    return;
  }
  if (workerRunning) {
    console.log('[AutoOptWorker] Already running');
    return;
  }

  workerRunning = true;

  const nodeEnv = String(process.env.NODE_ENV || '').toLowerCase();
  if (nodeEnv === 'production' && /localhost|127\.0\.0\.1/i.test(RESUME_API_URL)) {
    console.warn(
      '[AutoOptWorker] RESUME_API_URL points to localhost/127.0.0.1 while NODE_ENV=production. ' +
        'Deployed dashboard hosts cannot reach your laptop — auto-optimization will stay "queued". ' +
        'Set RESUME_API_URL to your public Gemini resume API base URL.'
    );
  }

  console.log('[AutoOptWorker] Starting auto-optimization worker');
  console.log(`[AutoOptWorker] Config: poll=${POLL_INTERVAL_MS}ms, delay=${DELAY_BETWEEN_JOBS_MS}ms, maxAttempts=${MAX_ATTEMPTS}, timeout=${REQUEST_TIMEOUT_MS}ms`);
  console.log(`[AutoOptWorker] Gemini service: ${RESUME_API_URL}`);

  recoverStaleJobs()
    .then(() => pollLoop())
    .catch(err => {
      console.error('[AutoOptWorker] Failed to start:', err);
      workerRunning = false;
    });
}

export function stopAutoOptimizationWorker() {
  workerRunning = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  console.log('[AutoOptWorker] Stopped');
}

export function getWorkerStatus() {
  return {
    running: workerRunning,
    processing: isProcessing,
    enabled: WORKER_ENABLED,
    config: {
      pollIntervalMs: POLL_INTERVAL_MS,
      delayBetweenJobsMs: DELAY_BETWEEN_JOBS_MS,
      maxAttempts: MAX_ATTEMPTS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      geminiServiceUrl: RESUME_API_URL
    }
  };
}
