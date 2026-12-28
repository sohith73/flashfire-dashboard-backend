// What the Auto Apply extension has learned about one client: the answers typed,
// corrected or accepted on job applications, plus the ones an operator set in
// the dashboard (Operations > Auto fill). Stored on SpeedyApplyProfile.savedAnswers.
//
// One entry per question per job board ("*" = every board):
//   { questionNormalized, questionText, kind, answer, board, portal, host, savedAt,
//     source, uses, lastUsedAt, by, field?, fieldValue?, profileWas?, deleted? }
//
//   source  "typed"      a person answered a question autofill left empty
//           "corrected"  a person changed what autofill had filled
//           "dashboard"  set by an operator in the Auto fill tab
//           "filled"     autofill's own answer, sent as it was. Shown in the tab;
//                        never beats an answer a person gave.
//           (none)       sent by an extension older than 1.21: typed
//   field   the profile detail the answer states (noticePeriod...). It then
//           answers every wording of that question, until the client's profile
//           value moves on from `profileWas`.
//   deleted a tombstone, so another device cannot bring the answer back.
//
// mergeSavedAnswers is the same rule as mergeSavedAnswerLists in the extension's
// shared/storage.js. Keep them in step.

import crypto from "crypto";
import { SpeedyApplyProfile } from "../Schema_Models/SpeedyApplyProfile.js";

export const SAVED_ANSWERS_MAX = 500;
export const ALL_BOARDS = "*";

const KINDS = new Set(["text", "select", "radio", "checkbox", "listbox", "combobox", "any"]);
const SOURCES = new Set(["typed", "corrected", "filled", "dashboard"]);
const YES_NO = ["Yes", "No"];

// The profile details an operator can set for every job board. Names are the
// extension's own profile keys (popup/components/profile-form.js).
export const PROFILE_DETAILS = [
  { field: "noticePeriod", label: "Notice period", hint: "A duration, like 90 days or 1 month" },
  { field: "availabilityDate", label: "Earliest start date", hint: "Like Immediately, or 2027-02-01" },
  { field: "salaryExpectation", label: "Expected salary", hint: "Like 120000" },
  { field: "yearsOfExperience", label: "Years of experience", hint: "Like 5" },
  { field: "workAuthorized", label: "Authorized to work", options: YES_NO },
  { field: "requiresVisaSponsorship", label: "Needs visa sponsorship", options: YES_NO },
  { field: "workAuthorizationNote", label: "Work authorization note", hint: "Like H1B valid until 2027" },
  { field: "willingToRelocate", label: "Willing to relocate", options: YES_NO },
  { field: "willingToWorkOnsite", label: "Willing to work on-site", options: YES_NO },
  { field: "remotePreference", label: "Remote preference", options: ["Remote", "Hybrid", "On-site", "No preference"] },
  { field: "referralSource", label: "How they heard about the job", hint: "Like LinkedIn" },
];
const DETAIL_BY_FIELD = new Map(PROFILE_DETAILS.map((d) => [d.field, d]));

// Never stored, whoever sends it.
const SENSITIVE_RE = /\b(password|passcode|one time (code|password)|verification code|security code|cvv|cvc|card number|credit card|debit card|account number|routing number|iban|social security|ssn|passport number|national id|tax id)\b/;

const str = (v, max) => String(v ?? "").slice(0, max);
const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
const time = (v) => Date.parse(v || "") || 0;

