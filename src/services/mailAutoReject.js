// mailAutoReject - move a client's job card to Rejected when their inbox gets a
// genuine rejection mail that singles out exactly that card.
//
// Nothing else in the mail pipeline writes JobModel (interview and offer mail do
// not move cards either), so this is the one place a mail touches a job. Because
// of that it is deliberately conservative and fully auditable:
//
//   - Utils/rejectionJobMatcher.js decides WHICH card, and only ever says
//     "matched" for a single confident candidate (precision over recall).
//   - The digest is CLAIMED first with an atomic conditional update, so one mail
//     can never be applied twice, even across racing workers, retries or a
//     backfill running alongside the poller. A crash after the claim leaves the
//     digest on "claimed" and nothing is retried: a missed rejection is cheap,
//     a duplicate or wrong one is not.
//   - The job write is an atomic conditional update whose filter re-checks that
//     the card still has the exact status the matcher read, so a client moving
//     the card meanwhile wins.
//   - Every outcome, including no_match, is written to the digest
//     (autoReject* fields) with the previous card status for a manual revert.
//   - One rejection OUTCOME moves at most one card. Some employers send the
//     same rejection twice (or a follow-up). A mail whose outcome key
//     (client + employer + role, else subject; Utils/mailOutcomeKey.js)
//     matches a rejection that already moved a card is recorded as skipped
//     "duplicate-outcome" and never matched, so it cannot fall through to the
//     client's OTHER card at that employer, however long after it arrives.
//   - FAIL-SOFT: nothing here throws. The poll must never break on this.
//
// Two switches, both must be on:
//   - Per client: ClientReminderConfig.mailAutoRejectEnabled === true. OFF by
//     default. Operators switch it on per client in the dashboard's
//     Operations > Notifications panel. A client that is off is skipped
//     WITHOUT claiming the digest, so a later backfill can still apply it.
//   - Global kill switch: MAIL_AUTO_REJECT=off (also 0, false, no, disabled).

import { JobModel } from "../../Schema_Models/JobModel.js";
import { MailDigest } from "../../Schema_Models/MailDigest.js";
import { ClientReminderConfig } from "../../Schema_Models/ClientReminderConfig.js";
import { matchRejectionToJob, MATCH_STATUS } from "../../Utils/rejectionJobMatcher.js";
import { outcomeKey, DUPLICATE_OUTCOME_REASON } from "../../Utils/mailOutcomeKey.js";

/** Actor suffix on the card, in the same "<status> by <who>" shape as manual moves. */
export const AUTO_REJECT_STATUS = "rejected by Mail";
const TIMEZONE = "Asia/Kolkata";

export function isAutoRejectEnabled(env = process.env) {
  const v = String(env.MAIL_AUTO_REJECT ?? "").trim().toLowerCase();
  return !["off", "0", "false", "no", "disabled"].includes(v);
}

/** Reason returned (and logged by nobody) when the client's toggle is off. */
export const CLIENT_OFF_REASON = "auto-reject is off for this client";

/**
 * Per-client switch, set by operators in Operations > Notifications. Off unless
 * the client's reminder config says exactly `mailAutoRejectEnabled: true`, so a missing doc,
 * a missing field or a lookup error all mean "leave the cards alone". Never throws.
 */
export async function isClientAutoRejectOn(ownerEmail) {
  const email = String(ownerEmail || "").toLowerCase().trim();
  if (!email) return false;
  try {
    const doc = await ClientReminderConfig.findOne({ clientEmail: email, mailAutoRejectEnabled: true }).select("_id").lean();
    return Boolean(doc);
  } catch (err) {
    // Fail closed and record nothing: the digest stays unclaimed for a backfill.
    console.warn(`[mail-auto-reject] could not read the client toggle: ${err?.message || err}`);
    return false;
  }
}

/**
 * Gate: only a verified, at-least-medium-confidence genuine rejection may move a card.
 * @returns {{ok:boolean, reason:string}}
 */
