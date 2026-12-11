// Operator routes for per-client AI resume settings: overview, read, save.
// Real express app with the real ops-key middleware; models are fakes.
// Also checks the six routes are wired in Routes.js behind the right key.

import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import mongoose from "mongoose";
import { readFileSync } from "node:fs";

mongoose.set("bufferCommands", false);
process.env.OPS_SECRET_KEY = "test-ops-key";

const { default: requireOpsKey } = await import("../../Middlewares/RequireOpsKey.js");
const { createAiResumeOpsHandlers, queueCountsPipeline } = await import("../../Controllers/AiResumeOps.js");

const NOW = new Date("2026-12-11T06:00:00.000Z"); // 11:30 IST
const IST_TODAY = new Date("2026-12-10T18:30:00.000Z");

let clients, configs, aggregates, recentJobs, calls, cacheResets;

const FakeJob = {
  async aggregate(pipeline) {
    calls.aggregate.push(pipeline);
    return aggregates;
  },
  find(query) {
    calls.jobFind.push(query);
    const chain = {
      select: () => chain,
      sort: (s) => ((calls.jobSort = s), chain),
      limit: (n) => ((calls.jobLimit = n), chain),
      lean: async () => recentJobs,
    };
    return chain;
  },
};

const FakeConfig = {
  find() {
    return { select: () => ({ lean: async () => configs }) };
  },
  findOne(query) {
    return { lean: async () => configs.find((c) => c.email === query.email) || null };
  },
  findOneAndUpdate(filter, update, opts) {
    calls.upsert.push({ filter, update, opts });
    let doc = configs.find((c) => c.email === filter.email);
    if (!doc) {
      doc = { email: filter.email, prompt: "", engine: "gemini", updatedBy: "" };
      configs.push(doc);
    }
    Object.assign(doc, update.$set, { updatedAt: NOW });
    return { lean: async () => ({ ...doc }) };
  },
};

const h = createAiResumeOpsHandlers({
  Job: FakeJob,
  Config: FakeConfig,
  getAllClients: async () => clients,
  resetAgentModeEmailsCache: () => {
    cacheResets += 1;
  },
  now: () => NOW,
});

const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/ops/ai-resume/overview", requireOpsKey, h.overview);
app.get("/ops/ai-resume/config/:email", requireOpsKey, h.getConfig);
app.put("/ops/ai-resume/config/:email", requireOpsKey, h.putConfig);
const server = app.listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

