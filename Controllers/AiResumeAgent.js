// Routes an external agent session (Claude Code or Codex) uses to optimize
// resumes for clients whose engine is 'claude' or 'codex'
// (Schema_Models/AiResumeConfig.js). A human pastes an instruction into the
// session; the session then loops:
//
//   POST /ai-resume/agent/claim             take the oldest pending job, get the base resume + rules
//   POST /ai-resume/agent/jobs/:id/result   upload the optimized resume JSON
//   POST /ai-resume/agent/jobs/:id/fail     give up on this attempt
//
// All three sit behind requireOpsKey (x-ops-key): the sessions run on the ops
// machine like the other ops tools. The claim answers with everything the
// agent needs (job description, base resume, safe profile fields, the client's
// prompt, the rules), so the session needs no database access of its own.
//
// A claim is a 15 minute lease. An agent that never reports back loses the job
// to the lease sweep (releaseExpiredAgentLeases), which puts it back to
// 'pending' without spending an attempt.

import { JobModel } from "../Schema_Models/JobModel.js";
import { AiResumeConfig, AGENT_ENGINES } from "../Schema_Models/AiResumeConfig.js";
import { ProfileModel } from "../Schema_Models/ProfileModel.js";
import { sanitizeSectionTitles } from "../Utils/sectionTitles.js";
import { buildAiResumeAgentRules } from "../Utils/aiResumeAgentRules.js";
import {
  DEFAULT_SECTION_ORDER,
  INVALID_RESUME_SKIP_REASON,
  MAX_ATTEMPTS,
  NO_RESUME_SKIP_REASON,
  fetchBaseResume,
  markOptimizationFailed,
  markOptimizationSkipped,
  prepareBaseResumeForAI,
  releaseExpiredAgentLeases,
  pinAgentImmutableFields,
  restoreProtectedSections,
  saveOptimizedResume,
} from "../src/services/optimizedResumeSave.js";

export const LEASE_MS = 15 * 60 * 1000;
const TAG = "[AiResumeAgent]";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const MAX_AGENT_NAME = 80;
const MAX_ERROR_CHARS = 500;

// What the agent may see of a client's profile: targets and background that
// help it keep the resume truthful and on-target. An allowlist, so a field
// added to the profile later (SSN, keys, documents) never leaks by default.
export const AGENT_PROFILE_FIELDS = Object.freeze([
  "firstName",
  "lastName",
  "visaStatus",
  "usWorkEligibility",
  "bachelorsUniDegree",
  "bachelorsGradMonthYear",
  "mastersUniDegree",
  "mastersGradMonthYear",
  "preferredRoles",
  "experienceLevel",
  "yearsOfExperience",
  "preferredLocations",
  "targetCompanies",
  "employmentTypes",
  "aiSummary",
]);

const normEmail = (e) => String(e || "").toLowerCase().trim();
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The only state in which an agent may write to a job. The engine check stops
// an agent from finishing a job the Gemini worker holds.
export const AGENT_LEASE_FILTER = Object.freeze({
  "autoOptimization.status": "processing",
  "autoOptimization.engine": { $in: AGENT_ENGINES },
});

export function agentHoldsLease(job) {
  const ao = job?.autoOptimization || {};
  return ao.status === "processing" && AGENT_ENGINES.includes(ao.engine);
}

/**
 * Check the agent's resume against the base before anything is saved.
 * Returns a list of problems; empty means it may be saved.
 * restoreProtectedSections would quietly append a dropped role, but an agent
 * dropping roles or bullets is a bug in its run, so it is told instead.
 */