/** "Are you willing to relocate?*" -> "are you willing to relocate". Same as saNormalizeQuestion. */
export function normalizeQuestion(text) {
  return String(text || "").toLowerCase()
    .replace(/\((optional|required)\)/g, " ")
    .replace(/\*/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Questions that ask for a profile detail in any wording. Same table as
// SA_DETAIL_QUESTIONS in the extension's content/saved-answers.js.
const DETAIL_QUESTIONS = [
  { field: "noticePeriod", re: /\bnotice period\b/ },
  { field: "willingToRelocate", re: /\b(willing|open|able) to relocat(e|ing|ion)$/ },
];
const detailAsked = (questionNormalized) => DETAIL_QUESTIONS.find((d) => d.re.test(questionNormalized))?.field || "";

/** The answer as a profile value: "90" to "Notice period (in days)" is "90 days". */
export function detailAnswer(field, questionNormalized, answer) {
  const text = String(answer ?? "").trim();
  if (field === "noticePeriod" && /^\d+$/.test(text)) {
    const unit = questionNormalized.match(/\b(day|week|month)s?\b/)?.[1];
    return unit ? `${text} ${unit}${text === "1" ? "" : "s"}` : "";
  }
  return text;
}

/** The job board an answer belongs to. Older extensions sent only portal and host. */
export function boardOf(e) {
  if (e?.board) return e.board;
  if (e?.deleted) return ALL_BOARDS; // deleted before 1.21: everywhere
  if (e?.portal && e.portal !== "generic") return e.portal;
  return e?.host || ALL_BOARDS;
}

const keyOf = (e) => `${boardOf(e)}|${e.questionNormalized}`;
export const answerId = (e) => crypto.createHash("sha1").update(keyOf(e)).digest("hex").slice(0, 16);

const isFilled = (e) => !e.deleted && e.source === "filled";
const isTrusted = (e) => !e.deleted && e.source !== "filled";

/** Drops malformed entries: the extension fills real applications from these. */
export function cleanSavedAnswers(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const questionNormalized = str(e.questionNormalized, 250).trim();
    if (questionNormalized.length < 3 || !KINDS.has(e.kind) || SENSITIVE_RE.test(questionNormalized)) continue;
    const savedAt = str(e.savedAt, 40);
    if (!time(savedAt)) continue;
    const base = { questionNormalized, questionText: str(e.questionText, 250), kind: e.kind, savedAt };
    if (typeof e.board === "string" && /^(\*|[a-z0-9.-]{1,200})$/.test(e.board)) base.board = e.board;
    if (e.deleted === true) {
      out.push({ ...base, answer: "", deleted: true });
      continue;
    }
    let answer;
    if (Array.isArray(e.answer)) {
      answer = e.answer.slice(0, 20).map((a) => str(a, 300)).filter((a) => a.trim());
      if (!answer.length) continue;
    } else {
      answer = str(e.answer, 300);
      if (!answer.trim()) continue;
    }
    const clean = { ...base, answer, portal: str(e.portal, 40), host: str(e.host, 200) };
    if (SOURCES.has(e.source)) clean.source = e.source;
    if (Number.isInteger(e.uses) && e.uses > 0) clean.uses = Math.min(e.uses, 100000);
    if (time(e.lastUsedAt)) clean.lastUsedAt = str(e.lastUsedAt, 40);
    if (typeof e.by === "string" && e.by) clean.by = str(e.by, 120);
    if (DETAIL_BY_FIELD.has(e.field)) {
      clean.field = e.field;
      clean.fieldValue = str(e.fieldValue ?? (Array.isArray(answer) ? "" : answer), 300);
      if (e.profileWas !== undefined) clean.profileWas = str(e.profileWas, 300);
    }
    out.push(clean);
  }
  return out;
}

// Autofill's own answers rank below everything a person did; then the newer wins.
function beats(next, prev) {
  // The same answer, but one copy went through a version that drops `source`.
  if (!next.deleted && !prev.deleted && !next.source !== !prev.source && time(next.savedAt) === time(prev.savedAt)
    && JSON.stringify(next.answer) === JSON.stringify(prev.answer)) return !!next.source;
  if (isFilled(next) !== isFilled(prev)) return isFilled(prev);
  return time(next.savedAt) >= time(prev.savedAt);
}

/** Per question and board the better entry wins, so no device loses what another learned. */
export function mergeSavedAnswers(stored, incoming) {
  const byKey = new Map();
  for (const e of [...cleanSavedAnswers(stored), ...cleanSavedAnswers(incoming)]) {
    const key = keyOf(e);
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, e); continue; }
    const [win, lose] = beats(e, prev) ? [e, prev] : [prev, e];
    if (!win.deleted && !lose.deleted && JSON.stringify(win.answer) === JSON.stringify(lose.answer)) {
      const uses = Math.max(win.uses || 0, lose.uses || 0);
      const last = time(win.lastUsedAt) >= time(lose.lastUsedAt) ? win.lastUsedAt : lose.lastUsedAt;
      byKey.set(key, { ...win, ...(uses ? { uses } : {}), ...(last ? { lastUsedAt: last } : {}) });
    } else {
      byKey.set(key, win);
    }
  }
  // A tombstone from an older extension names no board: it removes the answer everywhere.
  for (const t of [...byKey.values()].filter((e) => e.deleted && !e.board)) {
    for (const [key, e] of byKey) {
      if (!e.deleted && e.questionNormalized === t.questionNormalized && time(e.savedAt) <= time(t.savedAt)) byKey.delete(key);
    }
  }
  const merged = [...byKey.values()].sort((a, b) => time(a.savedAt) - time(b.savedAt));
  let extra = merged.length - SAVED_ANSWERS_MAX;
  if (extra <= 0) return merged;
  const kept = merged.filter((e) => !(isFilled(e) && extra-- > 0));
  return kept.slice(-SAVED_ANSWERS_MAX);
}

/**
 * Who gave each answer. The server says so, not the extension: an entry that is
 * already stored keeps its name, a new or changed one gets this session's operator.
 */
