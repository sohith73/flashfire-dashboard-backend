// The answers Auto Apply learns, and the Operations > Auto fill tab that edits them.
// The database is a small in-memory stand-in with the same revision check.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

let docs = {};
let beforeWrite = null; // runs once between a read and its write: another session saving
mock.module("../../Schema_Models/SpeedyApplyProfile.js", {
  namedExports: {
    SpeedyApplyProfile: {
      findOne: ({ clientEmail }) => {
        const chain = { select: () => chain, lean: async () => (docs[clientEmail] ? structuredClone(docs[clientEmail]) : null) };
        return chain;
      },
      create: async (doc) => {
        if (docs[doc.clientEmail]) throw Object.assign(new Error("dup"), { code: 11000 });
        docs[doc.clientEmail] = structuredClone(doc);
      },
      updateOne: async ({ clientEmail, savedAnswersRev }, { $set }) => {
        if (beforeWrite) { const f = beforeWrite; beforeWrite = null; f(); }
        const d = docs[clientEmail];
        if (!d || (d.savedAnswersRev ?? null) !== savedAnswersRev) return { matchedCount: 0 };
        Object.assign(d, structuredClone($set));
        return { matchedCount: 1 };
      },
    },
  },
});

const A = await import("../speedyApplyAnswers.js");
const { listAutofillAnswers, saveAutofillAnswer, deleteAutofillAnswer } = await import("../../Controllers/operations/AutofillAnswers.js");

const CLIENT = "client@example.com";
const at = (d) => `2026-12-${String(d).padStart(2, "0")}T10:00:00.000Z`;
const ans = (q, answer, day, extra = {}) => ({ questionNormalized: q, questionText: q, kind: "text", answer, board: "greenhouse", portal: "greenhouse", host: "h", savedAt: at(day), source: "typed", ...extra });
const reset = (doc = {}) => { docs = { [CLIENT]: { clientEmail: CLIENT, ...doc } }; };
const call = async (handler, { body = {}, id, via = "operations" } = {}) => {
  const out = { status: 0, body: null };
  const res = { set: () => res, status: (c) => { out.status = c; return res; }, json: (b) => { out.body = b; return res; } };
  await handler({ user: { email: CLIENT, via, operator: "Asha@flashfirehq" }, authEmail: CLIENT, body, params: { id } }, res);
  return out;
};
const find = (r, q) => r.body.answers.find((a) => a.question === q);
const detail = (r, f) => r.body.details.find((d) => d.field === f);

test("the same question on two job boards is two answers", () => {
  const m = A.mergeSavedAnswers([ans("do you like tea", "Yes", 1)], [ans("do you like tea", "No", 2, { board: "lever" })]);
  assert.deepEqual(m.map((e) => [e.board, e.answer]), [["greenhouse", "Yes"], ["lever", "No"]]);
});

test("what a person answered is never replaced by what autofill filled, in either order", () => {
  const typed = ans("do you like tea", "Yes", 1);
  const filled = ans("do you like tea", "No", 5, { source: "filled" });
  assert.equal(A.mergeSavedAnswers([typed], [filled])[0].answer, "Yes");
  assert.equal(A.mergeSavedAnswers([filled], [typed])[0].answer, "Yes");
});

test("answers from an extension older than 1.21 keep their board, and its delete works", () => {
  const { board, source, ...old } = ans("do you like tea", "Yes", 1);
  assert.equal(A.boardOf(A.mergeSavedAnswers([], [old])[0]), "greenhouse");
  assert.equal(A.boardOf({ portal: "generic", host: "careers.acme.com" }), "careers.acme.com");
  const t = { questionNormalized: old.questionNormalized, questionText: "", kind: "text", answer: "", deleted: true, savedAt: at(2) };
  assert.equal(A.mergeSavedAnswers([old], [t]).filter((e) => !e.deleted).length, 0);
});

test("a copy that lost its source on the way does not turn autofill's answer into a person's", () => {
  const filled = ans("do you like tea", "No", 5, { source: "filled" });
  const { source, ...bare } = filled;
  assert.equal(A.mergeSavedAnswers([filled], [bare])[0].source, "filled");
  assert.equal(A.mergeSavedAnswers([bare], [filled])[0].source, "filled");
});

test("sensitive questions and malformed entries are dropped", () => {
  const m = A.cleanSavedAnswers([ans("what is your social security number", "1", 1), ans("ok question", "x", 1, { board: "Bad Board!" }), ans("bad date", "x", 1, { savedAt: "nope" }), ans("no date", "x", 1, { savedAt: undefined }), null]);
  assert.equal(m.length, 1);
  assert.equal(m[0].board, undefined);
  assert.equal("lastUsedAt" in m[0], false);
});

test("over the cap, autofill's own answers go first and people's answers stay", () => {
  const mine = Array.from({ length: 400 }, (_, i) => ans(`typed ${i} q`, "a", 1));
  const auto = Array.from({ length: 300 }, (_, i) => ans(`filled ${i} q`, "a", 2, { source: "filled" }));
  const m = A.mergeSavedAnswers(mine, auto);
  assert.equal(m.length, A.SAVED_ANSWERS_MAX);
  assert.equal(m.filter((e) => e.source === "typed").length, 400);
});

test("the server names who answered; the extension cannot", () => {
  const stored = [ans("do you like tea", "Yes", 1, { by: "asha@flashfirehq" })];
  const merged = A.mergeSavedAnswers(stored, [ans("do you like tea", "Yes", 1, { by: "liar@x.com" }), ans("another question", "No", 2, { by: "liar@x.com" })]);
  const out = A.stampOperator(merged, stored, "ravi@flashfirehq");
  assert.deepEqual(out.map((e) => e.by), ["asha@flashfirehq", "ravi@flashfirehq"]);
});