export function validateAgentResume(resumeData, baseResumeData) {
  if (!isPlainObject(resumeData)) return ["resumeData must be a JSON object"];
  if (!Array.isArray(resumeData.workExperience)) return ["resumeData.workExperience must be an array"];

  const details = [];
  const optRoles = resumeData.workExperience;
  optRoles.forEach((role, i) => {
    if (!isPlainObject(role)) details.push(`workExperience[${i}] must be an object`);
  });
  if (details.length) return details;

  const baseRoles = Array.isArray(baseResumeData?.workExperience) ? baseResumeData.workExperience : [];
  baseRoles.forEach((baseRole, i) => {
    const hasId = baseRole && baseRole.id !== undefined && baseRole.id !== null && baseRole.id !== "";
    const label = hasId ? `workExperience id ${baseRole.id}` : `workExperience[${i}]`;
    const role = hasId ? optRoles.find((r) => r.id !== undefined && r.id !== null && String(r.id) === String(baseRole.id)) : optRoles[i];
    if (!role) {
      details.push(`${label} is missing`);
      return;
    }
    const baseCount = Array.isArray(baseRole?.responsibilities) ? baseRole.responsibilities.length : 0;
    const count = Array.isArray(role.responsibilities) ? role.responsibilities.length : 0;
    if (count < baseCount) details.push(`${label} has ${count} bullets, the base has ${baseCount}`);
  });
  return details;
}

function cleanText(value, max) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

const defaultEnqueueCoverLetter = async (job, opts) => {
  // Loaded on first use: the cover letter writer pulls in R2 and OpenAI
  // clients that nothing else in this controller needs.
  const { enqueueCoverLetterIfEligible } = await import("../Utils/coverLetterAutoWriter.js");
  return enqueueCoverLetterIfEligible(job, opts);
};

/**
 * @param {object} [deps] swapped in tests
 */
