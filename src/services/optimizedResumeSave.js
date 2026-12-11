// Everything an optimized resume goes through between "the base resume" and
// "saved on the job card", shared by the two engines that write one:
//
//   gemini         src/services/autoOptimizationWorker.js calls the Gemini
//                  resume service itself
//   claude, codex  an external agent session optimizes the resume and posts it
//                  to Controllers/AiResumeAgent.js
//
// Both paths must strip the same sections before the AI sees them, restore the
// same operator-owned sections afterwards and write the same job fields, or the
// job card, the PDF and the diff view drift apart depending on who wrote it.

import axios from 'axios';
import { JobModel } from '../../Schema_Models/JobModel.js';
import { sanitizeSectionTitles } from '../../Utils/sectionTitles.js';

export const RESUME_API_URL = process.env.RESUME_API_URL || 'http://localhost:5000';
export const MAX_ATTEMPTS = parseInt(process.env.AUTO_OPT_MAX_ATTEMPTS) || 3;
export const REQUEST_TIMEOUT_MS = parseInt(process.env.AUTO_OPT_REQUEST_TIMEOUT_MS) || 120000;

// Mirrors the AGENT_ENGINES export of Schema_Models/AiResumeConfig.js. Kept
// here as a literal so the worker's queries do not depend on that model.
export const AGENT_JOB_ENGINES = Object.freeze(['claude', 'codex']);

export const NO_RESUME_SKIP_REASON = 'No resume assigned to user';
export const INVALID_RESUME_SKIP_REASON = 'Invalid resume data (missing personalInfo)';

export const DEFAULT_SECTION_ORDER = [
  'personalInfo', 'summary', 'workExperience', 'projects',
  'leadership', 'skills', 'education', 'publications', 'therapeuticAreas'
];

// Operator-entered sections: never sent to the AI, always copied back from the base.
const OPERATOR_SECTIONS = ['certifications', 'therapeuticAreas', 'customSections'];

function hasStableId(entry) {
  return entry && entry.id !== undefined && entry.id !== null && entry.id !== '';
}

/** Pair workExperience or skills rows: match by id first, then zip remaining in order. */
function pairRowsByIdThenIndex(origArr, optArr) {
  const orig = Array.isArray(origArr) ? origArr : [];
  const opt = Array.isArray(optArr) ? optArr : [];
  const pairedOrigIdx = new Set();
  const pairedOptIdx = new Set();
  const pairs = [];

  orig.forEach((o, oi) => {
    if (!hasStableId(o)) return;
    const idStr = String(o.id);
    const j = opt.findIndex(
      (p, idx) => !pairedOptIdx.has(idx) && hasStableId(p) && String(p.id) === idStr
    );
    if (j >= 0) {
      pairs.push({ orig: o, opt: opt[j] });
      pairedOrigIdx.add(oi);
      pairedOptIdx.add(j);
    }
  });

  const unpairedOrig = orig.filter((_, i) => !pairedOrigIdx.has(i));
  const unpairedOpt = opt.filter((_, i) => !pairedOptIdx.has(i));
  const len = Math.max(unpairedOrig.length, unpairedOpt.length);
  for (let k = 0; k < len; k++) {
    pairs.push({ orig: unpairedOrig[k], opt: unpairedOpt[k] });
  }

  return pairs;
}

function diffWorkExperienceEntry(orig, opt) {
  const originals = {};
  const changes = {};
  let hasChanges = false;
  if (!orig || !opt) {
    return { hasChanges: false, originals, changes, id: orig?.id ?? opt?.id };
  }
  ['position', 'company', 'duration', 'location', 'roleType'].forEach((field) => {
    if (orig[field] !== opt[field]) {
      originals[field] = orig[field];
      changes[field] = opt[field];
      hasChanges = true;
    }
  });
  if (JSON.stringify(orig.responsibilities) !== JSON.stringify(opt.responsibilities)) {
    originals.responsibilities = [...(orig.responsibilities || [])];
    changes.responsibilities = [...(opt.responsibilities || [])];
    hasChanges = true;
  }
  return { hasChanges, originals, changes, id: orig.id };
}

