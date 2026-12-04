// clientMailNotifier — emails the client when their connected inbox receives a
// positive milestone (interview / assignment / offer), using the branded
// flame-theme templates.
//
// Delivery (per product requirement):
//  • Sent over SMTP with the shared Gmail App Password (the same account
//    clients-tracking sends milestone mail from). Gmail auto-saves a copy to
//    that account's Sent folder → durable proof we sent it.
//  • Addressed to the client's stored PAYMENT EMAIL (dashboardtrackings.paymentEmail),
//    NOT the connected mailbox or dashboard login. No payment email on file →
//    the alert is skipped and the reason recorded (never sent to a guessed address).
//
// Design:
//  • Eligibility is decided ONCE from the classification (deriveEligibility),
//    stored on the MailDigest at creation time. Positive milestones only.
//  • Idempotent: clientNotifiedAt is the dedupe guard, flipped only after the
//    send is accepted. A retry can never double-send.
//  • One email per OUTCOME, not per mail: an interview that produces an invite,
//    an updated invite and three reminders emails the client once. A later mail
//    for the same client + employer + category within 14 days is skipped as
//    "duplicate-outcome" (Utils/mailOutcomeKey.js); after that it counts again.
//  • FAIL-SOFT: a send failure is recorded and retried on later ticks (capped),
//    and NEVER blocks the poll or the Discord path.

import { MailDigest } from "../../Schema_Models/MailDigest.js";
import { sendEmail, isSendgridConfigured } from "../../Utils/sendgridClient.js";
import { sendViaSmtp, isSmtpConfigured, isMailCategoryPaused, MAIL_CATEGORY } from "../../Utils/smtpSender.js";
import { isClientMailOffDay } from "../../Utils/clientMailDays.js";
import {
  renderClientMilestoneEmail,
  NOTIFIABLE_CATEGORIES
} from "../../Utils/clientMailTemplates.js";
import { ClientReminderConfig } from "../../Schema_Models/ClientReminderConfig.js";
import { unsubscribeHeaders, UNSUB_STREAMS } from "../../Utils/unsubscribe.js";
import { DUPLICATE_OUTCOME_REASON } from "../../Utils/mailOutcomeKey.js";
import { checkDuplicateOutcome, markDuplicateOutcome } from "./mailOutcomeDedupe.js";

// ─── Fixed config (hard-coded; the only runtime input is SMTP_USER/SMTP_PASS) ──
const ENABLED = true; // gated upstream by the poll's master switch
const CHANNEL = "smtp"; // SMTP only → the send lands in the account's Sent folder as proof
// Positive milestones only. 'assessment' is shown to the client as "Assignment".
const NOTIFY_CATEGORIES = new Set(["interview", "assessment", "offer"]);
// Only email milestones the classifier was confident about (priority ≥ medium).
const MIN_PRIORITY = "medium";
const PRIORITY_RANK = { low: 0, medium: 1, high: 2 };
const MAX_ATTEMPTS = 4; // give up after this many failed sends
const DASHBOARD_URL = "https://portal.flashfirejobs.com"; // email CTA target
const FROM_EMAIL = ""; // SMTP path uses SMTP_FROM_EMAIL / SMTP_USER
const FROM_NAME = "Flashfire";

// ─── Rollout gate (opened 2026-09-23) ──────────────────────────────────
// Was a one-client staged rollout behind the new AI verifier. The verifier has
// held up in production, so the gate is open: EMPTY SET = every client.
// Re-narrowing is a matter of putting addresses back in - they are matched
// against the client's dashboard email, payment email or connected mailbox,
// all lowercased.
const ROLLOUT_ALLOWLIST = new Set();

/** Pure rollout check — exported for tests. */
export function rolloutAllows({ clientEmail, paymentEmail, mailbox }) {
  if (ROLLOUT_ALLOWLIST.size === 0) return true;
  return [clientEmail, paymentEmail, mailbox].some((e) =>
    ROLLOUT_ALLOWLIST.has(String(e || "").trim().toLowerCase())
  );
}