export function stampOperator(merged, stored, operatorEmail) {
  const before = new Map(cleanSavedAnswers(stored).map((e) => [keyOf(e), e]));
  return merged.map((e) => {
    if (e.deleted) return e;
    const prev = before.get(keyOf(e));
    const { by, ...rest } = e;
    const name = prev && prev.savedAt === e.savedAt ? prev.by : operatorEmail;
    return name ? { ...rest, by: name } : rest;
  });
}

/**
 * Change one client's answers. Two devices, or a device and the dashboard, can
 * save in the same instant: the revision check makes the loser run again on the
 * fresh list instead of overwriting it.
 */
export async function updateSavedAnswers(clientEmail, change) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const doc = await SpeedyApplyProfile.findOne({ clientEmail }).select("savedAnswers savedAnswersRev profile").lean();
    const next = change(doc?.savedAnswers || [], doc?.profile || null);
    if (!doc) {
      try {
        await SpeedyApplyProfile.create({ clientEmail, savedAnswers: next, savedAnswersRev: 1 });
        return { savedAnswers: next, profile: null };
      } catch (err) {
        if (err?.code !== 11000) throw err;
        continue; // created by someone else a moment ago
      }
    }
    const rev = doc.savedAnswersRev ?? null; // null also matches a document without the field
    const r = await SpeedyApplyProfile.updateOne({ clientEmail, savedAnswersRev: rev }, { $set: { savedAnswers: next, savedAnswersRev: (rev || 0) + 1 } });
    if (r.matchedCount) return { savedAnswers: next, profile: doc.profile || null };
  }
  throw new Error("saved answers are being changed by too many sessions at once");
}

// ---- The Auto fill tab ------------------------------------------------------

const detailValue = (e) => String(e.fieldValue || "");

// The answer that states one profile detail: the newest a person gave, unless the
// client's profile was changed after it.
function detailWinner(live, field, profile) {
  let best = null;
  for (const e of live) {
    if (e.field !== field || !isTrusted(e) || !detailValue(e)) continue;
    if (e.profileWas !== undefined && !same(e.profileWas, profile?.[field])) continue;
    if (!best || time(e.savedAt) >= time(best.savedAt)) best = e;
  }
  return best;
}

/** What the tab shows: { details: [...], answers: [...] }, answers newest first. */
export function answersView(savedAnswers, profile) {
  const live = cleanSavedAnswers(savedAnswers).filter((e) => !e.deleted);
  const winners = new Map(PROFILE_DETAILS.map((d) => [d.field, detailWinner(live, d.field, profile)]));
  const details = PROFILE_DETAILS.map((d) => {
    const w = winners.get(d.field);
    return {
      field: d.field,
      label: d.label,
      hint: d.hint || "",
      options: d.options || null,
      value: w ? detailValue(w) : str(profile?.[d.field], 300),
      profileValue: str(profile?.[d.field], 300),
      source: w ? w.source || "typed" : profile?.[d.field] ? "profile" : "",
      board: w ? boardOf(w) : "",
      savedAt: w?.savedAt || null,
      by: w?.by || "",
    };
  });
  const answers = live
    .filter((e) => !isDetailEntry(e))
    .map((e) => ({
      id: answerId(e),
      question: e.questionText || e.questionNormalized,
      answer: e.answer,
      multiple: e.kind === "checkbox",
      board: boardOf(e),
      host: e.host || "",
      source: e.source || "typed",
      uses: e.uses || 0,
      lastUsedAt: e.lastUsedAt || null,
      savedAt: e.savedAt,
      by: e.by || "",
      // A newer answer to the same detail is used instead of this one.
      replacedBy: e.field && isTrusted(e) && winners.get(e.field) !== e ? DETAIL_BY_FIELD.get(e.field).label : "",
    }))
    .sort((a, b) => time(b.lastUsedAt || b.savedAt) - time(a.lastUsedAt || a.savedAt));
  return { details, answers };
}

const detailQuestion = (field) => `profile detail ${field.toLowerCase()}`;
const isDetailEntry = (e) => !!e.field && e.questionNormalized === detailQuestion(e.field);
const tombstone = (e, savedAt) => ({ questionNormalized: e.questionNormalized, questionText: e.questionText || "", kind: e.kind, answer: "", board: boardOf(e), savedAt, deleted: true });

// Marks an answer to a detail question, so it is used for every wording of it.
function setDetail(entry, profile) {
  const field = Array.isArray(entry.answer) ? "" : detailAsked(entry.questionNormalized);
  if (!field) return entry;
  return Object.assign(entry, { field, fieldValue: detailAnswer(field, entry.questionNormalized, entry.answer), profileWas: String(profile?.[field] ?? "") });
}

