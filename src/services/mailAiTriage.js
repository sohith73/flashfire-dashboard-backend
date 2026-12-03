// mailAiTriage - a second look at every mail the regexes did NOT flag.
//
// The rules classifier (Utils/mailRulesClassifier.js) is the cheap first pass,
// and it misses real mail: on 2026-11-20 a B&Q interview invite sent through
// iCIMS (talent.icims.eu) was filed as a job-board alert, and learned
// exclusions had been burying real "Interview invitation" and "Online
// Assessment Invitation" mails. So every mail the regexes leave as anything
// other than interview / assessment / offer / rejection is read once here.
//
// This is a FINDER, not a judge. When it spots a milestone or a rejection the
// mail is handed to the normal pipeline under that category, so the existing
// verifier (mailMilestoneVerifier.js) still has the final word before any
// client email. Nothing reaches a client on this call's say-so alone.
//
// Engine: TypeSafe Jev only (src/services/mailJevTriage.js), chosen in code.
// There is no chat-model fallback and no env switch. When Jev cannot answer,
// the result says so (ok:false, transient) and the poll worker holds the mail
// for the next poll rather than reading it with a different model.

import { jevTriage } from "./mailJevTriage.js";

/** Categories the triage may hand back to the pipeline. */
export const TRIAGE_CATEGORIES = new Set(["interview", "assessment", "offer", "rejection"]);

/** Rules categories that already get an AI check downstream; triage skips them. */
export const RULE_FLAGGED_CATEGORIES = TRIAGE_CATEGORIES;

/**
 * Read one mail the rules did not flag, with Jev.
 *
 * @param {{from:string, subject:string, bodyText?:string, snippet?:string, rulesCategory?:string}} mail
 * @param {{fetchImpl?:Function, env?:Object}} [deps] - injected in tests
 * @returns {Promise<{ok:boolean, transient:boolean, category:string, confidence:string, reason:string, model:string, error:string}>}
 *          Always resolves.
 */
export function triageMail(mail, deps = {}) {
  return jevTriage(mail, deps);
}

/**
 * Whether a triage result should send the mail down the milestone/rejection
 * path. Low confidence is ignored: the verifier would only throw it away.
 */
export function triageFlags(t) {
  return Boolean(t?.ok && TRIAGE_CATEGORIES.has(t.category) && (t.confidence === "high" || t.confidence === "medium"));
}