export function autoRejectGate(digest) {
  if (!digest) return { ok: false, reason: "no digest" };
  if (digest.category !== "rejection") return { ok: false, reason: "not a rejection digest" };
  if (digest.verifyRan !== true || digest.verifyGenuine !== true) return { ok: false, reason: "rejection not verified genuine" };
  if (digest.verifyCategory && digest.verifyCategory !== "rejection") return { ok: false, reason: "verifier category is not rejection" };
  if (digest.verifyConfidence === "low" || !digest.verifyConfidence) return { ok: false, reason: "verifier confidence is low" };
  if (!digest.ownerEmail) return { ok: false, reason: "digest has no client" };
  return { ok: true, reason: "" };
}

/** Facts the matcher reads off a digest (stored fields only; no body is kept). */
export function mailFactsFromDigest(d) {
  return {
    from: d.from,
    subject: d.subject,
    summary: d.summary,
    snippet: d.snippet,
    urls: d.urls,
    date: d.date || (d.internalDate ? new Date(d.internalDate) : null),
    company: d.verifyCompany,
    jobTitle: d.verifyJobTitle
  };
}

const JOB_FIELDS = "jobID jobTitle companyName currentStatus appliedDate updatedAt _id";

/** The client's live-ish cards. Eligibility (applied / interview only) is decided in the matcher. */
export async function loadCandidateJobs(ownerEmail) {
  return JobModel.find({
    userID: ownerEmail,
    // Rejected cards are loaded too: the matcher uses recent ones as a guard.
    currentStatus: { $not: /^\s*(deleted|removed|saved)/i }
  })
    .select(JOB_FIELDS)
    .lean();
}

// Everything outcomeKey() reads for a rejection, plus what the audit line names.
const OUTCOME_FIELDS = "_id ownerEmail gmailEmail category from fromEmail subject threadId messageId verifyCompany verifyJobTitle autoRejectStatus autoRejectJobId";

/**
 * Rejection outcomes that already moved one of this client's cards:
 * outcome key -> { digestId, jobId }. Throws on a database error.
 */
export async function loadAppliedRejectionOutcomes(ownerEmail) {
  const applied = await MailDigest.find({ ownerEmail, autoRejectStatus: "applied" }).select(OUTCOME_FIELDS).lean();
  const out = new Map();
  for (const d of applied) {
    if (d.autoRejectStatus !== "applied") continue;
    const key = outcomeKey({ ...d, category: "rejection" });
    if (key && !out.has(key)) out.set(key, { digestId: String(d._id), jobId: d.autoRejectJobId || "" });
  }
  return out;
}

const nowIST = () => new Date().toLocaleString("en-IN", { timeZone: TIMEZONE });

async function record(digestId, fields) {
  await MailDigest.updateOne({ _id: digestId }, { $set: { ...fields, autoRejectAt: new Date() } });
}

/**
 * Evaluate one digest and (unless dryRun) apply the move.
 *
 * @param {Object} digest  MailDigest doc or lean object
 * @param {Object} [opts]
 * @param {boolean} [opts.dryRun]  match only; write nothing (no claim, no job update)
 * @param {Array}  [opts.jobs]     pre-loaded candidate jobs (backfill batches them per client)
 * @param {boolean} [opts.clientOn] pre-read per-client toggle (backfill caches it per client)
 * @param {Map}    [opts.appliedOutcomes] pre-loaded loadAppliedRejectionOutcomes() (backfill keeps it
 *                 current as it goes); read from Mongo when absent
 * @returns {Promise<{outcome:string, reason:string, match?:Object}>}
 *   outcome: applied | matched (dry run) | ambiguous | no_match | skipped | client_off | already_handled | error
 */
