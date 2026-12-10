// Discord delivery for the hourly Gmail → AI → Discord pipeline.
//
// Entry points:
//   • notifyUsefulMailLine()     — one short embed per interview / assignment /
//     offer, posted by the poll the moment it classifies the mail.
//   • notifyDailySummaryHeader() — the 5 AM IST totals line.
//   • notifyMailDigest()         — one rich embed per mail with the AI summary
//     and the .txt attachment; kept for the verify script and manual use.
//
// All swallow their own errors and return a result object. A Discord outage
// must never break the poll worker; undelivered digests are retried next tick
// because MailDigest.discordPostedAt stays null.
//
// ONE channel, and it carries ONLY the mails that matter to the team: one
// line per interview / assignment / offer as the poll finds it, and the daily
// 5am summary of the same. Rejections are posted too, but to their own channel
// Connection nudges ("please connect", "token dead")
// and auth-error embeds were removed on purpose (Sept 2026): ops asked for a
// channel with nothing but real milestones in it. Connection health is still
// logged by the poll and counted in the daily header. The webhook comes from
// ONE_MAIN_DISCORD_FOR_MAIL_NOTIFICATIONS only: a URL in the code is a leaked
// token (the old hard-coded one is dead, Discord answers 404 Unknown Webhook).
const MAIL_WEBHOOK = String(process.env.ONE_MAIN_DISCORD_FOR_MAIL_NOTIFICATIONS || "").trim();

/** The single mail-notifications webhook. */
export function mailNotifyWebhook() {
  return MAIL_WEBHOOK;
}

/**
 * Confirm the webhook is valid + reachable WITHOUT posting a message: a GET on a
 * Discord webhook returns its object (200), no message sent. Used by the health route.
 * @returns {Promise<{ok: boolean, channelId?: string|null, status?: number, error?: string}>}
 */
