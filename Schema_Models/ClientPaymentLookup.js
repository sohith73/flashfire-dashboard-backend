// Read-only lookup for a client's stored payment email.
//
// The applications-monitor backend (DASH/clients-tracking) owns the client
// tracking docs and stores `paymentEmail` on them. Both backends share one
// MongoDB, so we read the same collection directly — no HTTP hop.
//
// IMPORTANT — collection name: clients-tracking registers its model as
// `mongoose.model('DashboardTracking', ClientSchema)` with NO explicit
// collection, so Mongoose pluralizes it to `dashboardtrackings`. That is the
// real collection (verified: 27 docs live there; a `DashboardTracking`
// collection does not exist). We bind explicitly to `dashboardtrackings` under
// a DISTINCT model name so we never collide with, or inherit the wrong
// collection from, the existing `DashboardTracking` model registration.
// (Schema_Models/ClientTrackingModel.js pointed at the empty "DashboardTracking"
// collection until 2026-09-23; it now binds to `dashboardtrackings` too.)

import mongoose from "mongoose";

const ClientPaymentSchema = new mongoose.Schema(
  {
    email: { type: String, lowercase: true, trim: true, index: true },
    name: { type: String },
    planType: { type: String },
    status: { type: String },
    isPaused: { type: Boolean },
    paymentEmail: { type: String, lowercase: true, trim: true, default: "" },
    gmailCredentials: { email: { type: String, default: "" } }
  },
  { strict: false, collection: "dashboardtrackings" }
);

export const ClientPaymentLookup =
  mongoose.models.ClientPaymentLookup ||
  mongoose.model("ClientPaymentLookup", ClientPaymentSchema);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Resolve the payment email for a client, given any address we know them by
 * (their dashboard/login email and/or their connected mailbox).
 *
 * Matches a tracking doc case-insensitively on `email` OR `gmailCredentials.email`
 * against any of the candidate addresses, then returns its `paymentEmail`.
 *
 * @param {...string} candidateEmails
 * @returns {Promise<{paymentEmail: string, matched: boolean, clientName: string}>}
 */
export async function resolvePaymentEmail(...candidateEmails) {
  const cands = [...new Set(candidateEmails.map((e) => String(e || "").toLowerCase().trim()).filter(Boolean))];
  if (!cands.length) return { paymentEmail: "", matched: false, clientName: "" };

  const anyOf = cands.map((e) => new RegExp(`^${esc(e)}$`, "i"));
  const doc = await ClientPaymentLookup.findOne({
    $or: [{ email: { $in: anyOf } }, { "gmailCredentials.email": { $in: anyOf } }]
  })
    .select("email name paymentEmail")
    .lean()
    .catch(() => null);

  if (!doc) return { paymentEmail: "", matched: false, clientName: "" };
  const pay = String(doc.paymentEmail || "").toLowerCase().trim();
  return {
    paymentEmail: EMAIL_RE.test(pay) ? pay : "",
    matched: true, // a client doc was found (paymentEmail may still be empty)
    clientName: doc.name || ""
  };
}

/**
 * Mongo filter for a client who is live: status "active" and not paused.
 * `isPaused: { $ne: true }` matches false, null and a missing field, the same
 * rows the older `$or` of those three matched. Status values are lowercase
 * (clients-tracking ClientModel enum: "active" | "inactive").
 */
export const ACTIVE_UNPAUSED_FILTER = Object.freeze({ status: "active", isPaused: { $ne: true } });

/**
 * Active + unpaused clients (the set the mail monitor cares about).
 * @returns {Promise<Array<{email, name, paymentEmail, gmailEmail}>>}
 */
export async function getActiveUnpausedClients() {
  const docs = await ClientPaymentLookup.find({ ...ACTIVE_UNPAUSED_FILTER })
    .select("email name paymentEmail gmailCredentials.email")
    .lean()
    .catch(() => []);

  return docs
    .map((d) => ({
      email: String(d.email || "").toLowerCase().trim(),
      name: d.name || "",
      paymentEmail: String(d.paymentEmail || "").toLowerCase().trim(),
      gmailEmail: String(d.gmailCredentials?.email || "").toLowerCase().trim()
    }))
    .filter((c) => c.email);
}

/**
 * Every client with a login email, whatever their status, each flagged with
 * whether they are active and unpaused. The daily summary goes to all of them
 * (its own activity minimum keeps a dormant client silent); items that are
 * only for live clients check `live`. Throws on a DB error so the caller can
 * skip the tick instead of mailing from a half-read list.
 * @returns {Promise<Array<{email, name, paymentEmail, live: boolean}>>}
 */
export async function getAllClients() {
  const docs = await ClientPaymentLookup.find({ email: { $exists: true, $ne: "" } })
    .select("email name paymentEmail status isPaused")
    .lean();
  return docs
    .map((d) => ({
      email: String(d.email || "").toLowerCase().trim(),
      name: d.name || "",
      paymentEmail: String(d.paymentEmail || "").toLowerCase().trim(),
      live: d.status === ACTIVE_UNPAUSED_FILTER.status && d.isPaused !== true
    }))
    .filter((c) => c.email);
}

const normAddr = (e) => String(e || "").toLowerCase().trim();

/**
 * Every address (login email and connected Gmail) of an active, unpaused
 * client, lowercased. Throws on a DB error so callers can fail closed.
 * @returns {Promise<Set<string>>}
 */
export async function getActiveUnpausedEmailSet() {
  const docs = await ClientPaymentLookup.find({ ...ACTIVE_UNPAUSED_FILTER })
    .select("email gmailCredentials.email")
    .lean();
  const set = new Set();
  for (const d of docs || []) {
    const a = normAddr(d.email);
    const b = normAddr(d.gmailCredentials?.email);
    if (a) set.add(a);
    if (b) set.add(b);
  }
  return set;
}

/**
 * True only when one of the given addresses belongs to an active, unpaused
 * client. Case-insensitive. Returns false on any error (fail closed), and
 * false when no tracking record matches.
 * @param {...string} emails
 * @returns {Promise<boolean>}
 */
export async function isClientActiveUnpaused(...emails) {
  const cands = [...new Set(emails.map(normAddr).filter(Boolean))];
  if (!cands.length) return false;
  try {
    const anyOf = cands.map((e) => new RegExp(`^${esc(e)}$`, "i"));
    const doc = await ClientPaymentLookup.findOne({
      ...ACTIVE_UNPAUSED_FILTER,
      $or: [{ email: { $in: anyOf } }, { "gmailCredentials.email": { $in: anyOf } }]
    })
      .select("_id")
      .lean();
    return !!doc;
  } catch (err) {
    console.error(`[clientGate] active check failed, treating as inactive: ${err?.message}`);
    return false;
  }
}