export async function autoRejectForDigest(digest, { dryRun = false, jobs, clientOn, appliedOutcomes } = {}) {
  try {
    if (!isAutoRejectEnabled()) return { outcome: "skipped", reason: "MAIL_AUTO_REJECT is off" };
    const gate = autoRejectGate(digest);
    if (!gate.ok) return { outcome: "skipped", reason: gate.reason };
    if (digest.autoRejectStatus) return { outcome: "already_handled", reason: digest.autoRejectStatus };
    // Not claimed and nothing recorded: turning the client on later and running
    // the backfill can still apply this mail.
    const on = clientOn ?? (await isClientAutoRejectOn(digest.ownerEmail));
    if (!on) return { outcome: "client_off", reason: CLIENT_OFF_REASON };

    // The same rejection, already applied by an earlier mail: record it and
    // stop before the matcher can pick another card. A lookup failure throws
    // into the catch below (recorded as error, nothing moved).
    const key = outcomeKey(digest);
    const applied = key ? (appliedOutcomes ?? (await loadAppliedRejectionOutcomes(digest.ownerEmail))) : null;
    const prior = key ? applied.get(key) : null;
    if (prior && prior.digestId !== String(digest._id)) {
      const reason = `${DUPLICATE_OUTCOME_REASON}: this rejection already moved card ${prior.jobId || "?"} (digest ${prior.digestId})`;
      if (dryRun) return { outcome: "skipped", reason };
      const claim = await MailDigest.updateOne(
        { _id: digest._id, $or: [{ autoRejectStatus: "" }, { autoRejectStatus: { $exists: false } }] },
        { $set: { autoRejectStatus: "claimed" } }
      );
      if (!claim.modifiedCount) return { outcome: "already_handled", reason: "claimed elsewhere" };
      await record(digest._id, { autoRejectStatus: "skipped", autoRejectJobId: prior.jobId || "", autoRejectReason: reason.slice(0, 300) });
      return { outcome: "skipped", reason };
    }

    const candidateJobs = jobs ?? (await loadCandidateJobs(digest.ownerEmail));
    const match = matchRejectionToJob(mailFactsFromDigest(digest), candidateJobs);

    if (dryRun) {
      // A dry run keeps the caller's map current too, so its counts match what a real run would do.
      if (match.status === MATCH_STATUS.MATCHED && key && appliedOutcomes) {
        appliedOutcomes.set(key, { digestId: String(digest._id), jobId: match.job.jobID });
      }
      return { outcome: match.status === MATCH_STATUS.MATCHED ? "matched" : match.status, reason: match.reason, match };
    }

    // Claim the digest. Whoever flips "" -> "claimed" owns this mail forever.
    const claim = await MailDigest.updateOne(
      { _id: digest._id, $or: [{ autoRejectStatus: "" }, { autoRejectStatus: { $exists: false } }] },
      { $set: { autoRejectStatus: "claimed" } }
    );
    if (!claim.modifiedCount) return { outcome: "already_handled", reason: "claimed elsewhere" };

    if (match.status !== MATCH_STATUS.MATCHED) {
      await record(digest._id, { autoRejectStatus: match.status, autoRejectReason: match.reason.slice(0, 300) });
      return { outcome: match.status, reason: match.reason, match };
    }

    const job = match.job;
    const at = nowIST();
    // The filter pins the exact status the matcher read: if the client (or an
    // operator) moved the card in the meantime, nothing is written.
    const res = await JobModel.updateOne(
      { jobID: job.jobID, userID: digest.ownerEmail, currentStatus: job.currentStatus },
      { $set: { currentStatus: AUTO_REJECT_STATUS, updatedAt: at }, $push: { timeline: AUTO_REJECT_STATUS } }
    );
    if (!res.modifiedCount) {
      await record(digest._id, {
        autoRejectStatus: "skipped",
        autoRejectJobId: job.jobID,
        autoRejectReason: "card changed before the update; left alone"
      });
      return { outcome: "skipped", reason: "card changed before the update", match };
    }
    await record(digest._id, {
      autoRejectStatus: "applied",
      autoRejectJobId: job.jobID,
      autoRejectPreviousStatus: job.currentStatus,
      autoRejectReason: match.reason.slice(0, 300)
    });
    if (key && appliedOutcomes) appliedOutcomes.set(key, { digestId: String(digest._id), jobId: job.jobID });
    return { outcome: "applied", reason: match.reason, match };
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 300);
    console.warn(`[mail-auto-reject] digest ${digest?._id}: ${msg}`);
    if (!dryRun && digest?._id) {
      try {
        await MailDigest.updateOne({ _id: digest._id }, { $set: { autoRejectStatus: "error", autoRejectReason: msg, autoRejectAt: new Date() } });
      } catch (e2) {
        console.warn(`[mail-auto-reject] could not record error for ${digest._id}: ${e2?.message || e2}`);
      }
    }
    return { outcome: "error", reason: msg };
  }
}