export class AnswerInputError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * One change made in the tab, as a function for updateSavedAnswers.
 *   { field, answer }                 set a client detail
 *   { id, answer, board? }            edit an answer (and where it applies)
 *   { question, answer, board? }      add an answer
 */
export function planAnswerSave(input, { by = "", now = new Date() } = {}) {
  const asList = Array.isArray(input?.answer);
  const answer = asList
    ? input.answer.map((a) => String(a ?? "").trim()).filter(Boolean).slice(0, 20)
    : String(input?.answer ?? "").trim();
  if (!answer.length) throw new AnswerInputError("answer_required", "Type an answer.");
  if ([].concat(answer).some((a) => a.length > 300)) throw new AnswerInputError("answer_too_long", "Keep the answer under 300 characters.");
  const board = input.board === undefined ? undefined : String(input.board || ALL_BOARDS).trim().toLowerCase();
  if (board !== undefined && !/^(\*|[a-z0-9.-]{1,200})$/.test(board)) throw new AnswerInputError("invalid_board", "That job board name is not valid.");

  const field = input.field ? DETAIL_BY_FIELD.get(input.field) : null;
  if (input.field && !field) throw new AnswerInputError("unknown_detail", "That client detail does not exist.");
  if (field && (asList || (field.options && !field.options.includes(answer)))) throw new AnswerInputError("invalid_answer", `Choose one of: ${(field.options || []).join(", ")}.`);

  const question = String(input.question ?? "").replace(/\s+/g, " ").trim();
  const questionNormalized = normalizeQuestion(question);
  if (!field && !input.id) {
    if (questionNormalized.length < 3) throw new AnswerInputError("question_required", "Type the question as the form asks it.");
    if (questionNormalized.length > 250) throw new AnswerInputError("question_too_long", "Keep the question under 250 characters.");
    if (SENSITIVE_RE.test(questionNormalized)) throw new AnswerInputError("sensitive_question", "Passwords, card details and ID numbers cannot be saved here.");
  }

  return (stored, profile) => {
    // Newer than everything stored, so a device with a fast clock cannot outrank this edit.
    const newest = Math.max(0, ...cleanSavedAnswers(stored).map((e) => time(e.savedAt)));
    const savedAt = new Date(Math.max(now.getTime(), Math.min(newest + 1, now.getTime() + 24 * 3600 * 1000))).toISOString();
    const base = { source: "dashboard", savedAt, ...(by ? { by } : {}) };
    if (field) {
      return mergeSavedAnswers(stored, [{
        ...base, questionNormalized: detailQuestion(field.field), questionText: field.label, kind: "any", answer, board: ALL_BOARDS,
        field: field.field, fieldValue: answer, profileWas: String(profile?.[field.field] ?? ""),
      }]);
    }
    if (input.id) {
      const old = cleanSavedAnswers(stored).find((e) => !e.deleted && answerId(e) === input.id);
      if (!old) throw new AnswerInputError("answer_not_found", "That answer no longer exists. Refresh the list.", 404);
      if ((old.kind === "checkbox") !== asList) throw new AnswerInputError("invalid_answer", old.kind === "checkbox" ? "Send the ticked options as a list." : "Send one answer.");
      const { uses, lastUsedAt, ...rest } = old;
      const next = { ...rest, ...base, answer, board: board ?? boardOf(old) };
      setDetail(next, profile);
      const moved = boardOf(next) !== boardOf(old) ? [tombstone(old, savedAt)] : [];
      return mergeSavedAnswers(stored, [...moved, next]);
    }
    const added = { ...base, questionNormalized, questionText: question.slice(0, 250), kind: asList ? "checkbox" : "any", answer, board: board ?? ALL_BOARDS };
    return mergeSavedAnswers(stored, [setDetail(added, profile)]);
  };
}

/** Delete one answer by id, or everything that sets a client detail ("field-noticePeriod"). */
export function planAnswerDelete(id, { now = new Date() } = {}) {
  const field = String(id || "").startsWith("field-") ? String(id).slice(6) : "";
  if (field && !DETAIL_BY_FIELD.has(field)) throw new AnswerInputError("unknown_detail", "That client detail does not exist.", 404);
  return (stored) => {
    const live = cleanSavedAnswers(stored).filter((e) => !e.deleted);
    const gone = live.filter((e) => (field ? e.field === field && isTrusted(e) : answerId(e) === id));
    if (!gone.length) throw new AnswerInputError("answer_not_found", "That answer no longer exists. Refresh the list.", 404);
    return mergeSavedAnswers(stored, gone.map((e) => tombstone(e, new Date(Math.max(now.getTime(), time(e.savedAt) + 1)).toISOString())));
  };
}