test("a save that lands between our read and our write is kept", async () => {
  reset({ savedAnswers: [], savedAnswersRev: 3 });
  beforeWrite = () => { docs[CLIENT].savedAnswers = [ans("from another device", "Yes", 1)]; docs[CLIENT].savedAnswersRev = 4; };
  const r = await call(saveAutofillAnswer, { body: { question: "Do you like tea?", answer: "Yes" } });
  assert.equal(r.status, 200);
  assert.deepEqual(docs[CLIENT].savedAnswers.map((e) => e.questionNormalized).sort(), ["do you like tea", "from another device"]);
});

test("only an operator session gets in", async () => {
  reset();
  for (const h of [listAutofillAnswers, saveAutofillAnswer, deleteAutofillAnswer]) assert.equal((await call(h, { via: "client" })).status, 403);
});

test("a notice period typed on one form shows as the client's detail", async () => {
  reset({ profile: { noticePeriod: "2 weeks" }, savedAnswers: [ans("what is your notice period in days", "90", 3, { field: "noticePeriod", fieldValue: "90 days", profileWas: "2 weeks", by: "asha@flashfirehq" })] });
  let r = await call(listAutofillAnswers);
  assert.deepEqual([detail(r, "noticePeriod").value, detail(r, "noticePeriod").source, detail(r, "noticePeriod").by], ["90 days", "typed", "asha@flashfirehq"]);
  // The client's profile changes afterwards: the profile is the newer word.
  docs[CLIENT].profile.noticePeriod = "1 month";
  r = await call(listAutofillAnswers);
  assert.deepEqual([detail(r, "noticePeriod").value, detail(r, "noticePeriod").source], ["1 month", "profile"]);
});

test("setting a detail replaces the older answer to it, and removing it goes back to the profile", async () => {
  reset({ profile: { noticePeriod: "2 weeks" }, savedAnswers: [ans("what is your notice period", "30 days", 3, { field: "noticePeriod", fieldValue: "30 days", profileWas: "2 weeks" })] });
  let r = await call(saveAutofillAnswer, { body: { field: "noticePeriod", answer: "90 days", operatorEmail: "liar@x.com" } });
  assert.deepEqual([detail(r, "noticePeriod").value, detail(r, "noticePeriod").source, detail(r, "noticePeriod").by], ["90 days", "dashboard", "asha@flashfirehq"]);
  assert.equal(find(r, "what is your notice period").replacedBy, "Notice period");
  assert.equal(r.body.answers.length, 1, "the detail itself is not listed twice");
  r = await call(deleteAutofillAnswer, { id: "field-noticePeriod" });
  assert.deepEqual([detail(r, "noticePeriod").value, detail(r, "noticePeriod").source], ["2 weeks", "profile"]);
});

test("correcting what autofill filled makes it a person's answer", async () => {
  reset({ savedAnswers: [ans("notice period in days", "14", 3, { source: "filled", uses: 4 }), ans("do you drive", "No", 3, { source: "filled" })] });
  let r = await call(listAutofillAnswers);
  r = await call(saveAutofillAnswer, { body: { id: find(r, "notice period in days").id, answer: "90" } });
  assert.deepEqual([find(r, "notice period in days").answer, find(r, "notice period in days").source], ["90", "dashboard"]);
  assert.equal(detail(r, "noticePeriod").value, "90 days");
});

test("an answer can be moved to every board, and an edit beats a device with a fast clock", async () => {
  const soon = new Date(Date.now() + 3600 * 1000).toISOString();
  reset({ savedAnswers: [ans("do you like tea", "No", 1, { savedAt: soon })] });
  const id = find(await call(listAutofillAnswers), "do you like tea").id;
  const r = await call(saveAutofillAnswer, { body: { id, answer: "Yes", board: "*" } });
  assert.deepEqual(r.body.answers.map((a) => [a.board, a.answer]), [["*", "Yes"]]);
});

test("a deleted answer stays deleted when an old copy comes back", async () => {
  const e = ans("do you like tea", "Yes", 1);
  reset({ savedAnswers: [e] });
  const id = find(await call(listAutofillAnswers), "do you like tea").id;
  assert.equal((await call(deleteAutofillAnswer, { id })).body.answers.length, 0);
  assert.equal(A.mergeSavedAnswers(docs[CLIENT].savedAnswers, [e]).filter((x) => !x.deleted).length, 0);
  assert.equal((await call(deleteAutofillAnswer, { id })).status, 404);
});

test("bad input is refused with a reason", async () => {
  reset();
  const code = async (body) => { const r = await call(saveAutofillAnswer, { body }); return `${r.status} ${r.body.error}`; };
  assert.equal(await code({ question: "Do you like tea?", answer: " " }), "400 answer_required");
  assert.equal(await code({ answer: "Yes" }), "400 question_required");
  assert.equal(await code({ question: "What is your password?", answer: "x" }), "400 sensitive_question");
  assert.equal(await code({ field: "willingToRelocate", answer: "maybe" }), "400 invalid_answer");
  assert.equal(await code({ field: "__proto__", answer: "x" }), "400 unknown_detail");
  assert.equal(await code({ id: "0000000000000000", answer: "x" }), "404 answer_not_found");
  assert.equal(await code({ question: "Do you like tea?", answer: "Yes", board: "a b" }), "400 invalid_board");
  assert.equal(await code({ question: "Do you like tea?", answer: "x".repeat(301) }), "400 answer_too_long");
});

test("a client with no extension data yet can be given answers", async () => {
  docs = {};
  const r = await call(saveAutofillAnswer, { body: { question: "Do you like tea?", answer: "Yes" } });
  assert.equal(r.status, 200);
  assert.equal(docs[CLIENT].savedAnswers.length, 1);
});