function deepCloneDiff(val) {
  if (val === undefined) return val;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return val;
  }
}

/** Sections compared as full before/after (same idea as Optimizer granular diff, but always merged). */
const EXTRA_CHANGE_SECTION_KEYS = ['projects', 'leadership', 'education', 'publications'];

/**
 * Build changesMade aligned with JobModal getChangedFieldsOnly() (same shapes for UI).
 * @param {object} baselineForDiff - Same fields as sent to optimize API (e.g. summary from filtered resume).
 * @param {object} optimizedData - Parsed optimize-with-gemini response.
 */
function buildOptimizationChangesMade(baselineForDiff, optimizedData) {
  const startingContent = {};
  const finalChanges = {};

  if (!baselineForDiff || !optimizedData) {
    return {
      startingContent: { summary: baselineForDiff?.summary ?? '' },
      finalChanges: { summary: optimizedData?.summary ?? '' },
      timestamp: new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }),
      changedSections: ['summary'],
      source: 'auto-optimization'
    };
  }

  const origPI = baselineForDiff.personalInfo || {};
  const optPI = optimizedData.personalInfo || {};
  const personalInfoChanged = Object.keys(origPI).filter((key) => origPI[key] !== optPI[key]);
  if (personalInfoChanged.length > 0) {
    startingContent.personalInfo = {};
    finalChanges.personalInfo = {};
    personalInfoChanged.forEach((key) => {
      startingContent.personalInfo[key] = origPI[key];
      finalChanges.personalInfo[key] = optPI[key];
    });
  }

  if ((baselineForDiff.summary || '') !== (optimizedData.summary || '')) {
    startingContent.summary = baselineForDiff.summary || '';
    finalChanges.summary = optimizedData.summary || '';
  }

  const changedWorkExp = [];
  for (const { orig, opt } of pairRowsByIdThenIndex(
    baselineForDiff.workExperience,
    optimizedData.workExperience
  )) {
    const { hasChanges, originals, changes, id } = diffWorkExperienceEntry(orig, opt);
    if (hasChanges && orig && opt) {
      changedWorkExp.push({ id, original: originals, optimized: changes });
    } else if (orig && !opt) {
      changedWorkExp.push({
        id: orig.id,
        original: {
          ...['position', 'company', 'duration', 'location', 'roleType'].reduce((acc, f) => {
            acc[f] = orig[f];
            return acc;
          }, {}),
          responsibilities: [...(orig.responsibilities || [])]
        },
        optimized: {}
      });
    } else if (!orig && opt) {
      changedWorkExp.push({
        id: opt.id,
        original: {},
        optimized: {
          ...['position', 'company', 'duration', 'location', 'roleType'].reduce((acc, f) => {
            acc[f] = opt[f];
            return acc;
          }, {}),
          responsibilities: [...(opt.responsibilities || [])]
        }
      });
    }
  }

  if (changedWorkExp.length > 0) {
    startingContent.workExperience = changedWorkExp.map((item) => ({
      id: item.id,
      ...item.original
    }));
    finalChanges.workExperience = changedWorkExp.map((item) => ({
      id: item.id,
      ...item.optimized
    }));
  }

  const changedSkills = [];
  for (const { orig, opt } of pairRowsByIdThenIndex(baselineForDiff.skills, optimizedData.skills)) {
    if (orig && opt && (orig.category !== opt.category || orig.skills !== opt.skills)) {
      changedSkills.push({
        id: orig.id,
        original: { category: orig.category, skills: orig.skills },
        optimized: { category: opt.category, skills: opt.skills }
      });
    } else if (orig && !opt) {
      changedSkills.push({
        id: orig.id,
        original: { category: orig.category, skills: orig.skills },
        optimized: { category: '', skills: '' }
      });
    } else if (!orig && opt) {
      changedSkills.push({
        id: opt.id,
        original: { category: '', skills: '' },
        optimized: { category: opt.category, skills: opt.skills }
      });
    }
  }

  if (changedSkills.length > 0) {
    startingContent.skills = changedSkills.map((item) => ({
      id: item.id,
      ...item.original
    }));
    finalChanges.skills = changedSkills.map((item) => ({
      id: item.id,
      ...item.optimized
    }));
  }

  // Always surface projects / leadership / education / publications when JSON differs
  // (granular pass above only covers summary, WE, skills, PI - not these sections).
  for (const key of EXTRA_CHANGE_SECTION_KEYS) {
    const a = baselineForDiff[key];
    const b = optimizedData[key];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      startingContent[key] = deepCloneDiff(a);
      finalChanges[key] = deepCloneDiff(b);
    }
  }

  // Safety net: if row-level diff missed WE/skills/summary, store full section (reorder, edge cases).
  if (
    !startingContent.workExperience &&
    JSON.stringify(baselineForDiff.workExperience) !== JSON.stringify(optimizedData.workExperience)
  ) {
    startingContent.workExperience = deepCloneDiff(baselineForDiff.workExperience);
    finalChanges.workExperience = deepCloneDiff(optimizedData.workExperience);
  }
  if (
    !startingContent.skills &&
    JSON.stringify(baselineForDiff.skills) !== JSON.stringify(optimizedData.skills)
  ) {
    startingContent.skills = deepCloneDiff(baselineForDiff.skills);
    finalChanges.skills = deepCloneDiff(optimizedData.skills);
  }
  if (
    !startingContent.summary &&
    JSON.stringify(baselineForDiff.summary ?? '') !== JSON.stringify(optimizedData.summary ?? '')
  ) {
    startingContent.summary = baselineForDiff.summary ?? '';
    finalChanges.summary = optimizedData.summary ?? '';
  }

  // Last resort: nothing detected at all - compare core keys as full snapshots.
  if (Object.keys(startingContent).length === 0) {
    const structuralKeys = ['personalInfo', 'summary', 'workExperience', 'skills'];
    for (const key of structuralKeys) {
      const a = baselineForDiff[key];
      const b = optimizedData[key];
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        startingContent[key] = deepCloneDiff(a);
        finalChanges[key] = deepCloneDiff(b);
      }
    }
  }

  const changedSections = Object.keys(startingContent);

  return {
    startingContent,
    finalChanges,
    timestamp: new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }),
    changedSections,
    source: 'auto-optimization'
  };
}

