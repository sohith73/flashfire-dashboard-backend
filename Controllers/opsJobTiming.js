// When an operator starts on a job card, recorded by the server clock.
//
// The only per-job record of operator work used to be the apply itself
// (appliedDate plus "applied by <name>" on the timeline), so the Work time view
// in clients-tracking had to guess how long each application took. These two
// moments give it a real start:
//
//   opsTiming.firstOpenedAt / openedBy      the first time an operator opened
//                                           the card. Never overwritten.
//   opsTiming.downloadedAt / downloadedBy   the operator's latest resume
//                                           download before the apply. A
//                                           re-download restarts the clock;
//                                           nothing moves once it is applied.
//
// Only an operator session counts (a client token minted by Operations, see
// isOperatorView). The client opening their own card is not operator work.
// Every route here needs a token for the client that owns the job, so a job id
// alone can no longer flip these fields.

import mongoose from "mongoose";
import { isOperatorView, normalizeEmail } from "../Utils/AuthToken.js";
import { isBlankAppliedDate } from "../Utils/appliedDate.js";

const MAX_NAME = 80;

/** The operator name the dashboard sends, trimmed and bounded. */
export function cleanOperatorName(raw) {
  return String(raw ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_NAME);
}

/**
 * The $set to apply for one event, or null when nothing should change.
 *
 * @param {{ appliedDate?: string, opsTiming?: object }} job
 * @param {"opened"|"downloaded"} kind
 * @param {{ now: Date, operatorName: string }} ctx
 */
export function planOpsTimingUpdate(job, kind, { now, operatorName }) {
  const timing = job?.opsTiming || {};
  if (kind === "opened") {
    if (timing.firstOpenedAt) return null;
    return { "opsTiming.firstOpenedAt": now, "opsTiming.openedBy": operatorName };
  }
  if (kind === "downloaded") {
    // After the apply a download is a look back, not the start of the work.
    if (!isBlankAppliedDate(job?.appliedDate)) return null;
    return { "opsTiming.downloadedAt": now, "opsTiming.downloadedBy": operatorName };
  }
  return null;
}

/** Find the job by Mongo _id or the dashboard's own jobID string. */
function jobQuery(id) {
  const s = String(id ?? "").trim();
  if (!s) return null;
  return mongoose.isValidObjectId(s) ? { _id: s } : { jobID: s };
}

/**
 * Load the job and confirm the token's client owns it. Sends the error
 * response itself and returns null when the request cannot go on.
 */
async function loadOwnedJob(JobModel, req, res, id) {
  const query = jobQuery(id);
  if (!query) {
    res.status(400).json({ success: false, message: "Job ID is required" });
    return null;
  }
  const job = await JobModel.findOne(query).select("_id userID appliedDate opsTiming jobTitle").lean();
  if (!job) {
    res.status(404).json({ success: false, message: "Job not found" });
    return null;
  }
  if (normalizeEmail(job.userID) !== req.authEmail) {
    res.status(403).json({ success: false, message: "This job belongs to another client" });
    return null;
  }
  return job;
}

/**
 * @param {{ JobModel: import("mongoose").Model, now?: () => Date }} deps
 */
export function createOpsTimingHandlers({ JobModel, now = () => new Date() }) {
  /** POST /api/jobs/:jobId/opened  { operationsName } */
  const opened = async (req, res) => {
    try {
      if (!isOperatorView(req.user)) {
        return res.status(403).json({ success: false, message: "Only operator sessions record card opens" });
      }
      const job = await loadOwnedJob(JobModel, req, res, req.params.jobId);
      if (!job) return undefined;
      const set = planOpsTimingUpdate(job, "opened", { now: now(), operatorName: cleanOperatorName(req.body?.operationsName) });
      // The filter repeats the "not yet opened" check so two tabs opening the
      // card at once cannot both write.
      if (set) await JobModel.updateOne({ _id: job._id, "opsTiming.firstOpenedAt": { $exists: false } }, { $set: set });
      return res.status(200).json({ success: true, recorded: Boolean(set) });
    } catch (error) {
      console.error("[opsJobTiming] opened failed:", error);
      return res.status(500).json({ success: false, message: "Could not record the card open" });
    }
  };

  /** POST /downloaded  { id, operationsName } */
  const downloaded = async (req, res) => {
    try {
      const job = await loadOwnedJob(JobModel, req, res, req.body?.id);
      if (!job) return undefined;
      const set = { downloaded: true };
      const timing = isOperatorView(req.user)
        ? planOpsTimingUpdate(job, "downloaded", { now: now(), operatorName: cleanOperatorName(req.body?.operationsName) })
        : null;
      if (timing) Object.assign(set, timing);
      await JobModel.updateOne({ _id: job._id }, { $set: set });
      return res.status(200).json({ success: true, message: "Job marked as downloaded", jobId: req.body.id, recorded: Boolean(timing) });
    } catch (error) {
      console.error("[opsJobTiming] downloaded failed:", error);
      return res.status(500).json({ success: false, message: "Failed to mark job as downloaded" });
    }
  };

  /** PATCH /api/jobs/:jobId/mark-resume-seen */
  const resumeSeen = async (req, res) => {
    try {
      const job = await loadOwnedJob(JobModel, req, res, req.params.jobId);
      if (!job) return undefined;
      await JobModel.updateOne({ _id: job._id }, { $set: { optimizedResumeSeen: true } });
      return res.status(200).json({ success: true });
    } catch (error) {
      console.error("[opsJobTiming] mark-resume-seen failed:", error);
      return res.status(500).json({ success: false, message: "Could not mark the resume as seen" });
    }
  };

  return { opened, downloaded, resumeSeen };
}
