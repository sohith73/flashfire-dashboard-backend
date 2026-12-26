import crypto from "crypto";

// FlashFire Auto Apply (SpeedyApply) operator codes.
//
// Extension sign-in is the client's dashboard email + password, then the
// operator's own 6-digit code. The code says WHO is applying, so applications
// can be credited to a person. The email on a code is only that person's
// identifier; it is not a login and has nothing to do with the client's email.
//
// Codes have no expiry. Deleting one on the admin panel ends every session
// opened with it (Middlewares/SpeedyApplyAuth.js).
//
// Everything here is pure so it can be tested without a database.

// Audience of the short token between step 1 (password) and step 2 (code).
export const OPERATOR_TICKET_AUDIENCE = "speedyapply-operator-step";
export const OPERATOR_TICKET_TTL = "10m";

// A JWT needs an end date. The real end of a session is its code being deleted,
// which is checked on every request.
export const OPERATOR_SESSION_TTL = "3650d";

export function generateOperatorCode() {
  return String(crypto.randomInt(100000, 1000000));
}

// What the person typed, reduced to 6 digits ("482 913" works). "" when it
// cannot be a code.
export function normalizeOperatorCode(input) {
  const s = String(input ?? "").replace(/[\s-]/g, "");
  return /^\d{6}$/.test(s) ? s : "";
}

// Team accounts look like "asha@flashfirehq" (no .com), so a dot is not required.
export function normalizeOperatorEmail(input) {
  const s = typeof input === "string" ? input.trim().toLowerCase() : "";
  return s.length <= 200 && /^[^\s@]+@[^\s@]+$/.test(s) ? s : "";
}

const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const webUrl = (v) => (/^https?:\/\//i.test(text(v, 2000)) ? text(v, 2000) : "");

/**
 * The tracker entries that belong in the who-applied-what log, as documents.
 *
 * The extension stamps `loggedBy` (the signed-in operator's email) on every
 * application it logs. Entries without it predate operator codes, and nobody
 * knows who made them, so they are left out rather than credited to whoever
 * happens to sync them.
 *
 * `operator` is the signed-in operator, from the token. An entry stamped with
 * someone else (logged offline by the previous operator on this machine) keeps
 * that name only when it is a real operator; otherwise it goes to `operator`.
 */
export function applicationsFromTracker(tracker, { clientEmail, operator, knownOperators = new Set(), now = new Date() }) {
  if (!Array.isArray(tracker) || !operator?.email) return [];
  const seen = new Set();
  const out = [];
  for (const e of tracker) {
    const entryId = text(e?.id, 100);
    const loggedBy = normalizeOperatorEmail(e?.loggedBy);
    if (!entryId || !loggedBy || seen.has(entryId)) continue;
    seen.add(entryId);
    const at = new Date(e.appliedAt);
    out.push({
      clientEmail,
      entryId,
      operatorEmail: loggedBy === operator.email || knownOperators.has(loggedBy) ? loggedBy : operator.email,
      company: text(e.company, 200),
      jobTitle: text(e.role, 300),
      url: webUrl(e.url),
      portal: text(e.portal, 60),
      source: e.source === "manual" ? "manual" : "autofill",
      // A device clock can be wrong; never store a time in the future.
      appliedAt: Number.isNaN(at.getTime()) || at > now ? now : at,
    });
  }
  return out;
}