export { buildOptimizationChangesMade };

// ─── Base resume ──────────────────────────────────────────────────────

/**
 * The client's base resume from the resume service (another cluster).
 * Resolves to null when the client has no resume assigned (404). Any other
 * failure throws with err._stage set, so the caller can retry or report it.
 */
export async function fetchBaseResume(email, { http = axios } = {}) {
  try {
    const res = await http.post(
      `${RESUME_API_URL}/api/resume-by-email`,
      { email },
      { timeout: REQUEST_TIMEOUT_MS }
    );
    // An empty 200 is not "no resume": the caller's personalInfo check
    // reports it as invalid, as the worker always has.
    return res.data || {};
  } catch (err) {
    if (err.response?.status === 404) return null;
    err._stage = 'Resume Fetch (Gemini microservice)';
    throw err;
  }
}

/**
 * Split the resume service response into what the AI may see and what it may
 * not. Mirrors the frontend logic in JobModal.tsx.
 * @returns {{ resumeId, resumePayload, checkboxStates, hasCheckboxStates: boolean, filteredResume }}
 *   resumePayload is the full base minus the service envelope; filteredResume
 *   is the copy sent to the AI.
 */
export function prepareBaseResumeForAI(base) {
  // Strip microservice envelope fields, they do not belong in resume_json.
  const { resumeId, firstName, lastName, ...resumePayload } = base || {};
  const checkboxStates = resumePayload.checkboxStates || {};

  const filteredResume = {
    ...resumePayload,
    summary: checkboxStates.showSummary !== false ? resumePayload.summary : '',
    projects: checkboxStates.showProjects ? resumePayload.projects : [],
    leadership: checkboxStates.showLeadership ? resumePayload.leadership : [],
    // Skills switched off in the builder: not sent to the AI, so it cannot change them.
    skills: checkboxStates.showSkills !== false ? resumePayload.skills : [],
    publications: resumePayload.publications || []
  };
  for (const field of OPERATOR_SECTIONS) delete filteredResume[field];

  return {
    resumeId,
    resumePayload,
    checkboxStates,
    hasCheckboxStates: Boolean(base && base.checkboxStates),
    filteredResume
  };
}

