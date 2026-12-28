// Operations > Auto fill: what the Auto Apply extension has learned for a client.
//
//   GET    /operations/autofill-answers
//   PUT    /operations/autofill-answers      { field | id | question, answer, board?, operatorEmail? }
//   DELETE /operations/autofill-answers/:id  (an answer's id, or "field-<detail>")
//
// All three answer { ok, details, answers } (see answersView), so the tab always
// shows what is stored. Errors are { ok:false, error, message }.
//
// Auth: LocalTokenValidator, and the token must be the client session Operations
// minted for an operator. It names the client, so no email in the request is
// trusted, and a client's own login gets 403.

import { SpeedyApplyProfile } from "../../Schema_Models/SpeedyApplyProfile.js";
import { isOperatorView, normalizeEmail } from "../../Utils/AuthToken.js";
import { AnswerInputError, answersView, planAnswerDelete, planAnswerSave, updateSavedAnswers } from "../../Utils/speedyApplyAnswers.js";

const fail = (res, status, error, message) => res.status(status).json({ ok: false, error, message });

function clientOf(req, res) {
  if (!isOperatorView(req.user)) {
    fail(res, 403, "operators_only", "Only operators can open Auto fill. Open the client from Operations again.");
    return "";
  }
  return req.authEmail;
}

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
    const plan = planAnswerSave(req.body || {}, { by: normalizeEmail(req.body?.operatorEmail).slice(0, 120) });
    const { savedAnswers, profile } = await updateSavedAnswers(clientEmail, plan);
    return res.status(200).json({ ok: true, ...answersView(savedAnswers, profile) });
  } catch (err) {
    return handleError(res, err, "save");
  }
}

export async function deleteAutofillAnswer(req, res) {
  const clientEmail = clientOf(req, res);
  if (!clientEmail) return undefined;
  try {
    const { savedAnswers, profile } = await updateSavedAnswers(clientEmail, planAnswerDelete(req.params.id));
    return res.status(200).json({ ok: true, ...answersView(savedAnswers, profile) });
  } catch (err) {
    return handleError(res, err, "delete");
  }
}
