import mongoose from "mongoose";

const DigestAttachmentSchema = new mongoose.Schema(
  {
    // Gmail's per-message attachment handle. Kept so a digest whose Discord
    // post failed can re-download its bytes on retry instead of losing the file.
    attachmentId: { type: String, default: "" },
    filename: { type: String, default: "" },
    mimetype: { type: String, default: "application/octet-stream" },
    size: { type: Number, default: 0 },
    // True when this file is one we fetch and upload (text-like, within budget).
    uploadable: { type: Boolean, default: false },
    // True once the bytes actually landed on a Discord message.
    uploadedToDiscord: { type: Boolean, default: false }
  },
  { _id: false }
);

// One doc per inbox message the poll worker has seen.
//
// Doubles as the dedupe ledger: the unique (gmailEmail, messageId) index is
// what guarantees a mail is posted to Discord at most once, even if two
// workers race or Gmail's `after:` cursor replays a second.
//
// discordPostedAt === null means "claimed but not yet delivered" — the worker
// re-attempts those on the next tick, so a crash between claim and post does
// not silently drop the notification.
const MailDigestSchema = new mongoose.Schema(
  {
    ownerEmail: { type: String, required: true, lowercase: true, index: true },
    gmailEmail: { type: String, required: true, lowercase: true, index: true },
    threadId: { type: String, default: "" },
    messageId: { type: String, required: true },

    // Raw mail facts
    from: { type: String, default: "" },
    fromEmail: { type: String, default: "" },
    subject: { type: String, default: "" },
    snippet: { type: String, default: "" },
    date: { type: Date, default: null, index: true },
    internalDate: { type: Number, default: 0 },

    // gpt-4o-mini output
    summary: { type: String, default: "" },
    keyPoints: { type: [String], default: [] },
    category: { type: String, default: "other" },
    priority: { type: String, enum: ["high", "medium", "low"], default: "low" },
    actionRequired: { type: String, default: "" },
    urls: { type: [String], default: [] },
    aiModel: { type: String, default: "" },
    // false when the model call failed and we fell back to the raw snippet —
    // the mail still reaches Discord, just unsummarized.
    aiSucceeded: { type: Boolean, default: false },
    aiError: { type: String, default: "" },

    attachments: { type: [DigestAttachmentSchema], default: [] },

    // Discord (ops) delivery state
    discordPostedAt: { type: Date, default: null },
    discordError: { type: String, default: "" },
    discordAttempts: { type: Number, default: 0 },
    // Why a milestone was NOT posted to Discord. "duplicate-outcome": the same
    // client + employer + category was already posted within 14 days (an
    // updated invite, a reminder). Set means "decided, never retry".
    discordSkippedReason: { type: String, default: "" },

    // Second-stage AI verification (mailMilestoneVerifier). Runs only on mails
    // the rules classifier flagged as interview/assessment/offer. verifyRan
    // distinguishes "never a candidate" from "checked". verifyGenuine=false with
    // verifyRan=true means the AI rejected it (verifyReason says why).
    verifyRan: { type: Boolean, default: false },
    verifyGenuine: { type: Boolean, default: false },
    verifyCategory: { type: String, default: "" }, // interview|assessment|offer|not-milestone
    verifyConfidence: { type: String, default: "" }, // high|medium|low
    verifyReason: { type: String, default: "" },
    verifyModel: { type: String, default: "" },
    verifyError: { type: String, default: "" },
    // Rejection mails only: the employer and role as the mail words them, read by
    // the same verifier call. Input to the auto-reject matcher; "" when absent.
    verifyCompany: { type: String, default: "" },
    verifyJobTitle: { type: String, default: "" },

    // AI triage (src/services/mailAiTriage.js): the second look every mail the
    // regexes did not flag gets. rulesCategory keeps what the regexes said when
    // triage overrode it; aiTriageFound=true means triage sent the mail down the
    // milestone or rejection path (the verifier still decides).
    rulesCategory: { type: String, default: "" },
    aiTriageRan: { type: Boolean, default: false },
    // Model id the triage call reported, e.g. "jev-1.14.0". Older digests have
    // none; their aiTriageReason starts with "jev:" when Jev read them.
    aiTriageModel: { type: String, default: "" },
    aiTriageCategory: { type: String, default: "" }, // interview|assessment|offer|rejection|none
    aiTriageConfidence: { type: String, default: "" },
    aiTriageReason: { type: String, default: "" },
    aiTriageError: { type: String, default: "" },
    aiTriageFound: { type: Boolean, default: false },
    // Why the second look was not run ("marketing:job-alert", "flashfire-own-mail",
    // "account-security"; see Utils/mailPromoFilter.js). "" when it ran.
    aiTriageSkipped: { type: String, default: "" },
    // The verifier said the rules picked the wrong side and the mail was
    // re-checked on the other one, e.g. "interview->rejection".
    verifyRerouted: { type: String, default: "" },
    // A learned exclusion that hid a mail the verifier then confirmed genuine.
    // That rule is switched off (MailClassifierRule.status = "disabled").
    excludedByRule: { type: String, default: "" },
    retiredRuleId: { type: String, default: "" },

    // Auto-reject audit (src/services/mailAutoReject.js). A genuine rejection that
    // singles out ONE of the client's live job cards moves that card to Rejected.
    // autoRejectStatus is also the idempotency claim: "" means never looked at,
    // anything else means this digest has been handled and is never applied again.
    //   claimed -> (applied | ambiguous | no_match | skipped | error)
    autoRejectStatus: { type: String, default: "" },
    autoRejectJobId: { type: String, default: "" },
    autoRejectPreviousStatus: { type: String, default: "" }, // what the card said before, for a manual revert
    autoRejectReason: { type: String, default: "" },
    autoRejectAt: { type: Date, default: null },

    // Ops (Discord) eligibility: rules-flagged milestone that either passed
    // verification OR could not be verified (AI down). Verified rejections are
    // NOT ops-eligible — promos stop reaching Discord too.
    opsNotifyEligible: { type: Boolean, default: false, index: true },

    // A rejection is recorded on the digest (category, verify* fields) and
    // notifies nobody: no ops Discord line, no client email. There is
    // deliberately no "rejection is eligible for X" flag here.
    // Client milestone-alert state (SendGrid → the client).
    // clientNotifyEligible is decided once, when the digest is created, from the
    // AI category. clientNotifiedAt !== null is the dedupe guard: the client is
    // emailed at most once per source mail, and at most once per OUTCOME (one
    // interview that sends five mails is one email; see Utils/mailOutcomeKey.js).
    // clientNotifySkippedReason records why an eligible mail was NOT emailed
    // (e.g. no recipient, notifications off, "duplicate-outcome").
    clientNotifyEligible: { type: Boolean, default: false, index: true },
    clientNotifyCategory: { type: String, default: "" },
    clientNotifiedAt: { type: Date, default: null },
    clientNotifyTo: { type: String, default: "" }, // resolved recipient (the payment email)
    clientNotifyChannel: { type: String, default: "" }, // "smtp" | "sendgrid"
    clientNotifyMessageId: { type: String, default: "" }, // SMTP message-id = proof of send
    clientNotifyError: { type: String, default: "" },
    clientNotifyAttempts: { type: Number, default: 0 },
    clientNotifySkippedReason: { type: String, default: "" },
    // _id of the earlier digest this one repeats, when a notify path skipped it
    // as "duplicate-outcome" (Utils/mailOutcomeKey.js). Audit only.
    outcomeDuplicateOf: { type: String, default: "" }
  },
  { timestamps: true }
);

// The dedupe guard. Everything else is a read index.
MailDigestSchema.index({ gmailEmail: 1, messageId: 1 }, { unique: true });
MailDigestSchema.index({ ownerEmail: 1, date: -1 });
MailDigestSchema.index({ discordPostedAt: 1, createdAt: 1 });
// Audit lookups: which digests moved a card, newest first.
MailDigestSchema.index({ autoRejectStatus: 1, autoRejectAt: -1 }, { sparse: true });
// Pending client alerts: eligible, not yet sent. Backs the retry sweep.
MailDigestSchema.index({ gmailEmail: 1, clientNotifyEligible: 1, clientNotifiedAt: 1 });
// Outcome dedupe (src/services/mailOutcomeDedupe.js): before each milestone
// email or Discord line, the client's milestones within 14 days either side.
// { ownerEmail, date } alone would walk every mail the client got in those 28
// days (thousands for a busy inbox); opsNotifyEligible narrows it to the
// handful of milestones.
MailDigestSchema.index({ ownerEmail: 1, opsNotifyEligible: 1, date: -1 });

export const MailDigest = mongoose.model("MailDigest", MailDigestSchema);