// ─── After the AI ─────────────────────────────────────────────────────

/**
 * Put back what the AI must never change, in place, and return `optimized`.
 *
 * @param {object} baseResume  prepared.resumePayload (the unfiltered base)
 * @param {object} optimized   the AI's resume JSON
 * @param {{ checkboxStates?: object, tag?: string, engineLabel?: string }} flags
 */
// Fields an agent result may not change, copied back from what it was given.
// The Gemini path gets the same guarantee inside the resume service (its rules
// plus its own location restore); an agent session has no such guard, so the
// server enforces the rule list it hands out (Utils/aiResumeAgentRules.js
// rule 5) instead of trusting the session to follow it.
const AGENT_PINNED_SECTIONS = ['personalInfo', 'education', 'publications', 'projects', 'leadership'];
const AGENT_PINNED_ROLE_FIELDS = ['position', 'company', 'duration', 'location', 'roleType'];

/**
 * Put back every field an agent must not touch. `given` is the resume JSON the
 * agent was sent (prepareBaseResumeForAI().filteredResume). Mutates and
 * returns `optimized`; returns the list of fields it had to restore.
 */
export function pinAgentImmutableFields(given, optimized) {
  const base = given || {};
  const restored = [];
  for (const field of AGENT_PINNED_SECTIONS) {
    if (base[field] === undefined) continue;
    if (JSON.stringify(optimized[field]) !== JSON.stringify(base[field])) restored.push(field);
    optimized[field] = base[field];
  }
  const baseRoles = Array.isArray(base.workExperience) ? base.workExperience : [];
  const roles = Array.isArray(optimized.workExperience) ? optimized.workExperience : [];
  baseRoles.forEach((baseRole, i) => {
    if (!baseRole) return;
    const hasId = baseRole.id !== undefined && baseRole.id !== null && baseRole.id !== '';
    const role = hasId ? roles.find((r) => r && r.id != null && String(r.id) === String(baseRole.id)) : roles[i];
    if (!role) return;
    for (const f of AGENT_PINNED_ROLE_FIELDS) {
      if (baseRole[f] === undefined || role[f] === baseRole[f]) continue;
      restored.push(`workExperience ${hasId ? `id ${baseRole.id}` : `[${i}]`} ${f}`);
      role[f] = baseRole[f];
    }
  });
  return restored;
}

export function restoreProtectedSections(baseResume, optimized, flags = {}) {
  const base = baseResume || {};
  const checkboxStates = flags.checkboxStates || {};
  const tag = flags.tag || '[OptimizedResumeSave]';
  const engineLabel = flags.engineLabel || 'Gemini';

  // Operator-entered facts are never rewritten by the AI (the resume builder
  // does the same in Optimizer.tsx). The model returns only what it echoes, so
  // a response without "certifications" would save an optimized resume that
  // has none, even though the base resume does.
  for (const field of OPERATOR_SECTIONS) {
    if (base[field] !== undefined) optimized[field] = base[field];
  }
  // Skills switched off: keep the client's original skills in the saved copy.
  if (checkboxStates.showSkills === false) optimized.skills = base.skills ?? [];

  // Guard: if the AI dropped work experience entries, restore the missing originals.
  // The prompt says to keep all entries but models sometimes ignore it.
  // We never save a result with fewer work experiences than the original.
  const origWorkExp = Array.isArray(base.workExperience) ? base.workExperience : [];
  const optWorkExp = Array.isArray(optimized.workExperience) ? optimized.workExperience : [];
  if (origWorkExp.length > 0 && optWorkExp.length < origWorkExp.length) {
    const survivedIds = new Set(
      optWorkExp.filter(e => e && e.id != null).map(e => String(e.id))
    );
    const droppedEntries = origWorkExp.filter(e => {
      if (e && e.id != null) return !survivedIds.has(String(e.id));
      // No id: an entry is dropped when the optimized array does not hold it.
      return optWorkExp.indexOf(e) === -1;
    });
    if (droppedEntries.length > 0) {
      console.warn(
        `${tag} ${engineLabel} dropped ${droppedEntries.length} work experience ` +
        `entr${droppedEntries.length === 1 ? 'y' : 'ies'} ` +
        `(original: ${origWorkExp.length}, returned: ${optWorkExp.length}). ` +
        `Restoring originals: ${droppedEntries.map(e => e.position || e.company || e.id).join(', ')}`
      );
      // Append dropped originals at the end so nothing is lost
      optimized.workExperience = [...optWorkExp, ...droppedEntries];
    }
  }
  return optimized;
}

