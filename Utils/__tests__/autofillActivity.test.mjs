// The Auto fill activity log: what goes in, how long it stays, how it is paged.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

const { ObjectId } = mongoose.Types;
let rows, cleanFails;
const matches = (r, f) =>
  (!f.clientEmail || r.clientEmail === f.clientEmail) && (!f.type || r.type === f.type) &&
  (!f._id || String(r._id) < String(f._id.$lt)) && (!f.$or || !!r.missed?.length || !!r.error);
mock.module("../../Schema_Models/AutofillActivity.js", {
  namedExports: {
    AutofillActivity: {
      create: async (doc) => { rows.push({ _id: new ObjectId(), ...structuredClone(doc) }); },
      deleteMany: async (f) => {
        if (cleanFails) throw new Error("down");
        rows = rows.filter((r) => !matches(r, f));
      },
      find: (f) => {
        let out = rows.filter((r) => matches(r, f));
        const chain = {
          sort: () => { out.sort((a, b) => (String(a._id) < String(b._id) ? 1 : -1)); return chain; },
          limit: (n) => { out = out.slice(0, n); return chain; },
          lean: async () => out,
        };
        return chain;
      },
    },
  },
});

const L = await import("../autofillActivity.js");
const { logSpeedyApplyActivity } = await import("../../Controllers/Extensions/speedyApplyActivity.js");
const { listAutofillActivity } = await import("../../Controllers/operations/AutofillAnswers.js");

const CLIENT = "client@example.com", OTHER = "other@example.com";
const daysAgo = (d) => ObjectId.createFromTime(Math.floor(Date.now() / 1000 - d * 24 * 3600));
const old = (clientEmail, d) => ({ _id: daysAgo(d), clientEmail, type: "fill", filled: d, missed: [] });
const call = async (handler, req) => {
  const out = { status: 0, body: null };
  const res = { set: () => res, status: (c) => { out.status = c; return res; }, json: (b) => { out.body = b; return res; } };
  await handler({ query: {}, body: {}, ...req }, res);
  return out;
};
const list = (query = {}, via = "operations") => call(listAutofillActivity, { query, user: { email: CLIENT, via }, authEmail: CLIENT });
const ans = (q, answer, extra = {}) => ({ questionNormalized: q, questionText: q, kind: "text", answer, board: "greenhouse", savedAt: "2026-12-01T10:00:00.000Z", source: "typed", ...extra });

test.beforeEach(() => { rows = []; cleanFails = false; });

test("a new log removes this client's logs older than 20 days, and nobody else's", async () => {
  rows = [old(CLIENT, 40), old(CLIENT, 21), old(CLIENT, 19), old(OTHER, 40)];
  await L.recordActivity(CLIENT, { type: "fill", filled: 1 });
  assert.deepEqual(rows.map((r) => [r.clientEmail, r.filled]), [[CLIENT, 19], [OTHER, 40], [CLIENT, 1]]);
});

test("old logs stay while no new one arrives, reading them included", async () => {
  rows = [old(CLIENT, 90), old(CLIENT, 60)];
  assert.deepEqual((await list()).body.items.map((i) => i.filled), [60, 90]);
  assert.equal(rows.length, 2);
});

test("a failed clean-up does not lose the new log", async () => {
  cleanFails = true;
  rows = [old(CLIENT, 40)];
  await L.recordActivity(CLIENT, { type: "fill", filled: 1 });
  assert.equal(rows.length, 2);
});