export function createAiResumeAgentHandlers(deps = {}) {
  const Job = deps.Job || JobModel;
  const Config = deps.Config || AiResumeConfig;
  const Profile = deps.Profile || ProfileModel;
  const fetchBase = deps.fetchBaseResume || fetchBaseResume;
  const save = deps.saveOptimizedResume || saveOptimizedResume;
  const markFailed = deps.markOptimizationFailed || markOptimizationFailed;
  const markSkipped = deps.markOptimizationSkipped || markOptimizationSkipped;
  const releaseLeases = deps.releaseExpiredAgentLeases || releaseExpiredAgentLeases;
  const enqueueCoverLetter = deps.enqueueCoverLetter || defaultEnqueueCoverLetter;
  const now = deps.now || (() => new Date());

  // Shared by result and fail: 400 / 404 / 409, or the job.
  async function loadHeldJob(req, res) {
    const id = String(req.params?.id || "");
    if (!OBJECT_ID_RE.test(id)) {
      res.status(400).json({ success: false, error: "invalid_job_id" });
      return null;
    }
    const job = await Job.findById(id).lean();
    if (!job) {
      res.status(404).json({ success: false, error: "job_not_found" });
      return null;
    }
    if (!agentHoldsLease(job)) {
      res.status(409).json({ success: false, error: "lease_not_held" });
      return null;
    }
    return job;
  }

  // Base resume for a held job:
  //   { prepared }            usable
  //   { error: 'unavailable' } the resume service failed; the job is fine
  //   { error: 'missing' }     no usable resume; the job is skipped for good,
  //                            same as the worker does
  async function loadBase(job) {
    let base;
    try {
      base = await fetchBase(job.userID);
    } catch (err) {
      console.error(`${TAG} [${job.userID}] [${job._id}] base resume fetch failed:`, err?.message || err);
      return { error: "unavailable" };
    }
    if (!base || !base.personalInfo) {
      const reason = base ? INVALID_RESUME_SKIP_REASON : NO_RESUME_SKIP_REASON;
      await markSkipped(job._id, reason);
      console.log(`${TAG} [${job.userID}] [${job._id}] skipped: ${reason}`);
      return { error: "missing" };
    }
    return { prepared: prepareBaseResumeForAI(base) };
  }

  function sendBaseError(res, error) {
    if (error === "missing") return res.status(409).json({ success: false, error: "no_base_resume" });
    return res.status(502).json({ success: false, error: "base_resume_unavailable" });
  }

  async function claim(req, res) {
    const body = isPlainObject(req.body) ? req.body : {};
    const engine = typeof body.engine === "string" ? body.engine.trim().toLowerCase() : "";
    if (!AGENT_ENGINES.includes(engine)) {
      return res.status(400).json({ success: false, error: "invalid_engine" });
    }
    let onlyEmail = "";
    if (body.email !== undefined && body.email !== null && body.email !== "") {
      onlyEmail = normEmail(body.email);
      if (typeof body.email !== "string" || !EMAIL_RE.test(onlyEmail)) {
        return res.status(400).json({ success: false, error: "invalid_email" });
      }
    }
    const agentName = cleanText(body.agentName, MAX_AGENT_NAME);

    try {
      // Expired leases first, so a job a dead session held is claimable now.
      try {
        await releaseLeases();
      } catch (err) {
        console.error(`${TAG} lease sweep before claim failed (claiming anyway):`, err?.message || err);
      }

      const configs = await Config.find({ engine }).select("email").lean();
      let emails = [...new Set((configs || []).map((c) => normEmail(c.email)).filter(Boolean))];
      if (onlyEmail) emails = emails.filter((e) => e === onlyEmail);
      if (!emails.length) return res.status(204).end();

      const at = now();
      const job = await Job.findOneAndUpdate(
        {
          // userID casing is not normalized on every insert path.
          userID: { $in: emails.map((e) => new RegExp(`^${escapeRegex(e)}$`, "i")) },
          "autoOptimization.status": "pending",
          "autoOptimization.attempts": { $lt: MAX_ATTEMPTS },
          jobDescription: { $exists: true, $nin: [null, ""] },
          "optimizedResume.hasResume": { $ne: true },
          $or: [
            { "autoOptimization.retryAfter": { $exists: false } },
            { "autoOptimization.retryAfter": null },
            { "autoOptimization.retryAfter": { $lte: at } },
          ],
        },
        {
          $set: {
            "autoOptimization.status": "processing",
            "autoOptimization.startedAt": at,
            "autoOptimization.engine": engine,
            "autoOptimization.claimedBy": agentName,
            "autoOptimization.leaseUntil": new Date(at.getTime() + LEASE_MS),
          },
        },
        { new: true, sort: { _id: 1 } }
      ).lean();
      if (!job) return res.status(204).end();

      console.log(`${TAG} [${job.userID}] [${job._id}] claimed by ${engine}${agentName ? ` (${agentName})` : ""}`);

      const { prepared, error } = await loadBase(job);
      if (error === "unavailable") {
        // The resume service is down, not the job's fault: hand it back
        // without spending an attempt.
        await Job.updateOne(
          { _id: job._id, ...AGENT_LEASE_FILTER },
          { $set: { "autoOptimization.status": "pending", "autoOptimization.claimedBy": "", "autoOptimization.leaseUntil": null } }
        );
      }
      if (error) return sendBaseError(res, error);

      // Context only; a lookup failure costs the agent context, not the job.
      const owner = new RegExp(`^${escapeRegex(normEmail(job.userID))}$`, "i");
      let profile = null;
      let clientPrompt = "";
      try {
        [profile, clientPrompt] = await Promise.all([
          Profile.findOne({ email: owner }).select(AGENT_PROFILE_FIELDS.join(" ")).lean(),
          Config.findOne({ email: normEmail(job.userID) }).select("prompt").lean().then((c) => c?.prompt || ""),
        ]);
      } catch (err) {
        console.error(`${TAG} [${job.userID}] [${job._id}] profile/prompt lookup failed (sending without):`, err?.message || err);
      }
      const safeProfile = {};
      for (const f of AGENT_PROFILE_FIELDS) if (profile?.[f] !== undefined) safeProfile[f] = profile[f];

      return res.status(200).json({
        success: true,
        lease: { jobId: String(job._id), leaseUntil: job.autoOptimization.leaseUntil },
        job: {
          _id: String(job._id),
          jobID: job.jobID,
          userID: job.userID,
          jobTitle: job.jobTitle,
          companyName: job.companyName,
          jobLocation: job.jobLocation,
          joblink: job.joblink,
          jobDescription: job.jobDescription || "",
        },
        profile: safeProfile,
        clientPrompt,
        baseResume: {
          resumeData: prepared.filteredResume,
          checkboxStates: prepared.checkboxStates,
          sectionOrder: prepared.resumePayload.sectionOrder || DEFAULT_SECTION_ORDER,
          sectionTitles: sanitizeSectionTitles(prepared.resumePayload.sectionTitles),
        },
        rules: buildAiResumeAgentRules(job),
      });
    } catch (err) {
      console.error(`${TAG} claim failed (engine ${engine}):`, err?.message || err);
      if (res.headersSent) return;
      return res.status(500).json({ success: false, error: "claim_failed" });
    }
  }

  async function result(req, res) {
    try {
      const job = await loadHeldJob(req, res);
      if (!job) return;
      const tag = `${TAG} [${job.userID}] [${job._id}]`;
      const engine = job.autoOptimization.engine;

      const resumeData = isPlainObject(req.body) ? req.body.resumeData : undefined;
      const shapeProblems = validateAgentResume(resumeData, null);
      if (shapeProblems.length) {
        return res.status(422).json({ success: false, error: "invalid_resume", details: shapeProblems });
      }

      const { prepared, error } = await loadBase(job);
      if (error) return sendBaseError(res, error);

      const details = validateAgentResume(resumeData, prepared.filteredResume);
      if (details.length) {
        console.warn(`${tag} rejected the ${engine} result: ${details.join("; ")}`);
        return res.status(422).json({ success: false, error: "invalid_resume", details });
      }

      const pinned = pinAgentImmutableFields(prepared.filteredResume, resumeData);
      if (pinned.length) console.warn(`${tag} the ${engine} result changed fields it may not touch, restored: ${pinned.join(", ")}`);

      restoreProtectedSections(prepared.resumePayload, resumeData, {
        checkboxStates: prepared.checkboxStates,
        tag,
        engineLabel: engine,
      });

      let saved;
      try {
        saved = await save({
          job,
          baseResume: prepared,
          optimizedData: resumeData,
          engine,
          attempts: (job.autoOptimization.attempts || 0) + 1,
          filter: AGENT_LEASE_FILTER,
        });
      } catch (err) {
        if (err?.code === "lease_lost") {
          console.warn(`${tag} the lease ended while saving the ${engine} result`);
          return res.status(409).json({ success: false, error: "lease_not_held" });
        }
        throw err;
      }
      console.log(`${tag} saved the ${engine} result. R2 key: ${saved.resumeDataKey}`);

      // Executive clients with a base letter get this card's cover letter
      // queued. Never throws: the resume above is saved whatever happens here.
      await enqueueCoverLetter(job, { reason: `${engine} agent resume saved` });

      return res.status(200).json({ success: true, resumeDataKey: saved.resumeDataKey, version: saved.version });
    } catch (err) {
      console.error(`${TAG} result for job ${req.params?.id} failed:`, err?.message || err);
      if (res.headersSent) return;
      return res.status(500).json({ success: false, error: "save_failed" });
    }
  }

  async function fail(req, res) {
    try {
      const job = await loadHeldJob(req, res);
      if (!job) return;
      const engine = job.autoOptimization.engine;
      const claimedBy = job.autoOptimization.claimedBy;
      const reason = cleanText(isPlainObject(req.body) ? req.body.error : "", MAX_ERROR_CHARS) || "no reason given";
      const attempts = (job.autoOptimization.attempts || 0) + 1;

      const { status, matched } = await markFailed(
        job._id,
        `Agent ${engine}${claimedBy ? ` (${claimedBy})` : ""}: ${reason}`,
        attempts,
        {
          filter: AGENT_LEASE_FILTER,
          extraSet: {
            "autoOptimization.attempts": attempts,
            "autoOptimization.claimedBy": "",
            "autoOptimization.leaseUntil": null,
          },
          tag: `${TAG} [${job.userID}]`,
        }
      );
      if (!matched) return res.status(409).json({ success: false, error: "lease_not_held" });
      return res.status(200).json({ success: true, status });
    } catch (err) {
      console.error(`${TAG} fail for job ${req.params?.id} failed:`, err?.message || err);
      if (res.headersSent) return;
      return res.status(500).json({ success: false, error: "fail_not_recorded" });
    }
  }

  return { claim, result, fail };
}

const handlers = createAiResumeAgentHandlers();
export const claimAiResumeJob = handlers.claim;
export const submitAiResumeResult = handlers.result;
export const failAiResumeJob = handlers.fail;