/**
 * Upload the optimized resume to R2 and mark the job completed.
 *
 * @param {object} args
 * @param {object} args.job            the job document (lean)
 * @param {object} args.baseResume     the result of prepareBaseResumeForAI
 * @param {object} args.optimizedData  the AI's resume, already through restoreProtectedSections
 * @param {string} args.engine         'gemini' | 'claude' | 'codex'
 * @param {number} [args.attempts]     written to autoOptimization.attempts when given
 *                                     (the worker counts at claim time, agents at save time)
 * @param {object} [args.filter]       extra conditions on the final write; when it
 *                                     matches nothing the save throws with code 'lease_lost'
 * @param {object} [deps]              { uploadJSON, Job } for tests
 * @returns {Promise<{ resumeDataKey: string, version: number }>}
 */
export async function saveOptimizedResume(
  { job, baseResume, optimizedData, engine, attempts, filter },
  deps = {}
) {
  const Job = deps.Job || JobModel;
  // Loaded on first use: r2Storage reads .env when imported, which nothing
  // that only needs the pure helpers here should trigger.
  const uploadJSON = deps.uploadJSON || (await import('../../Utils/r2Storage.js')).uploadJSONToR2;
  const { resumePayload, checkboxStates, filteredResume } = baseResume;

  const r2Result = await uploadJSON(optimizedData, {
    clientName: job.userID,
    jobID: job.jobID || job._id.toString(),
    folder: 'flashfirejobs'
  });
  if (!r2Result.success) {
    const err = new Error(`R2 upload failed: ${r2Result.error || 'unknown'}`);
    err._stage = 'R2 Storage Upload';
    throw err;
  }

  const sectionOrder = resumePayload.sectionOrder || DEFAULT_SECTION_ORDER;

  // Baseline must match the exact JSON sent to the AI.
  // The restored operator fields are unchanged by definition, so they belong in
  // the baseline too or the diff reports them as added.
  const baselineForDiff = { ...filteredResume };
  for (const field of OPERATOR_SECTIONS) {
    if (resumePayload[field] !== undefined) baselineForDiff[field] = resumePayload[field];
  }
  if (checkboxStates.showSkills === false) baselineForDiff.skills = resumePayload.skills ?? [];
  const changesMade = buildOptimizationChangesMade(baselineForDiff, optimizedData);

  const version = (job.optimizedResume?.version || 0) + 1;
  const set = {
    changesMade,
    optimizedResume: {
      resumeDataKey: r2Result.key,
      hasResume: true,
      showSummary: checkboxStates.showSummary !== false,
      showProjects: checkboxStates.showProjects || false,
      showLeadership: checkboxStates.showLeadership || false,
      showSkills: checkboxStates.showSkills !== false,
      showPublications: checkboxStates.showPublications || false,
      showTherapeuticAreas: checkboxStates.showTherapeuticAreas || false,
      version,
      createdAt: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
      sectionOrder,
      // The client's renamed headings, from their base resume.
      sectionTitles: sanitizeSectionTitles(resumePayload.sectionTitles),
      storageType: 'r2',
      engine
    },
    optimizedResumeSeen: false,
    'autoOptimization.status': 'completed',
    'autoOptimization.completedAt': new Date(),
    'autoOptimization.error': null,
    'autoOptimization.engine': engine,
    'autoOptimization.leaseUntil': null,
    updatedAt: new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })
  };
  if (Number.isFinite(attempts)) set['autoOptimization.attempts'] = attempts;

  if (filter) {
    const updated = await Job.findOneAndUpdate({ _id: job._id, ...filter }, { $set: set }, { new: true })
      .select('_id')
      .lean();
    if (!updated) {
      const err = new Error('The job was released or reassigned before the result was saved');
      err.code = 'lease_lost';
      err._stage = 'Save Optimized Resume';
      throw err;
    }
  } else {
    await Job.findByIdAndUpdate(job._id, { $set: set });
  }

  return { resumeDataKey: r2Result.key, version };
}

