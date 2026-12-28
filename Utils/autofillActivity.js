// The Auto fill activity log: what autofill did for a client, which fields it
// missed and what it learned. Shown in Operations > Auto fill.

import mongoose from "mongoose";
import { AutofillActivity } from "../Schema_Models/AutofillActivity.js";
import { boardOf, cleanSavedAnswers } from "./speedyApplyAnswers.js";

export const KEEP_DAYS = 20;
const MISSED_MAX = 60;
const CHANGES_MAX = 50;

const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Only web links: the dashboard shows them as links. */
function webUrl(v) {
  try {
    const u = new URL(String(v || ""));
    if (!/^https?:$/.test(u.protocol)) return "";
    u.hash = "";
    u.username = "";
    u.password = "";
    return u.href.slice(0, 1500);
  } catch {
    return "";
  }
}

/** One autofill run as the extension reports it, or null when it is not one. */
export function cleanFillReport(body) {
  const url = webUrl(body?.url);
  if (!url) return null;
  const seen = new Set();
  const missed = [];
  for (const m of Array.isArray(body.missed) ? body.missed : []) {
    const label = text(m?.label, 250);
    if (!label || seen.has(label) || missed.length >= MISSED_MAX) continue;
    seen.add(label);
    missed.push({ label, required: m.required === true, inProfile: m.inProfile === true, file: m.file === true });
  }
  const board = text(body.board, 200).toLowerCase();
  return {
    type: "fill",
    url,
    board: /^[a-z0-9.-]+$/.test(board) ? board : "",
    jobTitle: text(body.jobTitle, 200),
    company: text(body.company, 200),
    version: text(body.version, 20),
    filled: Math.min(1000, Math.max(0, Math.trunc(Number(body.filled)) || 0)),
    error: text(body.error, 300),
    missed,
  };
}

const shown = (e) => [].concat(e.answer).join(", ");
const keyOf = (e) => `${boardOf(e)}|${e.questionNormalized}`;

/**
 * What a person changed between two versions of a client's answers. Autofill
 * recording what it filled itself is not a change.
 */
export function answerChanges(before, after) {
  const live = (list) => new Map(cleanSavedAnswers(list).filter((e) => !e.deleted && e.source !== "filled").map((e) => [keyOf(e), e]));
  const old = live(before);
  const now = live(after);
  const row = (e) => ({ question: e.questionText || e.questionNormalized, board: boardOf(e), source: e.source || "typed" });
  const changes = [];
  for (const [key, e] of now) {
    const prev = old.get(key);
    if (prev && shown(prev) === shown(e)) continue;
    changes.push({ ...row(e), answer: shown(e), was: prev ? shown(prev) : "", removed: false });
  }
  const stillAsked = new Set(changes.map((c) => c.question));
  for (const [key, e] of old) {
    // Moved to another job board: already listed above.
    if (now.has(key) || stillAsked.has(e.questionText || e.questionNormalized)) continue;
    changes.push({ ...row(e), answer: "", was: shown(e), removed: true });
  }
  return changes;
}

/**
 * Add one row, then remove this client's rows older than KEEP_DAYS. Cleaning only
 * after a new row is in means the last logs of a quiet client are never lost.
 * Throws when the row could not be written.
 */
export async function recordActivity(clientEmail, row, { now = new Date() } = {}) {
  await AutofillActivity.create({ ...row, clientEmail });
  try {
    const cutoff = mongoose.Types.ObjectId.createFromTime(Math.floor(now.getTime() / 1000) - KEEP_DAYS * 24 * 3600);
    await AutofillActivity.deleteMany({ clientEmail, _id: { $lt: cutoff } });
  } catch (err) {
    // The next row cleans up.
    console.error("[autofill-activity] clean-up failed:", err?.message || err);
  }
}

/** Log answer changes. Never throws: the answers themselves are already saved. */
export async function recordAnswerChanges(clientEmail, before, after, { by = "", learned = false } = {}) {
  try {
    const changes = answerChanges(before, after);
    const rows = learned
      ? [["learned", changes.filter((c) => !c.removed)], ["edited", changes.filter((c) => c.removed)]]
      : [["edited", changes]];
    for (const [type, list] of rows) {
      if (list.length) await recordActivity(clientEmail, { type, by, changes: list.slice(0, CHANGES_MAX), total: list.length });
    }
  } catch (err) {
    console.error("[autofill-activity] could not log answer changes:", err?.message || err);
  }
}

/** A row as the dashboard gets it: every field is always there. */
export const activityView = (a) => ({
  id: String(a._id),
  at: a._id.getTimestamp().toISOString(),
  type: a.type,
  by: a.by || "",
  board: a.board || "",
  url: a.url || "",
  jobTitle: a.jobTitle || "",
  company: a.company || "",
  version: a.version || "",
  filled: a.filled || 0,
  error: a.error || "",
  missed: a.missed || [],
  changes: a.changes || [],
  total: a.total || 0,
});