test("a run is logged for the signed-in client and operator, whatever the body says", async () => {
  const req = { speedyApplyEmail: CLIENT, speedyApplyOperator: { email: "asha@flashfirehq" } };
  const body = { url: "https://u:p@jobs.example.com/a?id=1#x", clientEmail: OTHER, by: "liar@x.com", type: "edited", board: "Greenhouse", filled: "7",
    missed: [{ label: " Notice  period ", required: true, value: "secret" }, { label: "Notice period" }, { label: "" }, null, { label: "CV", file: true }] };
  assert.equal((await call(logSpeedyApplyActivity, { ...req, body })).status, 201);
  const [r] = rows;
  assert.deepEqual([r.clientEmail, r.by, r.type, r.url, r.board, r.filled], [CLIENT, "asha@flashfirehq", "fill", "https://jobs.example.com/a?id=1", "greenhouse", 7]);
  assert.deepEqual(r.missed, [{ label: "Notice period", required: true, inProfile: false, file: false }, { label: "CV", required: false, inProfile: false, file: true }]);
});

test("a run without a web link, or without a session, is refused", async () => {
  for (const url of [undefined, "javascript:alert(1)", "file:///etc/passwd", "x"]) {
    assert.equal((await call(logSpeedyApplyActivity, { speedyApplyEmail: CLIENT, body: { url } })).status, 400);
  }
  assert.equal((await call(logSpeedyApplyActivity, { body: { url: "https://a.example" } })).status, 401);
  assert.equal(rows.length, 0);
});

test("what counts as learned", () => {
  const before = [ans("tea", "Yes"), ans("coffee", "No"), ans("pay", "10", { source: "filled" }), ans("gone", "x"), ans("moved", "m")];
  const after = [ans("tea", "Yes", { uses: 2 }), ans("coffee", "Yes", { source: "corrected" }), ans("pay", "20", { source: "corrected" }), ans("new", "1"),
    ans("auto", "2", { source: "filled" }), ans("moved", "m", { board: "*" })];
  const out = L.answerChanges(before, after).map((c) => [c.question, c.was, c.answer, c.removed]);
  assert.deepEqual(out, [["coffee", "No", "Yes", false], ["pay", "", "20", false], ["new", "", "1", false], ["moved", "", "m", false], ["gone", "x", "", true]]);
});

test("learning nothing new logs nothing; a big first sync is cut but counted", async () => {
  await L.recordAnswerChanges(CLIENT, [ans("tea", "Yes")], [ans("tea", "Yes", { uses: 9 })], { learned: true });
  assert.equal(rows.length, 0);
  await L.recordAnswerChanges(CLIENT, [], Array.from({ length: 70 }, (_, i) => ans(`q ${i} x`, "a")), { learned: true, by: "asha@flashfirehq" });
  assert.deepEqual([rows.length, rows[0].type, rows[0].changes.length, rows[0].total, rows[0].by], [1, "learned", 50, 70, "asha@flashfirehq"]);
});

test("paging gives every log once, newest first", async () => {
  rows = Array.from({ length: 45 }, (_, i) => old(CLIENT, i + 1));
  rows.push(old(OTHER, 1));
  const seen = [];
  let before = "";
  for (let page = 0; page < 5; page++) {
    const { body } = await list({ limit: "20", before });
    seen.push(...body.items.map((i) => i.filled));
    before = body.nextBefore;
    if (!before) break;
  }
  assert.deepEqual(seen, Array.from({ length: 45 }, (_, i) => i + 1));
});

test("the filters, bad input, and who may read it", async () => {
  rows = [
    { _id: daysAgo(4), clientEmail: CLIENT, type: "fill", missed: [] },
    { _id: daysAgo(3), clientEmail: CLIENT, type: "fill", missed: [{ label: "Pay" }] },
    { _id: daysAgo(2), clientEmail: CLIENT, type: "learned", changes: [] },
    { _id: daysAgo(1), clientEmail: CLIENT, type: "edited", changes: [] },
  ];
  assert.equal((await list()).body.items.length, 4);
  assert.deepEqual((await list({ type: "missed" })).body.items.map((i) => i.missed.length), [1]);
  assert.deepEqual((await list({ type: "learned" })).body.items.map((i) => i.type), ["learned"]);
  assert.equal((await list({ type: "constructor" })).status, 400);
  assert.equal((await list({ before: "zzz" })).status, 400);
  assert.equal((await list({}, "client")).status, 403);
});