// ─── Queue state ──────────────────────────────────────────────────────

/**
 * A failed attempt: back to 'pending' with exponential backoff, or 'failed'
 * once `attempts` reaches MAX_ATTEMPTS.
 * @returns {Promise<{ status: 'pending'|'failed', matched: boolean }>}
 */
export async function markOptimizationFailed(
  jobId,
  errorMessage,
  attempts,
  { filter = null, extraSet = {}, tag = '[AutoOptWorker]', Job = JobModel } = {}
) {
  const backoffMinutes = Math.pow(2, attempts - 1); // 1, 2, 4 min
  const update = {
    'autoOptimization.error': String(errorMessage || 'unknown error').slice(0, 500),
    'autoOptimization.lastFailedAt': new Date(),
    ...extraSet
  };

  let status;
  if (attempts >= MAX_ATTEMPTS) {
    status = 'failed';
    update['autoOptimization.status'] = 'failed';
    console.error(`${tag} Job ${jobId} permanently failed after ${attempts} attempts: ${errorMessage}`);
  } else {
    status = 'pending';
    update['autoOptimization.status'] = 'pending';
    update['autoOptimization.retryAfter'] = new Date(Date.now() + backoffMinutes * 60 * 1000);
    console.log(`${tag} Job ${jobId} will retry after ${backoffMinutes} min (attempt ${attempts}/${MAX_ATTEMPTS})`);
  }

  if (filter) {
    const doc = await Job.findOneAndUpdate({ _id: jobId, ...filter }, { $set: update }, { new: true })
      .select('_id')
      .lean();
    return { status, matched: Boolean(doc) };
  }
  await Job.findByIdAndUpdate(jobId, { $set: update });
  return { status, matched: true };
}

/** Permanent, no retry: no resume, invalid resume. */
export async function markOptimizationSkipped(jobId, reason, { Job = JobModel } = {}) {
  await Job.findByIdAndUpdate(jobId, {
    $set: {
      'autoOptimization.status': 'skipped',
      'autoOptimization.error': reason,
      'autoOptimization.completedAt': new Date(),
      'autoOptimization.leaseUntil': null
    }
  });
}

/**
 * Agent jobs whose lease ran out go back to the queue. Attempts stay as they
 * are: a session that died or was closed is not the resume's fault.
 * @returns {Promise<number>} jobs released
 */
export async function releaseExpiredAgentLeases({ now = new Date(), Job = JobModel } = {}) {
  const result = await Job.updateMany(
    {
      'autoOptimization.status': 'processing',
      'autoOptimization.engine': { $in: AGENT_JOB_ENGINES },
      'autoOptimization.leaseUntil': { $lt: now }
    },
    {
      $set: {
        'autoOptimization.status': 'pending',
        'autoOptimization.error': 'Agent lease expired, released back to the queue',
        'autoOptimization.claimedBy': '',
        'autoOptimization.leaseUntil': null
      }
    }
  );
  const released = Number(result?.modifiedCount || 0);
  if (released > 0) console.log(`[OptimizedResumeSave] Released ${released} expired agent lease(s)`);
  return released;
}
