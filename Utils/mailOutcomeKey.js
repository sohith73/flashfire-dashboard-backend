// mailOutcomeKey - one hiring outcome, however many mails it produces.
//
// A single interview arrives as the invite, an updated invite, two reminders and
// a reschedule; a single rejection is sometimes sent twice. Every one of those is
// its own MailDigest (the ledger: one doc per inbox mail, never rewritten or
// deleted). Anything that COUNTS or ACTS on outcomes - the client milestone
// email, the ops Discord line, the daily summary numbers, auto-reject - must go
// through these keys instead of counting digests.
//
// The rules are shared with clients-tracking, so they are kept exactly as
// agreed:
//
//   1. Employer key, first that applies:
//        a. verifyCompany, normalized (lowercase, punctuation out, the words
//           inc llc ltd corp corporation co company technologies the dropped).
//        b. the sender's registrable domain, when it is neither an ATS nor
//           free mail. For an ATS subdomain (accenture.paradox.ai) the label
//           left of the ATS host ("accenture").
//        c. the sender display name, normalized, with recruiting noise words
//           removed.
//        d. for an ATS sender, the address local part when it is not generic
//           (walmart@myworkday.com -> "walmart").
//        e. threadId, then messageId.
//   2. Interview / assessment / offer: one outcome per
//        (client, employer key, category); a mail more than
//        DUPLICATE_WINDOW_DAYS after the last notified one counts again.
//   3. Rejection: one outcome per (client, employer key, normalized
//        verifyJobTitle) when a title exists, else (client, employer key,
//        normalized subject).
//   4. Rejection mails dated before the client's first Flashfire job are not
//        counted (a newly connected inbox holds the client's own older
//        applications).
//
// All keys are built in one namespace (lowercase letters and digits, no
// separators), so "AxionRay" from the verifier, "axionray.com" from the sender
// and "Axion Ray" from a display name land on the same key.
//
// Pure: no Mongo, no network. Everything here is unit tested.

/** A mail this many days after the last notified one for the same outcome counts again. */
export const DUPLICATE_WINDOW_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Recorded in clientNotifySkippedReason / discordSkippedReason / autoRejectReason. */
export const DUPLICATE_OUTCOME_REASON = "duplicate-outcome";

export const MILESTONE_CATEGORIES = new Set(["interview", "assessment", "offer"]);
export const REJECTION_CATEGORY = "rejection";

// Hosts that send mail on behalf of many employers. A sender on one of these
// says nothing about WHICH employer, except through a subdomain
// (accenture.paradox.ai). The first block is the agreed list; the second adds
// the assessment and scheduling platforms seen in real client mail (HackerRank
// sends Walmart's and Snowflake's tests from the same address).
export const ATS_DOMAINS = new Set([
  "greenhouse.io",
  "greenhouse-mail.io",
  "lever.co",
  "ashbyhq.com",
  "myworkday.com",
  "myworkdayjobs.com",
  "workday.com",
  "icims.com",
  "smartrecruiters.com",
  "jobvite.com",
  "paradox.ai",
  "successfactors.com",
  "taleo.net",
  "oraclecloud.com",
  "cloud.oracle.com",
  "bamboohr.com",
  "workablemail.com",
  "workable.com",
  "breezy.hr",
  "recruitee.com",
  "jazzhr.com",
  "applytojob.com",
  "rippling.com",
  "dover.com",
  "gem.com",
  "linkedin.com",
  "indeed.com",
  // Assessment, video-interview and scheduling platforms.
  "hackerrank.com",
  "hackerrankforwork.com",
  "codility.com",
  "coderbyte.com",
  "codesignal.com",
  "hirevue.com",
  "modernhire.com",
  "criteriacorp.com",
  "testgorilla.com",
  "candidate.fyi",
  "karat.com",
  "goodtime.io",
  "calendly.com"
]);

export const FREE_MAIL_DOMAINS = new Set(["gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com"]);

// Words that are part of a company's legal name, not its identity.
const COMPANY_SUFFIX_WORDS = new Set([
  "inc",
  "llc",
  "ltd",
  "corp",
  "corporation",
  "co",
  "company",
  "technologies",
  "the"
]);

// Words a recruiting team puts in its display name ("Acme Talent Acquisition Team").
const DISPLAY_NOISE_WORDS = new Set([
  "recruiting",
  "recruitment",
  "careers",
  "talent",
  "acquisition",
  "team",
  "hr",
  "hiring",
  "jobs",
  "noreply",
  "notifications",
  "workdaysystem",
  "donotreply",
  "human",
  "resources",
  "via"
]);

