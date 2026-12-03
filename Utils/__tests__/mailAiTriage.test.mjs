// AI triage: every mail the regexes do not flag gets a Jev read, and a
// learned exclusion that hid a genuine mail switches itself off. Jev is a
// fake fetch; Mongo model methods are swapped in place.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { triageMail, triageFlags, RULE_FLAGGED_CATEGORIES } = await import("../../src/services/mailAiTriage.js");
const { classifyMailByRules, actionForCategory } = await import("../mailRulesClassifier.js");
const { retireExclusionRule, GENUINE_FIXTURES } = await import("../../src/services/mailRegexLearner.js");
const { MailClassifierRule } = await import("../../Schema_Models/MailClassifierRule.js");

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

const BQ = {
  from: "Jack Laycock <kingfisher2+email+1u66m-b131f7bf28@talent.icims.eu>",
  subject: "Interview invitation - Showroom Project Coordinator, B&Q Blackburn",
  bodyText: "Hello Mudassar, thanks for your application to B&Q for the position of Showroom Project Coordinator. I'd like to invite you to an interview, which will take up to an hour."
};

const fakeJev = (choice, confidence, { status = 200 } = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (status !== 200) return { ok: false, status, text: async () => "boom" };
    return { ok: true, json: async () => ({ model: "jev-1.14.0", usage: { input_tokens: 10, output_tokens: 1 }, answers: { category: { type: "choice", choice, confidence } } }) };
  };
  return { fetchImpl, calls };
};
const env = { TYPESAFE_API_KEY: "apikey_test", OPENAI_API_KEY: "sk-test" };

// -- the sender bug that hid the B&Q invite ---------------------------------

test("iCIMS mail is judged on content, not filed as a job-board alert", () => {
  assert.equal(classifyMailByRules(BQ).category, "interview");
  assert.equal(classifyMailByRules({ ...BQ, from: "x@talent.icims.com" }).category, "interview");
  // The talent.com job board is still a job board.
  assert.equal(classifyMailByRules({ ...BQ, from: "alerts@talent.com" }).category, "job-alert");
  assert.equal(classifyMailByRules({ ...BQ, from: "jobs@uk.talent.com" }).category, "job-alert");
  assert.equal(classifyMailByRules({ ...BQ, from: "jobs@linkedin.com" }).category, "job-alert");
});

test("the B&Q invite is a regression fixture no learned exclusion may match", () => {
  assert.ok(GENUINE_FIXTURES.some((f) => /B&Q/.test(f.subject)));
});

// -- triageMail ---------------------------------------------------------------