export async function verifyWebhook() {
  if (!MAIL_WEBHOOK) return { ok: false, error: "no_webhook_configured" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(MAIL_WEBHOOK, { method: "GET", signal: ctrl.signal });
    if (res.ok) {
      const j = await res.json().catch(() => ({}));
      return { ok: true, channelId: j.channel_id || null };
    }
    return { ok: false, status: res.status, error: `discord_http_${res.status}` };
  } catch (e) {
    return { ok: false, error: e?.name === "AbortError" ? "timed_out" : String(e?.message || e).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

// Discord's per-message upload ceiling for non-boosted guilds is 8 MiB; stay
// under it with margin for the multipart envelope + payload_json.
const MAX_UPLOAD_BYTES = 7_500_000;
const MAX_FILES = 10;
const POST_TIMEOUT_MS = 15000;
const MAX_ATTEMPTS = 3;

// ─── Discord field/embed length caps ────────────────────────────────
const LIMIT = { title: 256, description: 4096, fieldName: 256, fieldValue: 1024, fields: 25 };

function truncate(value, max, suffix = "…") {
  const s = String(value ?? "");
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - suffix.length)) + suffix;
}

// Discord renders <t:epoch:R> as a live "2 hours ago" that respects the
// viewer's timezone — better than baking IST into the string.
function discordTimestamp(date, style = "f") {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "unknown";
  return `<t:${Math.floor(d.getTime() / 1000)}:${style}>`;
}

const PRIORITY_COLOR = {
  high: 0xef4444,   // red
  medium: 0xf59e0b, // amber
  low: 0x3b82f6     // blue
};

// ─── Auth-error detection ───────────────────────────────────────────
//
// Only a *broken Google connection* should raise the red "reconnect" alert.
// This is easy to get wrong: Gmail answers BOTH "your token is dead" and
// "you're over quota" with HTTP 403, so matching on the status code alone
// would page ops to reconnect a perfectly healthy mailbox every time we hit a
// rate limit. Transient patterns are therefore checked first and always win.

// Status codes are only trusted when they appear in a status-bearing shape
// ("http=403", "status: 429", "401 Unauthorized") — never as a bare number,
// which would let a byte count or an id in an error string flip the verdict.
const status = (code) =>
  new RegExp(`(?:\\bhttp\\b|\\bstatus\\b|\\bcode\\b)\\s*[=:]?\\s*${code}\\b`, "i");

// Retryable — Gmail is fine, we just backed off or the network blipped.
const TRANSIENT_PATTERNS = [
  /rateLimitExceeded/i,
  /userRateLimitExceeded/i,
  /dailyLimitExceeded/i,
  /quotaExceeded/i,
  /backendError/i,
  /\binternal error\b/i,
  status("429"),
  /\b429\s+too many requests\b/i,
  status("5\\d{2}"),
  /\b5\d{2}\s+(?:internal server error|bad gateway|service unavailable|gateway timeout)\b/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /socket hang up/i,
  /\baborted\b/i,
  /timed out/i
];

// The refresh token is dead / scopes were withdrawn. A human must reconnect.
// Note 403 is deliberately absent: Gmail uses it for quota AND for permission,
// so only the explicit permission reasons above qualify.
const AUTH_ERROR_PATTERNS = [
  /invalid_grant/i,
  /token has been expired or revoked/i,
  /invalid_client/i,
  /unauthorized_client/i,
  /\binvalid_request\b/i,
  /insufficient.*(permission|scope)/i,
  /insufficientPermissions/i,
  /invalid credentials/i,
  /invalid authentication credentials/i,
  /login required/i,
  /missing required authentication/i,
  // App-password mailboxes (IMAP / SMTP): Google refused the password, or it
  // can no longer be decrypted. Either way an operator has to replace it.
  /AUTHENTICATIONFAILED/,
  /APP_PASSWORD_REJECTED/,
  /SECRET_UNREADABLE/,
  status("401"),
  /\b401\s+unauthorized\b/i
];

export function isGmailAuthError(msg = "") {
  const s = String(msg || "");
  if (!s) return false;
  // A quota 403 must never masquerade as a dead token.
  if (TRANSIENT_PATTERNS.some((re) => re.test(s))) return false;
  return AUTH_ERROR_PATTERNS.some((re) => re.test(s));
}

/**
 * Flatten a googleapis/Gaxios error into one searchable string.
 * The useful signal is split across err.message and err.response.data
 * ({ error, error_description } for OAuth, { error: { message, errors } } for
 * the Gmail REST API), so classify on the concatenation, never on one field.
 */
export function errorText(err) {
  if (!err) return "";
  const parts = [];
  if (err.message) parts.push(String(err.message));
  if (err.code !== undefined && err.code !== null) parts.push(`code=${err.code}`);
  if (err.status) parts.push(`status=${err.status}`);

  const data = err.response?.data;
  if (typeof data === "string") {
    parts.push(data);
  } else if (data && typeof data === "object") {
    if (data.error_description) parts.push(String(data.error_description));
    if (typeof data.error === "string") parts.push(data.error);
    else if (data.error && typeof data.error === "object") {
      if (data.error.message) parts.push(String(data.error.message));
      for (const e of data.error.errors || []) {
        if (e?.reason) parts.push(String(e.reason));
        if (e?.message) parts.push(String(e.message));
      }
    }
  }
  const status = err.response?.status;
  if (status) parts.push(`http=${status}`);

  return [...new Set(parts)].filter(Boolean).join(" | ");
}

// ─── Transport ──────────────────────────────────────────────────────

// postToWebhook: JSON when there are no files, multipart/form-data when there
// are. Retries on 429 (honouring retry_after) and 5xx, with a hard attempt cap.
async function postToWebhook(webhookUrl, payload, files = []) {
  if (!webhookUrl) {
    return { ok: false, error: "webhook_not_configured" };
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), POST_TIMEOUT_MS);
    try {
      let body;
      const headers = {};

      if (files.length) {
        const form = new FormData();
        form.append("payload_json", JSON.stringify(payload));
        files.forEach((f, i) => {
          form.append(
            `files[${i}]`,
            new Blob([f.buffer], { type: f.contentType || "application/octet-stream" }),
            f.filename || `file-${i}`
          );
        });
        body = form; // fetch sets the multipart boundary itself
      } else {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(payload);
      }

      const res = await fetch(webhookUrl, { method: "POST", headers, body, signal: ctrl.signal });

      if (res.ok) return { ok: true, status: res.status };

      // Rate limited — Discord tells us exactly how long to wait.
      if (res.status === 429) {
        const info = await res.json().catch(() => ({}));
        const waitMs = Math.min(10_000, Math.ceil((Number(info.retry_after) || 1) * 1000));
        console.warn(`[MailDiscord] rate limited, retrying in ${waitMs}ms (attempt ${attempt}/${MAX_ATTEMPTS})`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      // 5xx is worth retrying; 4xx (bad embed, unknown webhook) is not.
      const text = await res.text().catch(() => "");
      if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
      return { ok: false, error: `discord_http_${res.status}: ${text.slice(0, 300)}` };
    } catch (e) {
      const msg = e?.name === "AbortError" ? `timed out after ${POST_TIMEOUT_MS}ms` : e?.message || String(e);
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
      return { ok: false, error: `discord_post_failed: ${msg}` };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: "discord_retries_exhausted" };
}

// ─── Attachment selection ───────────────────────────────────────────

// pickUploadable: keep files under the per-message ceiling, largest-first
// rejection. Returns { files, skipped } so the embed can say what was dropped
// instead of silently losing it.
function pickUploadable(candidates = []) {
  const files = [];
  const skipped = [];
  let total = 0;
  for (const c of candidates) {
    const size = c.buffer?.length || 0;
    if (files.length >= MAX_FILES) {
      skipped.push({ filename: c.filename, reason: `max ${MAX_FILES} files per message` });
      continue;
    }
    if (size > MAX_UPLOAD_BYTES || total + size > MAX_UPLOAD_BYTES) {
      skipped.push({ filename: c.filename, reason: `${(size / 1024 / 1024).toFixed(1)} MB exceeds upload limit` });
      continue;
    }
    total += size;
    files.push(c);
  }
  return { files, skipped };
}

// ─── Public: per-mail digest ────────────────────────────────────────

/**
 * Post one mail to Discord as a rich embed, uploading its text attachments.
 *
 * @param {Object} a
 * @param {Object} a.client   - { name, email, planType, dashboardManager }
 * @param {string} a.mailbox  - the connected Gmail address the mail landed in
 * @param {Object} a.digest   - MailDigest-shaped: subject, from, date, summary,
 *                              keyPoints, urls, category, priority,
 *                              actionRequired, aiSucceeded, snippet, attachments
 * @param {Array}  [a.files]  - [{ filename, contentType, buffer }]
 * @param {Object} [a.counts] - { totalForClient, newThisRun }
 * @returns {Promise<{ok: boolean, error?: string, skipped?: Array}>}
 */
export async function notifyMailDigest({ client = {}, mailbox, digest = {}, files = [], counts = {} }) {
  const { files: uploadable, skipped } = pickUploadable(files);

  const clientName = client.name || client.email || mailbox || "Unknown client";
  const priority = PRIORITY_COLOR[digest.priority] ? digest.priority : "low";

  const fields = [];

  // Who the mail is about — the "proper client info" block.
  const clientLines = [
    `**Name:** ${client.name || "—"}`,
    `**Account:** ${client.email || "—"}`,
    `**Plan:** ${client.planType || "—"}`
  ];
  if (client.dashboardManager) clientLines.push(`**Manager:** ${client.dashboardManager}`);
  fields.push({
    name: "👤 Client",
    value: truncate(clientLines.join("\n"), LIMIT.fieldValue),
    inline: true
  });

  const totalForClient = Number(counts.totalForClient || 0);
  const newThisRun = Number(counts.newThisRun || 0);
  fields.push({
    name: "📊 Mail count",
    value: truncate(
      [
        `**This run:** ${newThisRun} new`,
        `**Lifetime:** ${totalForClient} mail${totalForClient === 1 ? "" : "s"}`,
        `**Mailbox:** ${mailbox || "—"}`
      ].join("\n"),
      LIMIT.fieldValue
    ),
    inline: true
  });

  fields.push({
    name: "✉️ From",
    value: truncate(digest.from || digest.fromEmail || "—", LIMIT.fieldValue),
    inline: false
  });

  fields.push({
    name: "🕒 Received",
    value: `${discordTimestamp(digest.date)} · ${discordTimestamp(digest.date, "R")}`,
    inline: true
  });
  fields.push({
    name: "🏷️ Category",
    value: truncate(`${digest.category || "other"} · ${priority} priority`, LIMIT.fieldValue),
    inline: true
  });

  if (Array.isArray(digest.keyPoints) && digest.keyPoints.length) {
    fields.push({
      name: "🔑 Key points",
      value: truncate(digest.keyPoints.map((k) => `• ${k}`).join("\n"), LIMIT.fieldValue),
      inline: false
    });
  }

  if (digest.actionRequired) {
    fields.push({
      name: "➡️ Action required",
      value: truncate(digest.actionRequired, LIMIT.fieldValue),
      inline: false
    });
  }

  if (Array.isArray(digest.urls) && digest.urls.length) {
    // Keep adding links until the 1024-char field cap would be breached.
    const shown = [];
    let len = 0;
    for (const u of digest.urls) {
      const line = `• ${u}`;
      if (len + line.length + 1 > LIMIT.fieldValue - 40) break;
      shown.push(line);
      len += line.length + 1;
    }
    const hidden = digest.urls.length - shown.length;
    fields.push({
      name: `🔗 Links (${digest.urls.length})`,
      value: truncate(shown.join("\n") + (hidden > 0 ? `\n…and ${hidden} more` : ""), LIMIT.fieldValue),
      inline: false
    });
  }

  const attachNote = [];
  for (const f of uploadable) attachNote.push(`📎 ${f.filename} (${(f.buffer.length / 1024).toFixed(1)} KB) — attached below`);
  for (const s of skipped) attachNote.push(`⚠️ ${s.filename} — not uploaded: ${s.reason}`);
  if (attachNote.length) {
    fields.push({
      name: "Attachments",
      value: truncate(attachNote.join("\n"), LIMIT.fieldValue),
      inline: false
    });
  }

  if (!digest.aiSucceeded) {
    fields.push({
      name: "⚠️ AI summary unavailable",
      value: truncate(`Falling back to the raw mail snippet. ${digest.aiError || ""}`.trim(), LIMIT.fieldValue),
      inline: false
    });
  }

  const description = digest.summary || digest.snippet || "_No content extracted from this mail._";

  const embed = {
    title: truncate(`📬 ${digest.subject || "(no subject)"}`, LIMIT.title),
    // Clicking the title opens the primary link from the mail, when there is one.
    ...(digest.urls?.[0] ? { url: digest.urls[0] } : {}),
    color: PRIORITY_COLOR[priority],
    author: { name: truncate(clientName, LIMIT.title) },
    description: truncate(description, LIMIT.description),
    fields: fields.slice(0, LIMIT.fields),
    timestamp: digest.date ? new Date(digest.date).toISOString() : new Date().toISOString(),
    footer: { text: truncate(`FlashFire • Mail AI • ${digest.aiModel || "gpt-4o-mini"}`, LIMIT.fieldName) }
  };

  const result = await postToWebhook(MAIL_WEBHOOK, { embeds: [embed], allowed_mentions: { parse: [] } }, uploadable);
  return { ...result, skipped };
}

// ─── Public: daily 5am summary ──────────────────────────────────────

export function buildDailySummaryHeader(a = {}, now = new Date()) {
  const useful = Number(a.usefulMails || 0);
  const hours = a.windowHours || 24;
  const day = now.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
  const connected = Number(a.connectedMailboxes ?? 0);
  const scanned = Number(a.scannedClients ?? 0);
  const notConnected = Number(a.notConnected ?? 0);
  const headline = useful
    ? `${useful} hiring update${useful === 1 ? "" : "s"} (interview, assessment or offer) arrived for clients in the last ${hours} hours. Each one was posted here when it came in; reminders and updated invites for the same one are counted and posted once.`
    : `No interviews, assessments or offers arrived for clients in the last ${hours} hours.`;
  return {
    title: `📊 Daily mail report · ${day}`,
    color: useful > 0 ? 0x22c55e : 0x3b82f6,
    description: headline,
    fields: [
      { name: "Hiring updates", value: String(useful), inline: true },
      { name: "Inboxes connected", value: `${connected} of ${scanned} active clients`, inline: true },
      { name: "Emails read", value: String(a.totalMails ?? 0), inline: true },
      ...(notConnected
        ? [{ name: "Needs attention", value: `${notConnected} active client${notConnected === 1 ? " has" : "s have"} no inbox connected, so we can't see their replies.`, inline: false }]
        : [])
    ],
    timestamp: now.toISOString(),
    footer: { text: "Flashfire · Daily mail report, 5 AM IST" }
  };
}

/**
 * The 5 AM report. Any hiring update the hourly poll failed to post follows
 * as its own message via notifyUsefulMailLine().
 *
 * @param {Object} a - { scannedClients, connectedMailboxes, notConnected,
 *                        totalMails, usefulMails, windowHours }
 * @param {Object} [opts]
 * @param {Array}  [opts.extraEmbeds] - more cards on the same message (client
 *                        email breakdown, AI cost)
 */
export async function notifyDailySummaryHeader(a = {}, { extraEmbeds = [] } = {}) {
  // Discord takes up to 10 embeds per message.
  const embeds = [buildDailySummaryHeader(a), ...extraEmbeds.filter(Boolean)].slice(0, 10);
  return postToWebhook(MAIL_WEBHOOK, { embeds, allowed_mentions: { parse: [] } });
}

const USEFUL_META = {
  interview: { emoji: "🎉", label: "Interview", phrase: "an interview invite", color: 0x7c3aed },
  assessment: { emoji: "📝", label: "Assessment", phrase: "an assessment", color: 0x0891b2 },
  offer: { emoji: "🏆", label: "Offer", phrase: "a job offer", color: 0x16a34a }
};
const CHECK_COLOR = 0xf59e0b; // amber: a human has to look

// "Acme Talent <no-reply@acme.com>" -> "Acme Talent (no-reply@acme.com)"; a bare
// address stays as it is. Angle brackets read as noise in Discord.
function senderLabel(from) {
  const raw = String(from || "").trim();
  const m = raw.match(/^"?([^"<]*?)"?\s*<([^>]+)>$/);
  if (!m) return raw || "Unknown sender";
  return m[1] ? `${m[1]} (${m[2]})` : m[2];
}

/**
 * The card for one hiring update (interview / assessment / offer). Pure, so
 * the tests read the exact payload.
 *
 * @param {Object} a - { clientName, clientEmail, category, unverified, subject,
 *                      from, receivedAt, company, role,
 *                      job?: { jobTitle, companyName, source } }
 *   `job` is the matched card (src/services/mailJobSource.js). `company` and
 *   `role` are what the AI check read from the mail, used when no card matched.
 *   `unverified` (or a legacy "x (unverified ...)" category) means the second
 *   check could not run, so the card asks a human to open the mail.
 */
export function buildUsefulMailEmbed(a = {}) {
  const rawCategory = String(a.category || "");
  const unverified = a.unverified === true || /unverified/i.test(rawCategory);
  const category = rawCategory.split(/\s/)[0].toLowerCase();
  const meta = USEFUL_META[category] || { emoji: "⭐", label: "Hiring update", phrase: "a hiring update", color: 0x22c55e };
  const who = a.clientName || a.clientEmail || "A client";
  const company = a.job?.companyName || a.company || "";
  const role = a.job?.jobTitle || a.role || "";
  const fromCompany = company ? ` from **${company}**` : "";
  const forRole = role ? ` for **${role}**` : "";
  const sentence = unverified
    ? `This looks like ${meta.phrase} for **${who}**${fromCompany}${forRole}, but our second check could not confirm it. Please open the email and check before telling the client.`
    : `**${who}** got ${meta.phrase}${fromCompany}${forRole}.`;
  const fields = [
    ...(company ? [{ name: "Company", value: truncate(company, LIMIT.fieldValue), inline: true }] : []),
    ...(role ? [{ name: "Role", value: truncate(role, LIMIT.fieldValue), inline: true }] : []),
    { name: "From", value: truncate(senderLabel(a.from), LIMIT.fieldValue), inline: false },
    { name: "Received", value: a.receivedAt ? discordTimestamp(a.receivedAt, "R") : "Unknown", inline: true },
    {
      name: "Job source",
      value: a.job ? truncate(a.job.source || "Not recorded", LIMIT.fieldValue) : "No matching job card on the board",
      inline: true
    }
  ];
  return {
    title: truncate(`${unverified ? "⚠️ Please check" : `${meta.emoji} ${meta.label}`} · ${who}`, LIMIT.title),
    color: unverified ? CHECK_COLOR : meta.color,
    description: truncate(`${sentence}\n> ${a.subject || "(no subject)"}`, LIMIT.description),
    fields,
    timestamp: a.receivedAt ? new Date(a.receivedAt).toISOString() : new Date().toISOString(),
    footer: { text: "Flashfire · Mail" }
  };
}

/**
 * The public #client-interview-updates channel. Everyone in the server can read
 * it. It gets every verified interview, assessment and offer, with the
 * company, role and sender so the team can see who it came from. The subject,
 * the job source and the client's own email stay out.
 */
export function interviewUpdatesWebhook(env = process.env) {
  return String(env.CLIENT_INTERVIEW_UPDATES_DISCORD_WEBHOOK || "").trim();
}

const PUBLIC_CATEGORIES = new Set(["interview", "assessment", "offer"]);

/** True when a hiring update belongs in the public channel. */
export function isPublicMilestone(a = {}) {
  const rawCategory = String(a.category || "");
  if (a.unverified === true || /unverified/i.test(rawCategory)) return false;
  return PUBLIC_CATEGORIES.has(rawCategory.split(/\s/)[0].toLowerCase());
}

/** The public card: who, what, company, role and sender. Pure, for the tests. */
export function buildPublicMilestoneEmbed(a = {}) {
  const category = String(a.category || "").split(/\s/)[0].toLowerCase();
  const meta = USEFUL_META[category] || USEFUL_META.interview;
  // Callers fall back to the client's email when the name is missing. The
  // client's own address never goes in a public channel; the sender's does.
  const name = String(a.clientName || "").trim();
  const who = name && !name.includes("@") ? name : "A Flashfire client";
  const company = a.job?.companyName || a.company || "";
  const role = a.job?.jobTitle || a.role || "";
  const fromCompany = company ? ` from **${company}**` : "";
  const forRole = role ? ` for **${role}**` : "";
  return {
    title: truncate(`${meta.emoji} ${meta.label} · ${who}`, LIMIT.title),
    color: meta.color,
    description: truncate(`**${who}** got ${meta.phrase}${fromCompany}${forRole}.`, LIMIT.description),
    fields: [
      ...(company ? [{ name: "Company", value: truncate(company, LIMIT.fieldValue), inline: true }] : []),
      ...(role ? [{ name: "Role", value: truncate(role, LIMIT.fieldValue), inline: true }] : []),
      // The AI check does not always find the company; the sender always
      // shows where the mail came from.
      { name: "From", value: truncate(senderLabel(a.from), LIMIT.fieldValue), inline: false },
      { name: "Received", value: a.receivedAt ? discordTimestamp(a.receivedAt, "R") : "Unknown", inline: true }
    ],
    timestamp: a.receivedAt ? new Date(a.receivedAt).toISOString() : new Date().toISOString(),
    footer: { text: "Flashfire · Client wins" }
  };
}

/**
 * One message per hiring update. See buildUsefulMailEmbed for the shape.
 *
 * A verified interview or offer is also posted to the public channel, but only
 * after the ops post succeeds: a failed ops post is retried by the caller, and
 * posting the public card before that would post it once per retry. Both
 * callers dedupe per outcome and stamp discordPostedAt, so the public channel
 * gets one card per interview or offer. A failed public post is logged and not
 * retried; it never fails the ops result.
 */
export async function notifyUsefulMailLine(a = {}) {
  const result = await postToWebhook(MAIL_WEBHOOK, { embeds: [buildUsefulMailEmbed(a)], allowed_mentions: { parse: [] } });
  const publicHook = interviewUpdatesWebhook();
  if (result.ok && publicHook && isPublicMilestone(a)) {
    const pub = await postToWebhook(publicHook, { embeds: [buildPublicMilestoneEmbed(a)], allowed_mentions: { parse: [] } });
    if (!pub.ok) {
      console.warn(`[discord] client-interview-updates post failed for ${a.clientEmail || a.clientName || "unknown"}: ${pub.error}`);
    }
    return { ...result, publicPosted: pub.ok };
  }
  return { ...result, publicPosted: false };
}

/**
 * Jev watch card (src/services/mailJevWatch.js). Goes to MAIL_JEV_WATCH_WEBHOOK
 * when set, so the ops milestone channel can stay milestone-only; without it
 * the card lands in the mail channel. Only clients an operator switched on
 * (ClientReminderConfig.jevWatchEnabled) ever produce one.
 */
export function jevWatchWebhook(env = process.env) {
  return String(env.MAIL_JEV_WATCH_WEBHOOK || "").trim() || MAIL_WEBHOOK;
}

/** One embed, or up to 10 in one message (the backfill sends several). */
export async function notifyJevWatch(embedOrEmbeds) {
  const embeds = (Array.isArray(embedOrEmbeds) ? embedOrEmbeds : [embedOrEmbeds]).slice(0, 10);
  return postToWebhook(jevWatchWebhook(), { embeds, allowed_mentions: { parse: [] } });
}

export const __testables = { truncate, pickUploadable, discordTimestamp };