// A subdomain left of an ATS host that names the ATS's own infrastructure, not
// an employer: mail@ats.rippling.com, no-reply@us.greenhouse-mail.io.
const ATS_INFRA_LABELS = new Set([
  "ats",
  "app",
  "apply",
  "mail",
  "email",
  "mailer",
  "send",
  "notify",
  "notifications",
  "noreply",
  "no-reply",
  "jobs",
  "careers",
  "hire",
  "talent",
  "recruiting",
  "www",
  "us",
  "eu",
  "uk",
  "ca",
  "au",
  "in",
  "workflow"
]);
const ATS_INFRA_LABEL_RX = /^(?:wd\d+|em\d*|mg\d*|e\d+|s\d+|us\d+|eu\d+|ap\d+|mail\d+|bounce\w*|\d+)$/;

// Local parts that name a mailbox role, not an employer (rule 1d).
const GENERIC_LOCAL_PARTS = new Set([
  "noreply",
  "no-reply",
  "donotreply",
  "do-not-reply",
  "notifications",
  "notification",
  "careers",
  "jobs",
  "recruiting",
  "recruitment",
  "talent",
  "hr",
  "hiring",
  "info",
  "mail",
  "team",
  "support"
]);

/**
 * Rule 1d. The employer an ATS sender's local part names
 * (walmart@myworkday.com -> "walmart"), or "" when the sender is not on an
 * ATS host or the local part is generic.
 */
export function employerFromAtsLocalPart(email) {
  const [local = "", host = ""] = String(email || "").toLowerCase().split("@");
  if (!local || !host || !atsHostOf(host)) return "";
  // "no_reply" and "No.Reply" are the same generic mailbox as "no-reply".
  const plainLocal = local.replace(/\+.*$/, "");
  if (GENERIC_LOCAL_PARTS.has(plainLocal) || GENERIC_LOCAL_PARTS.has(plainLocal.replace(/[._]/g, "-")) || GENERIC_LOCAL_PARTS.has(plainLocal.replace(/[^a-z0-9]/g, ""))) {
    return "";
  }
  return normalizeCompany(plainLocal);
}

// Second-level labels that make a three-label registrable domain (acme.co.uk).
const SECOND_LEVEL_LABELS = new Set(["co", "com", "org", "net", "ac", "gov", "edu", "ltd", "plc"]);

/** Lowercase, accents folded, anything that is not a letter or digit turned into a space. */
function words(s) {
  return String(s || "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/**
 * Rule 1a: "The Coca-Cola Company" -> "cocacola", "Acme, Inc." -> "acme".
 * @returns {string} "" when nothing is left
 */
export function normalizeCompany(name) {
  return words(name)
    .filter((w) => !COMPANY_SUFFIX_WORDS.has(w))
    .join("");
}

/** Rule 1c: "Acme Talent Acquisition Team" -> "acme", "Rokt Recruiting" -> "rokt". */
export function normalizeDisplayName(name) {
  const raw = String(name || "").trim();
  // A display name that is just an address ("adam.hall@illumio.com") is not a name.
  if (!raw || raw.includes("@")) return "";
  const cleaned = raw.replace(/\bno-?reply\b/gi, " ").replace(/\(\s*[^)]*\)/g, " ");
  return words(cleaned)
    .filter((w) => !DISPLAY_NOISE_WORDS.has(w) && !COMPANY_SUFFIX_WORDS.has(w))
    .join("");
}

/** '"Jane Doe" <Jane@Acme.com>' -> { name: "Jane Doe", email: "jane@acme.com" } */
export function parseSender(from, fromEmail = "") {
  const s = String(from || "").trim();
  const m = s.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  const name = m ? m[1].replace(/^"+|"+$/g, "").trim() : "";
  const email = String(fromEmail || (m ? m[2] : s.includes("@") ? s : ""))
    .trim()
    .toLowerCase();
  return { name, email };
}

/** "mail.accenture.co.uk" -> "accenture.co.uk" */
export function registrableDomain(host) {
  const labels = String(host || "")
    .toLowerCase()
    .replace(/\.+$/, "")
    .split(".")
    .filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  const take = tld.length === 2 && SECOND_LEVEL_LABELS.has(sld) ? 3 : 2;
  return labels.slice(-take).join(".");
}

/** The ATS host a sender host sits on ("accenture.paradox.ai" -> "paradox.ai"), or "". */
function atsHostOf(host) {
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const candidate = labels.slice(i).join(".");
    if (ATS_DOMAINS.has(candidate)) return candidate;
  }
  return "";
}

