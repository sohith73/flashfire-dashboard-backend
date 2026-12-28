// Operations > Auto fill: what the Auto Apply extension has learned for a client.
//
//   GET    /operations/autofill-answers
//   PUT    /operations/autofill-answers      { field | id | question, answer, board? }
//   DELETE /operations/autofill-answers/:id  (an answer's id, or "field-<detail>")
//   GET    /operations/autofill-activity?type=missed|learned|edited&limit=&before=
//
// The first three answer { ok, details, answers } (see answersView), so the tab always
// shows what is stored. Errors are { ok:false, error, message }.
//
// Auth: LocalTokenValidator, and the token must be the client session Operations
// minted for an operator. It names the client, so no email in the request is
// trusted, and a client's own login gets 403. It also names the operator, who is
// saved with every edit.

import mongoose from "mongoose";
import { AutofillActivity } from "../../Schema_Models/AutofillActivity.js";
import { SpeedyApplyProfile } from "../../Schema_Models/SpeedyApplyProfile.js";
import { isOperatorView, normalizeEmail } from "../../Utils/AuthToken.js";
import { activityView, recordAnswerChanges } from "../../Utils/autofillActivity.js";
import { AnswerInputError, answersView, planAnswerDelete, planAnswerSave, updateSavedAnswers } from "../../Utils/speedyApplyAnswers.js";

const fail = (res, status, error, message) => res.status(status).json({ ok: false, error, message });

function clientOf(req, res) {
  if (!isOperatorView(req.user)) {
    fail(res, 403, "operators_only", "Only operators can open Auto fill. Open the client from Operations again.");
    return "";
  }
  return req.authEmail;
}

/** Runs one change made in the tab, logs it, and answers with the fresh list. */
async function applyChange(req, res, clientEmail, plan) {
  let before = [];
  const { savedAnswers, profile } = await updateSavedAnswers(clientEmail, (stored, current) => {
    before = stored;
    return plan(stored, current);
  });
  await recordAnswerChanges(clientEmail, before, savedAnswers, { by: operatorOf(req) });
  return res.status(200).json({ ok: true, ...answersView(savedAnswers, profile) });
}

const operatorOf = (req) => normalizeEmail(req.user.operator).slice(0, 120);

function handleError(res, err, what) {
  if (err instanceof AnswerInputError) return fail(res, err.status, err.code, err.message);
  console.error(`[autofill-answers] ${what} failed:`, err?.message || err);
  return fail(res, 500, "server_error", `Could not ${what} the answers. Try again.`);
}

export async function listAutofillAnswers(req, res) {
  const clientEmail = clientOf(req, res);
  if (!clientEmail) return undefined;
  try {
    const doc = await SpeedyApplyProfile.findOne({ clientEmail }).select("savedAnswers profile").lean();
    res.set("Cache-Control", "no-store");
    return res.status(200).json({ ok: true, ...answersView(doc?.savedAnswers, doc?.profile) });
  } catch (err) {
    return handleError(res, err, "load");
  }
}

export async function saveAutofillAnswer(req, res) {
  const clientEmail = clientOf(req, res);
  if (!clientEmail) return undefined;
  try {
    return await applyChange(req, res, clientEmail, planAnswerSave(req.body || {}, { by: operatorOf(req) }));
  } catch (err) {
    return handleError(res, err, "save");
  }
}

export async function deleteAutofillAnswer(req, res) {
  const clientEmail = clientOf(req, res);
  if (!clientEmail) return undefined;
  try {
    return await applyChange(req, res, clientEmail, planAnswerDelete(req.params.id));
  } catch (err) {
    return handleError(res, err, "delete");
  }
}

const PAGE_DEFAULT = 20;
const PAGE_MAX = 100;
const ACTIVITY_FILTERS = {
  missed: { type: "fill", $or: [{ "missed.0": { $exists: true } }, { error: { $gt: "" } }] },
  learned: { type: "learned" },
  edited: { type: "edited" },
};

/** Newest first, one page at a time: pass nextBefore back as `before` for the next one. */
export async function listAutofillActivity(req, res) {
  const clientEmail = clientOf(req, res);
  if (!clientEmail) return undefined;
  const type = String(req.query.type || "");
  const before = String(req.query.before || "");
  if (type && !Object.hasOwn(ACTIVITY_FILTERS, type)) return fail(res, 400, "unknown_type", "That kind of log does not exist.");
  if (before && !/^[a-f0-9]{24}$/i.test(before)) return fail(res, 400, "bad_page", "That page marker is not valid. Refresh the list.");
  const limit = Math.min(PAGE_MAX, Math.max(1, parseInt(req.query.limit, 10) || PAGE_DEFAULT));

  const filter = { clientEmail, ...(ACTIVITY_FILTERS[type] || {}) };
  if (before) filter._id = { $lt: new mongoose.Types.ObjectId(before) };
  try {
    const rows = await AutofillActivity.find(filter).sort({ _id: -1 }).limit(limit + 1).lean();
    const page = rows.slice(0, limit);
    res.set("Cache-Control", "no-store");
    return res.status(200).json({ ok: true, items: page.map(activityView), nextBefore: rows.length > limit ? String(page[page.length - 1]._id) : null });
  } catch (err) {
    console.error("[autofill-activity] load failed:", err?.message || err);
    return fail(res, 500, "server_error", "Could not load the activity log. Try again.");
  }
}