// ---------------------------------------------------------------------------
// Per-client catch-up when an operator switches the client ON
// ---------------------------------------------------------------------------

/** Unclaimed, verified genuine rejections: the same filter scripts/backfill-mail-auto-reject.mjs uses. */
export function unclaimedRejectionFilter(ownerEmail) {
  return {
    ownerEmail,
    category: "rejection",
    verifyGenuine: true,
    verifyConfidence: { $in: ["high", "medium"] },
    autoRejectStatus: { $in: ["", null] }
  };
}

const BACKFILL_FIELDS =
  "ownerEmail gmailEmail from fromEmail threadId messageId subject summary snippet urls date internalDate category verifyRan verifyGenuine verifyCategory verifyConfidence verifyCompany verifyJobTitle autoRejectStatus";
const BACKFILL_LIMIT = 2000;
const backfillRunning = new Set();

/**
 * Apply every rejection that reached this client's inbox while their toggle was
 * off. Those digests were skipped WITHOUT a claim (client_off above), so they
 * are still unclaimed and this is their one chance.
 *
 * Same path as the live poller and the backfill script: autoRejectForDigest()
 * with its gate, atomic claim and status-pinned job update, so a digest the
 * poller handles meanwhile is never applied twice. Oldest first, and a card
 * moved here is reflected in the cached jobs, so a second mail from the same
 * employer sees it as recently rejected exactly as the live poller would.
 * The toggle is re-read for every digest: switching the client off again stops
 * the run. Never throws.
 *
 * @param {string} ownerEmail
 * @param {Object} [opts]
 * @param {boolean} [opts.dryRun]  match only, write nothing
 * @param {number}  [opts.limit]
 * @returns {Promise<{ok:boolean, reason:string, counts:Object}>}
 */
export async function backfillClientAutoReject(ownerEmail, { dryRun = false, limit = BACKFILL_LIMIT } = {}) {
  const email = String(ownerEmail || "").toLowerCase().trim();
  const counts = { considered: 0, applied: 0, matched: 0, ambiguous: 0, no_match: 0, skipped: 0, client_off: 0, already_handled: 0, error: 0 };
  if (!email) return { ok: false, reason: "no client", counts };
  if (!isAutoRejectEnabled()) return { ok: false, reason: "MAIL_AUTO_REJECT is off", counts };
  if (backfillRunning.has(email)) return { ok: false, reason: "a backfill is already running for this client", counts };
  backfillRunning.add(email);
  try {
    const digests = await MailDigest.find(unclaimedRejectionFilter(email))
      .select(BACKFILL_FIELDS)
      .sort({ date: 1 })
      .limit(limit)
      .lean();
    if (!digests.length) return { ok: true, reason: "", counts };
    const jobs = await loadCandidateJobs(email);
    const appliedOutcomes = await loadAppliedRejectionOutcomes(email);
    for (const d of digests) {
      counts.considered++;
      const r = await autoRejectForDigest(d, { dryRun, jobs, appliedOutcomes });
      counts[r.outcome] = (counts[r.outcome] || 0) + 1;
      if (r.outcome === "client_off") break;
      if ((r.outcome === "applied" || r.outcome === "matched") && r.match?.jobId) {
        const idx = jobs.findIndex((j) => j.jobID === r.match.jobId);
        if (idx >= 0) {
          const when = d.date ? new Date(d.date).toISOString() : new Date().toISOString();
          jobs[idx] = { ...jobs[idx], currentStatus: AUTO_REJECT_STATUS, updatedAt: when };
        }
      }
    }
    return { ok: true, reason: "", counts };
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 300);
    console.warn(`[mail-auto-reject] client backfill failed: ${msg}`);
    return { ok: false, reason: msg, counts };
  } finally {
    backfillRunning.delete(email);
  }
}