/**
 * Rule 1b. The employer a sender address names, or "" when it names none
 * (free mail, or an ATS host with no employer subdomain).
 */
export function employerFromSenderEmail(email) {
  const host = String(email || "").toLowerCase().split("@")[1] || "";
  if (!host || !host.includes(".")) return "";
  const ats = atsHostOf(host);
  if (ats) {
    const left = host.slice(0, host.length - ats.length).replace(/\.$/, "");
    if (!left) return "";
    const label = left.split(".").pop();
    if (!label || ATS_INFRA_LABELS.has(label) || ATS_INFRA_LABEL_RX.test(label)) return "";
    return normalizeCompany(label);
  }
  const reg = registrableDomain(host);
  if (FREE_MAIL_DOMAINS.has(reg)) return "";
  // The name part of the registrable domain, so "axionray.com" and the
  // verifier's "AxionRay" agree.
  return normalizeCompany(reg.split(".")[0]);
}

/**
 * Rule 1. Who the outcome is with.
 * @param {Object} d  digest (lean or doc): verifyCompany, from, fromEmail, threadId, messageId, _id
 * @returns {{key: string, source: "company"|"domain"|"name"|"local"|"thread"|"message"|"none"}}
 */
export function employerKey(d = {}) {
  const company = normalizeCompany(d.verifyCompany);
  if (company) return { key: company, source: "company" };
  const { name, email } = parseSender(d.from, d.fromEmail);
  const domain = employerFromSenderEmail(email);
  if (domain) return { key: domain, source: "domain" };
  const display = normalizeDisplayName(name);
  if (display) return { key: display, source: "name" };
  const local = employerFromAtsLocalPart(email);
  if (local) return { key: local, source: "local" };
  if (d.threadId) return { key: `thread:${d.threadId}`, source: "thread" };
  if (d.messageId) return { key: `message:${d.messageId}`, source: "message" };
  // Nothing to group on: the mail is its own outcome.
  if (d._id) return { key: `digest:${String(d._id)}`, source: "none" };
  return { key: "", source: "none" };
}