// A milestone alert is time-sensitive; a digest that sat unsent for days
// (rollout gate, long outage, widened allowlist) must not suddenly flush a
// stale "you've got an interview" to a client.
const MAX_ALERT_AGE_HOURS = 48;

/** Pure staleness check — exported for tests. Unknown date → not stale. */
export function isTooOldToNotify(digestDate, now = Date.now()) {
  const t = digestDate ? new Date(digestDate).getTime() : NaN;
  if (Number.isNaN(t)) return false;
  return now - t > MAX_ALERT_AGE_HOURS * 3600 * 1000;
}

function isChannelConfigured() {
  return CHANNEL === "smtp" ? isSmtpConfigured() : isSendgridConfigured();
}

// deriveEligibility: pure, decided at digest-creation time from the classifier
// output. Works for either source:
//   • AI    → pass confident = aiSucceeded
//   • rules → pass confident = matched (a real category rule fired)
// A mail only emails the client when the classification is confident, the
// category is notifiable, and the priority clears the floor.
export function deriveEligibility({ category, priority, confident, aiSucceeded, matched }) {
  const cat = String(category || "").toLowerCase();
  // Back-compat: accept the old aiSucceeded arg, or the rules `matched` flag.
  const trustworthy = confident ?? (aiSucceeded === true || matched === true);
  const eligible =
    trustworthy === true &&
    NOTIFY_CATEGORIES.has(cat) &&
    NOTIFIABLE_CATEGORIES.includes(cat) &&
    (PRIORITY_RANK[priority] ?? 0) >= (PRIORITY_RANK[MIN_PRIORITY] ?? 1);
  return {
    clientNotifyEligible: eligible,
    clientNotifyCategory: eligible ? cat : ""
  };
}

// resolveRecipient: the client's stored PAYMENT email — nothing else. The worker
// attaches client.paymentEmail (from dashboardtrackings). We never fall back to
// the dashboard or connected address: a milestone alert must go to the payment
// email on file or not at all.
function resolveRecipient(client) {
  const pay = (client?.paymentEmail || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pay) ? pay : "";
}

/**
 * Whether this client receives inbox milestone alerts.
 *
 * ON for every client. Only an explicit opt-out stops it - the unsubscribe
 * link, or an operator switching the client off in the Client Reminders tab.
 * A client with no config document at all receives them, which is the whole
 * point: the alerts should not depend on somebody having configured a row.
 *
 * inboxAlertsOptOut is read rather than the legacy inboxAlertsEnabled because
 * a stored `false` on that field cannot tell "never opted in" apart from
 * "asked us to stop" - see the field comment in the schema.
 *
 * @returns {Promise<{enabled: boolean}>}
 */
export async function readInboxAlertConfig(clientEmail) {
  const email = String(clientEmail || "").trim().toLowerCase();
  if (!email) return { enabled: false };
  try {
    const cfg = await ClientReminderConfig.findOne({ clientEmail: email })
      .select("inboxAlertsOptOut")
      .lean();
    return {
      // Strict === true. A stray string or a missing field must never read as
      // "this client asked us to stop".
      enabled: cfg?.inboxAlertsOptOut !== true
    };
  } catch (err) {
    // Fail CLOSED. A read failure is not consent: mailing somebody who opted
    // out is the one mistake this function must never make, and a skipped
    // digest is retried on the next tick with no attempt burned.
    console.error(`[client-notify] inbox-alert config read failed for ${email}:`, err?.message || err);
    return { enabled: false };
  }
}

/**
 * Send the milestone alert for one already-persisted, eligible digest.
 * Records the outcome on the digest. Never throws.
 *
 * @returns {"sent"|"skipped"|"failed"|"disabled"|"already"|"held"}
 */
