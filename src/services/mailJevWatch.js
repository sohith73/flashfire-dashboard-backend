// mailJevWatch - a per-client Discord view of what the AI second look decided.
//
// Jev (src/services/mailJevTriage.js) reads every client mail the regexes did
// not flag. Its calls are stored on the digest, but nobody sees them unless
// they query Mongo. For a client an operator is watching, this posts ONE
// Discord card per hourly poll that lists every new mail with what the rules
// said, what Jev picked (and how sure it was), and what the pipeline then did:
// verified, client alerted, card auto-rejected.
//
// Off by default. Per client: ClientReminderConfig.jevWatchEnabled === true.
// Posts to MAIL_JEV_WATCH_WEBHOOK when set, else the mail channel
// (Utils/discordMailNotify.js notifyJevWatch). Fail-soft: a lookup or post
// failure is logged and never stops the poll.

import ClientReminderConfig from "../../Schema_Models/ClientReminderConfig.js";
import { notifyJevWatch } from "../../Utils/discordMailNotify.js";

const DESCRIPTION_BUDGET = 3800; // Discord's cap is 4096; leave room for the "+N more" line.
const SUBJECT_MAX = 90;

/** Whether this client's Jev decisions should go to Discord. Never throws. */
export async function isJevWatchOn(ownerEmail) {
  const email = String(ownerEmail || "").toLowerCase().trim();
  if (!email) return false;
  try {
    const doc = await ClientReminderConfig.findOne({ clientEmail: email, jevWatchEnabled: true }).select("_id").lean();
    return Boolean(doc);
  } catch (err) {
    console.warn(`[jev-watch] could not read the client toggle: ${err?.message || err}`);
    return false;
  }
}

const ENGINE_JEV = "jev";
const ENGINE_FALLBACK = "fallback";

/** "jev-1.14.0" -> jev. Triage is Jev-only now; "fallback" only appears on digests from before that. */
export function triageEngine(model) {
  return /^jev/i.test(String(model || "")) ? ENGINE_JEV : ENGINE_FALLBACK;
}

/**
 * One mail's outcome, built from what the poll already has in hand.
 * @param {Object} a
 * @param {Object} a.digest       - the saved MailDigest (category, subject, fromEmail, triage + verify fields)
 * @param {string} [a.triageModel] - model id the triage call reported
 * @param {string} [a.autoReject] - autoRejectForDigest outcome, when it ran
 * @param {string} [a.clientNotify] - notifyClientForDigest outcome
 */
export function jevWatchRow({ digest = {}, triageModel = "", autoReject = "", clientNotify = "" }) {
  let triage;
  if (digest.aiTriageSkipped) triage = { kind: "skipped", why: digest.aiTriageSkipped };
  else if (digest.aiTriageRan === true) {
    triage = {
      kind: "ran",
      engine: triageEngine(triageModel),
      category: digest.aiTriageCategory || "none",
      reason: digest.aiTriageReason || "",
      found: digest.aiTriageFound === true
    };
  } else if (digest.aiTriageError) triage = { kind: "error", why: digest.aiTriageError };
  else triage = { kind: "rules", why: digest.rulesCategory || digest.category || "" }; // regexes already flagged it

  return {
    subject: digest.subject || "(no subject)",
    from: digest.fromEmail || "",
    rulesCategory: digest.rulesCategory || "",
    finalCategory: digest.category || "",
    verifyGenuine: digest.verifyRan ? digest.verifyGenuine === true : null,
    rerouted: digest.verifyRerouted || "",
    triage,
    autoReject: autoReject || "",
    clientNotify: clientNotify || ""
  };
}