test("triage: sends the mail to Jev, and only to Jev, and returns the category it found", async () => {
  const { fetchImpl, calls } = fakeJev("interview", 0.97);
  const t = await triageMail({ ...BQ, rulesCategory: "job-alert" }, { fetchImpl, env });
  assert.deepEqual([t.ok, t.category, t.confidence, t.model], [true, "interview", "high", "jev-1.14.0"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(calls[0].body.model, "jev-latest");
  assert.match(calls[0].body.state, /Showroom Project Coordinator/);
});

test("triage: an answer outside the five categories reads as none", async () => {
  const t = await triageMail(BQ, { fetchImpl: fakeJev("party-invite", 0.9).fetchImpl, env });
  assert.equal(t.category, "none");
});

test("triage: Jev failing never falls back to OpenAI, never throws, and says whether a retry can help", async () => {
  const seen = [];
  const down = async (url) => { seen.push(url); return { ok: false, status: 503, text: async () => "down" }; };
  const r503 = await triageMail(BQ, { fetchImpl: down, env });
  assert.deepEqual([r503.ok, r503.transient], [false, true]);
  assert.deepEqual(seen, ["https://api.typesafe.ai/v1/systemone"], "one call, to Jev, no chat-model call after it");

  const r422 = await triageMail(BQ, { ...fakeJev("none", 1, { status: 422 }), env });
  assert.deepEqual([r422.ok, r422.transient], [false, false], "a malformed request fails the same way next hour");
  const r429 = await triageMail(BQ, { ...fakeJev("none", 1, { status: 429 }), env });
  assert.equal(r429.transient, true);
  const net = await triageMail(BQ, { fetchImpl: async () => { throw new Error("net down"); }, env });
  assert.deepEqual([net.ok, net.transient], [false, true]);

  let called = false;
  const noKey = await triageMail(BQ, { fetchImpl: async () => { called = true; }, env: { OPENAI_API_KEY: "sk-test" } });
  assert.deepEqual([noKey.ok, noKey.transient, called], [false, true, false]);
  assert.match(noKey.error, /TYPESAFE_API_KEY/);
});

test("triageFlags: only a working, medium-or-high call on a real category flags", () => {
  assert.equal(triageFlags({ ok: true, category: "interview", confidence: "high" }), true);
  assert.equal(triageFlags({ ok: true, category: "rejection", confidence: "medium" }), true);
  assert.equal(triageFlags({ ok: true, category: "offer", confidence: "low" }), false);
  assert.equal(triageFlags({ ok: true, category: "none", confidence: "high" }), false);
  assert.equal(triageFlags({ ok: false, category: "interview", confidence: "high" }), false);
  assert.equal(triageFlags(null), false);
});

test("actionForCategory gives the fixed next-step line for triage finds", () => {
  assert.match(actionForCategory("interview"), /interview/i);
  assert.equal(actionForCategory("rejection"), "");
});

// -- self-correction ------------------------------------------------------------

let saved;
beforeEach(() => { saved = MailClassifierRule.updateOne; });
afterEach(() => { MailClassifierRule.updateOne = saved; });

test("retireExclusionRule: disables an active AI rule, never a manual one, and records why", async () => {
  let call;
  MailClassifierRule.updateOne = async (filter, update) => { call = { filter, update }; return { modifiedCount: 1 }; };
  const r = await retireExclusionRule("rule1", { subject: BQ.subject, reason: "real interview" });
  assert.equal(r.retired, true);
  assert.deepEqual(call.filter, { _id: "rule1", status: "active", source: { $ne: "manual" } });
  assert.equal(call.update.$set.status, "disabled");
  assert.match(call.update.$set.disabledReason, /real interview/);
  assert.equal(call.update.$set.wrongExampleSubject, BQ.subject);
});

test("retireExclusionRule: no id, already disabled or a DB error all return quietly", async () => {
  assert.equal((await retireExclusionRule("")).retired, false);
  MailClassifierRule.updateOne = async () => ({ modifiedCount: 0 });
  assert.equal((await retireExclusionRule("rule1")).retired, false);
  MailClassifierRule.updateOne = async () => { throw new Error("mongo down"); };
  assert.equal((await retireExclusionRule("rule1")).retired, false);
});

// -- pipeline wiring (read from source, like the other mail tests) ----------------

test("pipeline: every mail the rules did not flag goes to triage, and a find takes the normal path", () => {
  const worker = read("../../src/services/mailPollWorker.js");
  assert.deepEqual([...RULE_FLAGGED_CATEGORIES].sort(), ["assessment", "interview", "offer", "rejection"]);
  assert.match(worker, /if \(!RULE_FLAGGED_CATEGORIES\.has\(learned\.category\)\) \{\s*const t = jevDown\s*\? \{[^}]*\}\s*: await triageMail\(/);
  assert.match(worker, /fromTriage = triageFlags\(t\)/);
  // The verifier still runs on a triage find; nothing skips it.
  assert.match(worker, /const verdict = await verifyMilestoneMail\(/);
  // A triage find is never sender-suppressed and never teaches an exclusion.
  // ... and neither is a mail whose subject names a hiring step.
  assert.match(worker, /provisional\.clientNotifyEligible && !fromTriage && !hasMilestoneSubject\(msg\.meta\.subject\)\s*\? await shouldSuppressSender/);
  // Only clear marketing skips the second look; a rules-flagged mail never asks the filter.
  assert.match(worker, /const skipTriage = RULE_FLAGGED_CATEGORIES\.has\(learned\.category\)\s*\? ""\s*: triageSkipReason\(/);
  assert.equal((worker.match(/verdict\.ok && !verdict\.genuine && !fromTriage/g) || []).length, 2);
  // A wrong learned rule is switched off only after the verifier confirms.
  assert.match(worker, /fromTriage && learned\.excludedByRule && verifyFields\.verifyGenuine === true/);
  assert.match(worker, /\.\.\.verifyFields,\s*\.\.\.triageFields,/);
});

// -- learner guard: no sender-wide exclusion on hiring systems ----------------------

test("protected senders: generic no-reply and hiring-system 'from' rules are refused", async () => {
  const { acceptProposal, coversProtectedSender, validatePatternSource } = await import("../../src/services/mailRegexLearner.js");
  const promo = { subject: "50% off our interview prep course", from: "deals@noreply.example-promo.com", bodyText: "Book a time" };
  for (const pattern of ["noreply@.*", "notifications@calendly\\.com", "myworkday\\.com", "icims\\.com", "no-reply@ashbyhq\\.com", "jobs\\+\\w+@adp\\.com"]) {
    assert.equal(coversProtectedSender(validatePatternSource(pattern).re), true, pattern);
  }
  const r = acceptProposal({ pattern: "noreply@.*", targetField: "from", offendingMail: { ...promo, from: "noreply@example-promo.com" } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /hiring-system or generic no-reply/);
  // A marketing sender that never sends hiring mail is still learnable.
  assert.equal(acceptProposal({ pattern: "deals@noreply\\.example-promo\\.com", targetField: "from", offendingMail: promo }).ok, true);
  assert.equal(coversProtectedSender(validatePatternSource("careerflow\\.ai").re), false);
});

test("protected senders: stored bad rules are skipped when loaded, without a DB write", () => {
  const learner = read("../../src/services/mailRegexLearner.js");
  assert.match(learner, /if \(d\.targetField === "from" && coversProtectedSender\(v\.re\)\) continue;/);
});