export async function notifyClientForDigest({ digestDoc, client, mailbox }) {
  if (!ENABLED) return "disabled";
  // This stream is paused (classifier false positives) — send nothing, and
  // DON'T burn the attempt counter, so these still deliver cleanly once the
  // 'client-milestone' category is un-paused (see Utils/smtpSender.js).
  if (isMailCategoryPaused(MAIL_CATEGORY.CLIENT_MILESTONE)) return "disabled";
  if (!digestDoc?.clientNotifyEligible) return "skipped";
  // Verification is mandatory on the send path (2026-08-24). Digests created
  // before the verifier existed — including the pause-era backlog whose sends
  // were deferred, false positives among them — carry verifyGenuine=false and
  // must never flush to a client.
  if (digestDoc.verifyGenuine !== true) {
    await MailDigest.updateOne(
      { _id: digestDoc._id },
      { $set: { clientNotifySkippedReason: "unverified_pre_verifier_digest" } }
    ).catch(() => {});
    return "skipped";
  }
  // Per-client opt-out. Read BEFORE the attempt counter so a client who is off
  // never burns retries: switching them back on must let fresh digests send
  // normally (stale ones are still stopped by the age guard below).
  const inbox = await readInboxAlertConfig(client?.email || mailbox);
  if (!inbox.enabled) {
    await MailDigest.updateOne(
      { _id: digestDoc._id },
      { $set: { clientNotifySkippedReason: "inbox_alerts_off" } }
    ).catch(() => {});
    return "skipped";
  }

  if (digestDoc.clientNotifiedAt) return "already";

  // Give up after repeated failures rather than emailing forever.
  if ((digestDoc.clientNotifyAttempts || 0) >= MAX_ATTEMPTS) {
    return "failed";
  }

  const recordSkip = async (reason) => {
    await MailDigest.updateOne(
      { _id: digestDoc._id },
      { $set: { clientNotifySkippedReason: reason } }
    ).catch(() => {});
  };

  if (!isChannelConfigured()) {
    await recordSkip(CHANNEL === "smtp" ? "smtp_not_configured" : "sendgrid_not_configured");
    return "skipped";
  }

  // Rollout gate: during the staged rollout only allowlisted clients get
  // alerts. Attempts are NOT burned, so widening the list later lets fresh
  // digests send normally (stale ones are stopped by the age guard below).
  if (!rolloutAllows({ clientEmail: client?.email, paymentEmail: client?.paymentEmail, mailbox })) {
    await recordSkip("rollout_allowlist");
    return "skipped";
  }

  // Never flush an old milestone: the mail is only useful near receipt.
  if (isTooOldToNotify(digestDoc.date || digestDoc.createdAt)) {
    await recordSkip("stale_digest");
    return "skipped";
  }

  // Payment email is the ONLY acceptable recipient.
  const to = resolveRecipient(client);
  if (!to) {
    await recordSkip("no_payment_email");
    return "skipped";
  }

  // No client mail on Sundays (Utils/clientMailDays.js). Held, not skipped:
  // no attempt is burned and no skip reason is stored, so the retry sweep
  // sends it from Monday 00:00 IST. A Sunday alert is under 24h old by then,
  // well inside MAX_ALERT_AGE_HOURS.
  if (isClientMailOffDay()) return "held";

  // One email per outcome. Checked last, right before sending, so it sees every
  // alert already sent (including one sent moments ago in the same poll).
  // A lookup failure holds the alert for the next tick instead of guessing:
  // no attempt is burned, and the 48h age guard still bounds it.
  let dup;
  try {
    dup = await checkDuplicateOutcome(digestDoc, "client");
  } catch (e) {
    console.warn(`[client-notify] ${mailbox}: outcome lookup failed for ${digestDoc.messageId}, held: ${e.message}`);
    return "held";
  }
  if (dup.duplicate) {
    await markDuplicateOutcome(digestDoc, "client", dup);
    console.log(`[client-notify] ${mailbox}: ${digestDoc.messageId} repeats ${dup.key} (already emailed, digest ${dup.of}), skipped`);
    return "skipped";
  }

  const { subject, html, text } = renderClientMilestoneEmail({
    client,
    digest: digestDoc,
    dashboardUrl: DASHBOARD_URL
  });

  const result =
    CHANNEL === "smtp"
      ? await sendViaSmtp({
          to,
          subject,
          html,
          text,
          category: MAIL_CATEGORY.CLIENT_MILESTONE,
          headers: unsubscribeHeaders(client?.email || to, UNSUB_STREAMS.INBOX_ALERTS)
        })
      : await sendEmail({
          to,
          subject,
          html,
          text,
          fromEmail: FROM_EMAIL || undefined,
          fromName: FROM_NAME,
          categories: ["client-milestone", `milestone-${digestDoc.clientNotifyCategory || "other"}`]
        });

  if (result.ok) {
    // Guard the flip on clientNotifiedAt still being null so two racing workers
    // can't both mark-and-count. Whoever's update matches wins; the loser is a
    // no-op (the mail was already sent by the winner in the same instant — the
    // in-process poll is single-flighted, so a true double-send cannot occur).
    // messageId is the SMTP message-id — the send receipt matching the Sent-folder copy.
    await MailDigest.updateOne(
      { _id: digestDoc._id, clientNotifiedAt: null },
      {
        $set: {
          clientNotifiedAt: new Date(),
          clientNotifyTo: to,
          clientNotifyChannel: result.channel || CHANNEL,
          clientNotifyMessageId: result.messageId || "",
          clientNotifyError: "",
          clientNotifySkippedReason: ""
        },
        $inc: { clientNotifyAttempts: 1 }
      }
    ).catch(() => {});
    return "sent";
  }

  await MailDigest.updateOne(
    { _id: digestDoc._id },
    {
      $set: { clientNotifyError: String(result.error || "unknown").slice(0, 400) },
      $inc: { clientNotifyAttempts: 1 }
    }
  ).catch(() => {});
  console.warn(
    `[client-notify] ${mailbox}: send failed for ${digestDoc.messageId} (${digestDoc.clientNotifyCategory}): ${result.error}`
  );
  return "failed";
}