const md = (s) => String(s ?? "").replace(/([\\`*_~|>])/g, "\\$1").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Jev's own reason is "jev: interview (0.93)"; keep just the score. */
function score(reason) {
  const m = /\(([\d.]+)\)/.exec(reason || "");
  return m ? Number(m[1]) : null;
}

// Plain names for the pipeline's categories, so ops never reads "regex" or
// "rulesCategory". Unknown ones fall back to the raw word without underscores.
const CATEGORY_TEXT = {
  interview: { icon: "🎉", label: "Interview" },
  assessment: { icon: "📝", label: "Assessment" },
  offer: { icon: "🏆", label: "Offer" },
  rejection: { icon: "❌", label: "Rejection" },
  recruiter: { icon: "💬", label: "Recruiter message" },
  application: { icon: "📨", label: "Application confirmation" },
  job_application: { icon: "📨", label: "Application confirmation" },
  job_alert: { icon: "🔔", label: "Job alert" },
  newsletter: { icon: "📰", label: "Newsletter" }
};
const NOTHING = { icon: "⚪", label: "Not a hiring update" };

function categoryText(cat) {
  const c = String(cat || "").toLowerCase();
  if (!c || c === "none" || c === "other") return NOTHING;
  return CATEGORY_TEXT[c] || { icon: "📄", label: c.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase()) };
}

// What the checks decided, in words: "AI: Interview (93% sure)".
function triageText(t) {
  switch (t.kind) {
    case "skipped":
      return { icon: "🏷️", text: "Promotion, not read", action: false };
    case "error":
      return { icon: "⚠️", text: "Could not be checked, please read it", action: true };
    case "rules": {
      const c = categoryText(t.why);
      return { icon: c.icon, text: `${c.label} (keyword match)`, action: c !== NOTHING };
    }
    default: {
      const c = categoryText(t.found ? t.category : "none");
      const s = score(t.reason);
      const sure = s != null ? ` (${Math.round(s * 100)}% sure)` : "";
      const backup = t.engine === ENGINE_JEV ? "" : ", backup AI";
      return { icon: c.icon, text: `AI: ${c.label}${sure}${backup}`, action: t.found === true };
    }
  }
}

// What we then did about it.
function outcomeText(r) {
  const parts = [];
  if (r.verifyGenuine === true) parts.push("second check agreed");
  else if (r.verifyGenuine === false) parts.push("second check said no, ignored");
  if (r.clientNotify === "sent") parts.push("emailed the client");
  if (r.autoReject === "applied") parts.push("moved the job card to Rejected");
  else if (r.autoReject === "no_match") parts.push("no matching job card to move");
  else if (r.autoReject === "ambiguous") parts.push("several job cards match, please move it by hand");
  return parts.join(", ");
}

/** Counts for the card's fields. */
export function jevWatchTotals(rows) {
  const t = { mails: rows.length, jev: 0, found: 0, fallback: 0, skipped: 0, errors: 0, alerted: 0, autoRejected: 0 };
  for (const r of rows) {
    if (r.triage.kind === "skipped") t.skipped++;
    else if (r.triage.kind === "error") t.errors++;
    else if (r.triage.kind === "ran") {
      if (r.triage.engine === ENGINE_JEV) t.jev++;
      else t.fallback++;
      if (r.triage.found) t.found++;
    }
    if (r.clientNotify === "sent") t.alerted++;
    if (r.autoReject === "applied") t.autoRejected++;
  }
  return t;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The headline: what happened in this check, in one or two sentences. */
function headline(tot, who) {
  const bits = [];
  if (tot.found) bits.push(`found ${plural(tot.found, "hiring update")}`);
  if (tot.alerted) bits.push(`emailed ${who} about ${tot.alerted}`);
  if (tot.autoRejected) bits.push(`moved ${plural(tot.autoRejected, "job card")} to Rejected`);
  const read = tot.jev + tot.fallback;
  const lead = read ? `The AI read ${plural(read, "email")}` : "Nothing needed the AI";
  let out = bits.length ? `${lead} and ${bits.join(", ")}.` : `${lead}. Nothing needs action.`;
  if (tot.skipped) out += ` ${plural(tot.skipped, "promotion")} skipped.`;
  if (tot.errors) out += ` ⚠️ ${plural(tot.errors, "email")} could not be checked, please read ${tot.errors === 1 ? "it" : "them"}.`;
  return out;
}

/** The Discord embed for one poll of one watched mailbox. */
export function buildJevWatchEmbed({ client = {}, mailbox = "", rows = [], now = new Date() }) {
  const tot = jevWatchTotals(rows);
  const who = client.name || client.email || mailbox || "Client";
  // Hiring updates and things we acted on first, then mails that need a
  // human, then the rest.
  const rank = ({ r, t, out }) => {
    if (r.clientNotify === "sent" || (r.triage.kind === "ran" && r.triage.found)) return 3;
    if (t.action || out) return 2;
    return r.triage.kind === "error" ? 1 : 0;
  };
  const decorated = rows.map((r) => ({ r, t: triageText(r.triage), out: outcomeText(r) }));
  decorated.sort((x, y) => rank(y) - rank(x));

  const lines = [md(headline(tot, who)), ""];
  let used = lines[0].length + 2;
  let shown = 0;
  for (const { r, t, out } of decorated) {
    const sender = md(r.from) || "unknown sender";
    const line = `${t.icon} **${md(t.text)}** · ${md(clip(r.subject, SUBJECT_MAX))} · ${sender}${out ? `\n↳ ${md(out)}` : ""}`;
    if (used + line.length + 1 > DESCRIPTION_BUDGET) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown < rows.length) lines.push(`…and ${rows.length - shown} more`);

  return {
    title: clip(`📥 Inbox check · ${who} · ${plural(tot.mails, "new email")}`, 250),
    color: tot.found || tot.alerted || tot.autoRejected ? 0x22c55e : tot.errors ? 0xf59e0b : 0x64748b,
    description: lines.join("\n"),
    fields: [{ name: "Mailbox", value: md(mailbox) || "-", inline: false }],
    footer: { text: "Flashfire · Inbox check" },
    timestamp: new Date(now).toISOString()
  };
}

/** Post the card. Never throws; returns the post result. */
export async function postJevWatch({ client, mailbox, rows }) {
  if (!rows?.length) return { ok: true, skipped: true };
  try {
    const res = await notifyJevWatch(buildJevWatchEmbed({ client, mailbox, rows }));
    if (!res.ok) console.warn(`[jev-watch] ${mailbox}: Discord post failed: ${res.error}`);
    return res;
  } catch (err) {
    console.warn(`[jev-watch] ${mailbox}: ${err?.message || err}`);
    return { ok: false, error: String(err?.message || err) };
  }
}

export const __testables = { triageText, outcomeText, md };