const call = (method, path, body, key = "test-ops-key") =>
  fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(key ? { "x-ops-key": key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

test.beforeEach(() => {
  clients = [
    { email: "zed@example.com", name: "Zed", live: true },
    { email: "amy@example.com", name: "amy", live: false },
    { email: "bob@example.com", name: "Bob", live: true },
  ];
  configs = [
    { email: "bob@example.com", engine: "claude", prompt: "Keep it short.", updatedBy: "Asha", updatedAt: NOW },
    { email: "amy@example.com", engine: "codex", prompt: "  ", updatedBy: "", updatedAt: NOW },
  ];
  aggregates = [
    { _id: "bob@example.com", pending: 3, processing: 1, failed: 0, completedToday: 2 },
    { _id: "zed@example.com", pending: 1, processing: 0, failed: 2, completedToday: 0 },
  ];
  recentJobs = [];
  calls = { aggregate: [], jobFind: [], upsert: [] };
  cacheResets = 0;
});

test("all three routes need the ops key", async () => {
  assert.equal((await call("GET", "/ops/ai-resume/overview", undefined, null)).status, 401);
  assert.equal((await call("GET", "/ops/ai-resume/config/bob@example.com", undefined, "bad")).status, 401);
  assert.equal((await call("PUT", "/ops/ai-resume/config/bob@example.com", { engine: "codex" }, null)).status, 401);
  assert.equal(calls.upsert.length, 0);
});

test("overview: rows per client, live first then by name, with totals", async () => {
  const r = await call("GET", "/ops/ai-resume/overview");
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.deepEqual(r.body.rows.map((row) => row.email), ["bob@example.com", "zed@example.com", "amy@example.com"]);
  const [bob, zed, amy] = r.body.rows;
  assert.deepEqual(
    { engine: bob.engine, hasPrompt: bob.hasPrompt, promptChars: bob.promptChars, updatedBy: bob.updatedBy, queue: bob.queue },
    { engine: "claude", hasPrompt: true, promptChars: 14, updatedBy: "Asha", queue: { pending: 3, processing: 1, completedToday: 2, failed: 0 } }
  );
  assert.equal(zed.engine, "gemini", "no config means gemini");
  assert.equal(zed.updatedAt, null);
  assert.equal(amy.hasPrompt, false, "a whitespace prompt is no prompt");
  assert.deepEqual(amy.queue, { pending: 0, processing: 0, completedToday: 0, failed: 0 });
  assert.deepEqual(r.body.totals, { clients: 3, gemini: 1, claude: 1, codex: 1, pending: 4 });
});

test("overview: one aggregation, grouped by lowercased userID, today from 00:00 IST", async () => {
  await call("GET", "/ops/ai-resume/overview");
  assert.equal(calls.aggregate.length, 1);
  const [match, group] = calls.aggregate[0];
  const completedBranch = match.$match.$or.find((b) => b["autoOptimization.status"] === "completed");
  assert.equal(completedBranch["autoOptimization.completedAt"].$gte.toISOString(), IST_TODAY.toISOString());
  assert.deepEqual(match.$match.$or[0]["autoOptimization.status"], { $in: ["pending", "processing", "failed"] });
  assert.deepEqual(group.$group._id, { $toLower: { $ifNull: ["$userID", ""] } });
  assert.deepEqual(Object.keys(group.$group).sort(), ["_id", "completedToday", "failed", "pending", "processing"]);
  assert.deepEqual(queueCountsPipeline(IST_TODAY), calls.aggregate[0]);
});

test("overview: a DB failure is a 500 in the error shape", async () => {
  const broken = createAiResumeOpsHandlers({
    Job: FakeJob,
    Config: FakeConfig,
    getAllClients: async () => {
      throw new Error("db down");
    },
  });
  let status;
  let payload;
  await broken.overview({}, { status(s) { status = s; return this; }, json(p) { payload = p; return this; } });
  assert.deepEqual([status, payload], [500, { success: false, error: "overview_failed" }]);
});

test("config: a client without one gets the gemini default and their recent jobs", async () => {
  recentJobs = [
    {
      _id: "6a71a9c3e8f2e7f3b08c3201",
      jobTitle: "SDE",
      companyName: "Acme",
      autoOptimization: { status: "completed", engine: "gemini", completedAt: NOW, error: null },
    },
  ];
  const r = await call("GET", "/ops/ai-resume/config/Zed@Example.com");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.config, { email: "zed@example.com", prompt: "", engine: "gemini", updatedAt: null, updatedBy: "" });
  assert.deepEqual(r.body.recentJobs, [
    { _id: "6a71a9c3e8f2e7f3b08c3201", jobTitle: "SDE", companyName: "Acme", status: "completed", engine: "gemini", completedAt: NOW.toISOString(), error: null },
  ]);
  assert.deepEqual(calls.jobSort, { _id: -1 });
  assert.equal(calls.jobLimit, 20);
  assert.ok(calls.jobFind[0].userID.test("ZED@example.com"));
});

test("config: a bad email is a 400", async () => {
  assert.equal((await call("GET", "/ops/ai-resume/config/not-an-email")).status, 400);
  assert.equal((await call("PUT", "/ops/ai-resume/config/not-an-email", { engine: "claude" })).status, 400);
});

test("save: a bad engine is a 400, a prompt over 6000 chars a 422, neither writes", async () => {
  let r = await call("PUT", "/ops/ai-resume/config/zed@example.com", { engine: "gpt" });
  assert.deepEqual([r.status, r.body.error], [400, "invalid_engine"]);
  r = await call("PUT", "/ops/ai-resume/config/zed@example.com", { prompt: 42 });
  assert.deepEqual([r.status, r.body.error], [400, "invalid_prompt"]);
  r = await call("PUT", "/ops/ai-resume/config/zed@example.com", { prompt: "x".repeat(6001) });
  assert.deepEqual([r.status, r.body.success, r.body.error], [422, false, "prompt_too_long"]);
  assert.equal(calls.upsert.length, 0);
  assert.equal(cacheResets, 0);
});

test("save: upserts, resets the agent cache, returns the config", async () => {
  const r = await call("PUT", "/ops/ai-resume/config/Zed@Example.com", {
    engine: "Codex",
    prompt: "  Emphasize payments work.  ",
    updatedBy: " Ravi ",
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.config, {
    email: "zed@example.com",
    prompt: "Emphasize payments work.",
    engine: "codex",
    updatedAt: NOW.toISOString(),
    updatedBy: "Ravi",
  });
  const { filter, update, opts } = calls.upsert[0];
  assert.deepEqual(filter, { email: "zed@example.com" });
  assert.equal(opts.upsert, true);
  assert.equal(opts.runValidators, true);
  assert.deepEqual(update.$setOnInsert, { email: "zed@example.com" });
  assert.equal(cacheResets, 1);

  // A prompt-only save leaves the engine alone.
  const again = await call("PUT", "/ops/ai-resume/config/zed@example.com", { prompt: "" });
  assert.deepEqual([again.body.config.engine, again.body.config.prompt], ["codex", ""]);
  assert.equal(calls.upsert[1].update.$set.engine, undefined);
});

// -- Routes.js wiring -------------------------------------------------------------

const ROUTES_SRC = readFileSync(new URL("../../Routes.js", import.meta.url), "utf8");

test("the agent routes take the agent key and the ops routes the ops key", () => {
  assert.match(ROUTES_SRC, /app\.post\("\/ai-resume\/agent\/claim", requireAgentKey, claimAiResumeJob\)/);
  assert.match(ROUTES_SRC, /app\.post\("\/ai-resume\/agent\/jobs\/:id\/result", requireAgentKey, submitAiResumeResult\)/);
  assert.match(ROUTES_SRC, /app\.post\("\/ai-resume\/agent\/jobs\/:id\/fail", requireAgentKey, failAiResumeJob\)/);
  assert.match(ROUTES_SRC, /app\.get\("\/ops\/ai-resume\/overview", requireOpsKey, getAiResumeOverview\)/);
  assert.match(ROUTES_SRC, /app\.get\("\/ops\/ai-resume\/config\/:email", requireOpsKey, getAiResumeConfigForOps\)/);
  assert.match(ROUTES_SRC, /app\.put\("\/ops\/ai-resume\/config\/:email", requireOpsKey, putAiResumeConfigForOps\)/);
});

test("no other route claims the ai-resume paths", () => {
  const lines = ROUTES_SRC.split("\n").filter((l) => /app\.(get|post|put|patch|delete|use)\(["'`]\/(ai-resume|ops\/ai-resume)/.test(l));
  assert.equal(lines.length, 6);
});