// Requisition ids: R46524, JR2018424, REQ-12345, #12345, 2026-1234.
const REQ_ID_RX = /(?:^|[\s(\[#:,-])(?:req(?:uisition)?|jr|r|job|id)?[\s#:-]*[a-z]{0,3}\d{3,}[\w-]*/gi;

/** Rule 3 (title): "Senior Data Engineer (R12345)" -> "senior data engineer" */
export function normalizeJobTitle(title) {
  const s = String(title || "").replace(REQ_ID_RX, " ");
  return words(s).join(" ");
}

/** Rule 3 (subject): "RE: Fwd: Your application #4411 - Data Engineer!" -> "your application data engineer" */
export function normalizeSubject(subject) {
  let s = String(subject || "").trim();
  // Any number of reply / forward prefixes.
  for (;;) {
    const next = s.replace(/^\s*(?:re|fw|fwd|aw|sv|tr)\s*(?:\[\d+\])?\s*:\s*/i, "");
    if (next === s) break;
    s = next;
  }
  s = s.replace(REQ_ID_RX, " ").replace(/\d+/g, " ");
  return words(s).join(" ");
}

/** The client an outcome belongs to: the dashboard owner, else the mailbox. */
export function clientOf(d = {}) {
  return String(d.ownerEmail || d.gmailEmail || "").toLowerCase().trim();
}

/**
 * The category the outcome is counted under. The verified client category
 * wins; an ops-only digest (verifier could not run) falls back to the rules
 * category.
 */
export function outcomeCategory(d = {}) {
  return String(d.clientNotifyCategory || d.category || "").toLowerCase();
}

/**
 * The outcome key for one digest, or "" when the digest is not a milestone or
 * rejection (those are never deduped, they are not outcomes).
 * @param {Object} d
 * @param {Object} [opts]
 * @param {string} [opts.category]  override the category (e.g. the client channel's)
 */
export function outcomeKey(d = {}, { category } = {}) {
  const cat = String(category ?? outcomeCategory(d)).toLowerCase();
  const client = clientOf(d);
  const employer = employerKey(d).key;
  if (!client || !employer) return "";
  if (MILESTONE_CATEGORIES.has(cat)) return `${client}|${employer}|${cat}`;
  if (cat === REJECTION_CATEGORY) {
    const title = normalizeJobTitle(d.verifyJobTitle);
    if (title) return `${client}|${employer}|rejection|title:${title}`;
    return `${client}|${employer}|rejection|subject:${normalizeSubject(d.subject)}`;
  }
  return "";
}

const timeOf = (d) => {
  const t = d?.date ? new Date(d.date).getTime() : d?.internalDate ? Number(d.internalDate) : NaN;
  return Number.isFinite(t) ? t : NaN;
};

/**
 * Rule 2, the notify-time decision. Has this milestone already been sent on
 * this channel? Pure: the caller loads `others` (the same client's
 * ops-eligible digests around this one's date).
 *
 * A digest is a duplicate when another digest of the same client, employer
 * key and category was already delivered on the channel and the two mails are
 * at most DUPLICATE_WINDOW_DAYS apart. The window looks both ways so a retry
 * of an OLDER mail does not go out after a newer one for the same outcome
 * already did; past the window a new round counts again.
 *
 * @param {Object} digest
 * @param {Array}  others
 * @param {Object} opts
 * @param {"client"|"ops"} opts.channel
 * @param {number} [opts.windowDays]
 * @returns {{duplicate: boolean, key: string, of: string|null}}
 */
export function findDuplicateOutcome(digest, others, { channel, windowDays = DUPLICATE_WINDOW_DAYS } = {}) {
  const category = channel === "client" ? String(digest?.clientNotifyCategory || "").toLowerCase() : outcomeCategory(digest);
  if (!MILESTONE_CATEGORIES.has(category)) return { duplicate: false, key: "", of: null };
  const key = outcomeKey(digest, { category });
  if (!key) return { duplicate: false, key: "", of: null };
  const t = timeOf(digest);
  const windowMs = windowDays * DAY_MS;
  const selfId = digest?._id != null ? String(digest._id) : null;
  const delivered = channel === "client" ? (o) => Boolean(o.clientNotifiedAt) : (o) => Boolean(o.discordPostedAt);
  const otherCategory = channel === "client" ? (o) => String(o.clientNotifyCategory || "").toLowerCase() : outcomeCategory;

  let best = null;
  for (const o of Array.isArray(others) ? others : []) {
    if (!o || (selfId && o._id != null && String(o._id) === selfId)) continue;
    if (!delivered(o)) continue;
    if (otherCategory(o) !== category) continue;
    const ot = timeOf(o);
    // A mail with no date cannot be placed in the window; it never blocks.
    if (!Number.isFinite(t) || !Number.isFinite(ot) || Math.abs(t - ot) > windowMs) continue;
    if (outcomeKey(o, { category }) !== key) continue;
    if (!best || ot > timeOf(best)) best = o;
  }
  return best ? { duplicate: true, key, of: best._id != null ? String(best._id) : null } : { duplicate: false, key, of: null };
}

/**
 * Rule 4. Should this rejection mail be left out of counts because it predates
 * the client's first Flashfire job? A mail or client with no usable date is
 * kept (never silently dropped).
 */
export function predatesFirstJob(digest, firstJobAt) {
  const first = firstJobAt ? new Date(firstJobAt).getTime() : NaN;
  const t = timeOf(digest);
  return Number.isFinite(first) && Number.isFinite(t) && t < first;
}

/**
 * Count distinct outcomes (rules 2-4) in a set of digests, e.g. a summary
 * window. Interview / assessment / offer: distinct (client, employer,
 * category). Rejection: distinct (client, employer, title or subject), minus
 * mails that predate the client's first job.
 *
 * @param {Array} digests
 * @param {Object} [opts]
 * @param {Map<string, Date>|Object} [opts.firstJobAt]  client email -> first job date
 * @returns {{total: number, byCategory: Object<string, number>, groups: Map<string, Array>}}
 */
export function countDistinctOutcomes(digests, { firstJobAt } = {}) {
  const firstFor = (client) =>
    firstJobAt instanceof Map ? firstJobAt.get(client) : firstJobAt ? firstJobAt[client] : undefined;
  const groups = new Map();
  for (const d of Array.isArray(digests) ? digests : []) {
    const cat = outcomeCategory(d);
    if (cat === REJECTION_CATEGORY && predatesFirstJob(d, firstFor(clientOf(d)))) continue;
    const key = outcomeKey(d);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }
  const byCategory = {};
  for (const [key] of groups) {
    const cat = key.split("|")[2];
    byCategory[cat] = (byCategory[cat] || 0) + 1;
  }
  return { total: groups.size, byCategory, groups };
}
