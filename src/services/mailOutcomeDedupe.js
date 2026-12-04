// mailOutcomeDedupe - the Mongo half of "one outcome, one notification".
//
// The rules live in Utils/mailOutcomeKey.js (pure, tested). This file loads
// the client's nearby milestones and records the decision on the digest. It
// never deletes or rewrites a digest's mail facts: the ledger stays one doc per
// inbox mail, and dedupe only decides whether THIS mail notifies anyone.
//
// Used by:
//   clientMailNotifier.notifyClientForDigest  (channel "client")
//   mailPollWorker.deliver                    (channel "ops")
//   mailClientMonitor.sendDailySummary        (channel "ops", 5 AM catch-up)

import { MailDigest } from "../../Schema_Models/MailDigest.js";
import {
  DUPLICATE_OUTCOME_REASON,
  DUPLICATE_WINDOW_DAYS,
  MILESTONE_CATEGORIES,
  findDuplicateOutcome,
  outcomeCategory
} from "../../Utils/mailOutcomeKey.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Everything outcomeKey() and findDuplicateOutcome() read.
const KEY_FIELDS =
  "_id ownerEmail gmailEmail from fromEmail threadId messageId verifyCompany category clientNotifyCategory date internalDate clientNotifiedAt discordPostedAt";

/**
 * Was this milestone already delivered on `channel` for the same outcome?
 * Throws on a database error; the caller decides what that means.
 *
 * @param {Object} digest
 * @param {"client"|"ops"} channel
 * @returns {Promise<{duplicate: boolean, key: string, of: string|null}>}
 */
export async function checkDuplicateOutcome(digest, channel) {
  const category =
    channel === "client" ? String(digest?.clientNotifyCategory || "").toLowerCase() : outcomeCategory(digest);
  if (!MILESTONE_CATEGORIES.has(category)) return { duplicate: false, key: "", of: null };
  const when = digest?.date ? new Date(digest.date) : digest?.internalDate ? new Date(Number(digest.internalDate)) : null;
  if (!when || Number.isNaN(when.getTime())) return { duplicate: false, key: "", of: null };

  const windowMs = DUPLICATE_WINDOW_DAYS * DAY_MS;
  const owner = String(digest.ownerEmail || "").toLowerCase();
  const query = {
    ...(owner ? { ownerEmail: owner } : { gmailEmail: String(digest.gmailEmail || "").toLowerCase() }),
    // Every client-notified digest is ops-eligible (milestoneGate sets both),
    // and this is what the { ownerEmail, opsNotifyEligible, date } index serves.
    opsNotifyEligible: true,
    date: { $gte: new Date(when.getTime() - windowMs), $lte: new Date(when.getTime() + windowMs) },
    ...(digest._id != null ? { _id: { $ne: digest._id } } : {}),
    ...(channel === "client" ? { clientNotifiedAt: { $ne: null } } : { discordPostedAt: { $ne: null } })
  };
  const others = await MailDigest.find(query).select(KEY_FIELDS).lean();
  return findDuplicateOutcome(digest, others, { channel });
}

/**
 * Record that a digest was not delivered because it repeats an outcome.
 * Never throws: a failed write only means the next pass decides again.
 */
export async function markDuplicateOutcome(digest, channel, decision) {
  const reasonField = channel === "client" ? "clientNotifySkippedReason" : "discordSkippedReason";
  await MailDigest.updateOne(
    { _id: digest._id },
    { $set: { [reasonField]: DUPLICATE_OUTCOME_REASON, outcomeDuplicateOf: decision?.of || "" } }
  ).catch((e) => console.warn(`[mail-outcome] could not record duplicate for ${digest?.messageId || digest?._id}: ${e.message}`));
}