/**
 * Retry sweep: eligible digests not yet emailed (a prior send failed or the
 * worker crashed between claim and send). Bounded per call.
 *
 * @returns {Promise<number>} count actually sent this pass
 */
export async function retryPendingClientNotifications({ gmailEmail, client, limit = 25 }) {
  if (!ENABLED || !isChannelConfigured()) return 0;
  // Sunday: everything would come back "held", so skip the query entirely.
  if (isClientMailOffDay()) return 0;

  const pending = await MailDigest.find({
    gmailEmail,
    clientNotifyEligible: true,
    // Only AI-verified milestones may retry; pre-verifier backlog stays parked.
    verifyGenuine: true,
    clientNotifiedAt: null,
    clientNotifyAttempts: { $lt: MAX_ATTEMPTS },
    // Final decisions are not retried: a repeat of an outcome already emailed
    // stays a repeat, and a stale alert only gets older. Without this they sit
    // at the head of the oldest-first sweep and crowd out real retries.
    clientNotifySkippedReason: { $nin: [DUPLICATE_OUTCOME_REASON, "stale_digest"] }
  })
    .sort({ date: 1 })
    .limit(limit);

  let sent = 0;
  for (const doc of pending) {
    const outcome = await notifyClientForDigest({ digestDoc: doc, client, mailbox: gmailEmail });
    if (outcome === "sent") sent++;
  }
  if (sent) console.log(`[client-notify] ${gmailEmail}: recovered ${sent} pending milestone alert(s)`);
  return sent;
}

export const __config = { NOTIFY_CATEGORIES, MIN_PRIORITY, MAX_ATTEMPTS, ENABLED };
