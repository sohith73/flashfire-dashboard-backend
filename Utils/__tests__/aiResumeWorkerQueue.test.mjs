// The Gemini worker and the agent path share one queue. These check the
// worker leaves agent-mode clients and agent-held jobs alone, and the shared
// save module (src/services/optimizedResumeSave.js) both paths go through.

import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { readFileSync } from "node:fs";

mongoose.set("bufferCommands", false);

const { AiResumeConfig, agentModeEmails, resetAgentModeEmailsCache, getAiResumeConfig, AGENT_ENGINES } =
  await import("../../Schema_Models/AiResumeConfig.js");
const save = await import("../../src/services/optimizedResumeSave.js");

const WORKER_SRC = readFileSync(new URL("../../src/services/autoOptimizationWorker.js", import.meta.url), "utf8");

function fnBody(src, name) {
  const start = src.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  const next = src.indexOf("\nasync function ", start + 1);
  return src.slice(start, next < 0 ? undefined : next);
}

// -- worker (source scan: the worker module starts timers and reads env) ----------

test("worker claim excludes agent-mode clients, case-insensitively", () => {
  const body = fnBody(WORKER_SRC, "claimNextJob");
  assert.match(body, /await agentModeEmails\(\)/);
  assert.match(body, /userID: \{ \$nin: \[\.\.\.agentEmails\]\.map\(\(e\) => new RegExp\(`\^\$\{escapeRegex\(e\)\}\$`, 'i'\)\) \}/);
  assert.match(body, /\.\.\.userFilter,/);
  assert.match(body, /'autoOptimization\.engine': 'gemini'/);
});

test("worker stale reset skips agent jobs and sweeps expired leases instead", () => {
  const body = fnBody(WORKER_SRC, "recoverStaleJobs");
  assert.match(body, /'autoOptimization\.engine': \{ \$nin: AGENT_JOB_ENGINES \}/);
  assert.match(body, /sweepAgentLeases\(\{ force: true \}\)/);
  assert.match(fnBody(WORKER_SRC, "pollLoop"), /await sweepAgentLeases\(\);/);
  assert.deepEqual([...save.AGENT_JOB_ENGINES], [...AGENT_ENGINES]);
});

test("worker sends the client prompt and saves through the shared module", () => {
  const body = fnBody(WORKER_SRC, "processJob");
  assert.match(body, /getAiResumeConfig\(job\.userID\)/);
  assert.match(body, /composeOptimizationJobDescription\(job\.jobDescription, clientPrompt\)/);
  assert.match(body, /restoreProtectedSections\(resumePayload, optimizedData/);
  assert.match(body, /saveOptimizedResume\(\{[\s\S]*engine: 'gemini'/);
  assert.match(body, /enqueueCoverLetterIfEligible\(job/);
  assert.ok(!/uploadJSONToR2/.test(WORKER_SRC), "R2 upload lives in the shared module only");
});

// -- AiResumeConfig helpers ------------------------------------------------------

test("agentModeEmails: claude and codex clients, lowercased, cached until reset", async () => {
  const orig = AiResumeConfig.find;
  let queries = 0;
  AiResumeConfig.find = (q) => {
    queries += 1;
    assert.deepEqual(q, { engine: { $in: ["claude", "codex"] } });
    return { select: () => ({ lean: async () => [{ email: "A@x.com" }, { email: "b@x.com " }, { email: "" }] }) };
  };
  try {
    resetAgentModeEmailsCache();
    const first = await agentModeEmails({ now: 1000 });
    assert.deepEqual([...first].sort(), ["a@x.com", "b@x.com"]);
    await agentModeEmails({ now: 1000 + 59_000 });
    assert.equal(queries, 1, "cached for 60 seconds");
    await agentModeEmails({ now: 1000 + 61_000 });
    assert.equal(queries, 2, "refreshed after 60 seconds");
    resetAgentModeEmailsCache();
    await agentModeEmails({ now: 1000 + 61_500 });
    assert.equal(queries, 3, "reset forces a fresh read");
  } finally {
    AiResumeConfig.find = orig;
    resetAgentModeEmailsCache();
  }
});

test("agentModeEmails: a DB error throws so the worker skips the tick", async () => {
  const orig = AiResumeConfig.find;
  AiResumeConfig.find = () => ({ select: () => ({ lean: async () => { throw new Error("db down"); } }) });
  try {
    resetAgentModeEmailsCache();
    await assert.rejects(agentModeEmails(), /db down/);
  } finally {
    AiResumeConfig.find = orig;
    resetAgentModeEmailsCache();
  }
});

test("getAiResumeConfig looks up the lowercased email", async () => {
  const orig = AiResumeConfig.findOne;
  AiResumeConfig.findOne = (q) => ({ lean: async () => ({ ...q, prompt: "p" }) });
  try {
    assert.deepEqual(await getAiResumeConfig(" Zed@Example.com "), { email: "zed@example.com", prompt: "p" });
    assert.equal(await getAiResumeConfig(""), null);
  } finally {
    AiResumeConfig.findOne = orig;
  }
});

// -- shared save module ------------------------------------------------------------

const BASE = {
  resumeId: "r-1",
  firstName: "A",
  lastName: "R",
  personalInfo: { name: "A R" },
  summary: "Engineer.",
  workExperience: [
    { id: "w1", position: "SDE", responsibilities: ["a"] },
    { id: "w2", position: "SDE", responsibilities: ["b"] },
  ],
  skills: [{ id: "s1", category: "Lang", skills: "Go" }],
  projects: [{ id: "p1" }],
  leadership: [{ id: "l1" }],
  certifications: ["AWS"],
  therapeuticAreas: "Oncology",
  checkboxStates: { showSummary: false, showProjects: true, showLeadership: false, showSkills: false },
  sectionTitles: { skills: "TOOLS" },
};

test("prepareBaseResumeForAI strips the envelope and sections the AI must not see", () => {
  const p = save.prepareBaseResumeForAI(structuredClone(BASE));
  assert.equal(p.resumeId, "r-1");
  assert.equal(p.hasCheckboxStates, true);
  assert.equal(p.resumePayload.firstName, undefined);
  assert.deepEqual(p.resumePayload.certifications, ["AWS"]);
  const f = p.filteredResume;
  assert.equal(f.summary, "", "summary switched off");
  assert.deepEqual(f.projects, [{ id: "p1" }]);
  assert.deepEqual(f.leadership, []);
  assert.deepEqual(f.skills, [], "skills switched off are not sent");
  assert.deepEqual(f.publications, []);
  for (const k of ["certifications", "therapeuticAreas", "customSections", "resumeId", "firstName"]) {
    assert.equal(k in f, false, `${k} must not reach the AI`);
  }
  assert.equal(save.prepareBaseResumeForAI({ personalInfo: {} }).hasCheckboxStates, false);
});

test("restoreProtectedSections puts back operator sections, off skills and dropped roles", () => {
  const p = save.prepareBaseResumeForAI(structuredClone(BASE));
  const optimized = { summary: "", workExperience: [{ id: "w2", position: "SDE", responsibilities: ["b+"] }], skills: [{ id: "s1", skills: "Go, Rust" }] };
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (m) => warnings.push(m);
  try {
    save.restoreProtectedSections(p.resumePayload, optimized, { checkboxStates: p.checkboxStates, tag: "[t]", engineLabel: "claude" });
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(optimized.certifications, ["AWS"]);
  assert.equal(optimized.therapeuticAreas, "Oncology");
  assert.equal("customSections" in optimized, false, "absent in base, absent in result");
  assert.deepEqual(optimized.skills, BASE.skills);
  assert.deepEqual(optimized.workExperience.map((w) => w.id), ["w2", "w1"]);
  assert.match(warnings[0], /^\[t\] claude dropped 1 work experience entry/);
});

function fakeJobModel(result = { _id: "x" }) {
  const writes = [];
  return {
    writes,
    async findByIdAndUpdate(id, update) {
      writes.push({ kind: "byId", id, update });
      return null;
    },
    findOneAndUpdate(filter, update) {
      writes.push({ kind: "filtered", filter, update });
      return { select: () => ({ lean: async () => result }) };
    },
    async updateMany(filter, update) {
      writes.push({ kind: "many", filter, update });
      return { modifiedCount: 2 };
    },
  };
}

const JOB = { _id: "6a71a9c3e8f2e7f3b08c3201", jobID: "job-1", userID: "c@x.com", optimizedResume: { version: 2 } };

test("saveOptimizedResume (gemini): R2 upload, then the worker's $set plus the engine fields", async () => {
  const Job = fakeJobModel();
  const uploads = [];
  const p = save.prepareBaseResumeForAI(structuredClone(BASE));
  const optimized = save.restoreProtectedSections(p.resumePayload, { summary: "", workExperience: structuredClone(BASE.workExperience) }, { checkboxStates: p.checkboxStates });
  const out = await save.saveOptimizedResume(
    { job: JOB, baseResume: p, optimizedData: optimized, engine: "gemini" },
    { Job, uploadJSON: async (data, opts) => (uploads.push(opts), { success: true, key: "k/job-1.json" }) }
  );
  assert.deepEqual(out, { resumeDataKey: "k/job-1.json", version: 3 });
  assert.deepEqual(uploads, [{ clientName: "c@x.com", jobID: "job-1", folder: "flashfirejobs" }]);
  assert.equal(Job.writes.length, 1);
  assert.equal(Job.writes[0].kind, "byId");
  const set = Job.writes[0].update.$set;
  assert.equal(set["autoOptimization.status"], "completed");
  assert.equal(set["autoOptimization.engine"], "gemini");
  assert.equal(set["autoOptimization.error"], null);
  assert.equal(set.optimizedResume.engine, "gemini");
  assert.equal(set.optimizedResume.hasResume, true);
  assert.equal(set.optimizedResume.version, 3);
  assert.equal(set.optimizedResume.storageType, "r2");
  assert.equal(set.optimizedResume.showSkills, false);
  assert.deepEqual(set.optimizedResume.sectionTitles, { skills: "TOOLS" });
  assert.equal(set.optimizedResumeSeen, false);
  assert.equal("autoOptimization.attempts" in set, false, "the worker counted at claim time");
  assert.equal(set.changesMade.source, "auto-optimization");
  assert.ok(!set.changesMade.changedSections.includes("certifications"), "restored sections are not reported as changes");
});

test("saveOptimizedResume (agent): guarded write, attempts recorded, lease_lost when it no longer matches", async () => {
  const p = save.prepareBaseResumeForAI(structuredClone(BASE));
  const upload = async () => ({ success: true, key: "k" });
  const Job = fakeJobModel();
  await save.saveOptimizedResume(
    { job: JOB, baseResume: p, optimizedData: { workExperience: [] }, engine: "claude", attempts: 2, filter: { "autoOptimization.status": "processing" } },
    { Job, uploadJSON: upload }
  );
  assert.deepEqual(Job.writes[0].filter, { _id: JOB._id, "autoOptimization.status": "processing" });
  assert.equal(Job.writes[0].update.$set["autoOptimization.attempts"], 2);
  assert.equal(Job.writes[0].update.$set["autoOptimization.engine"], "claude");

  const Lost = fakeJobModel(null);
  await assert.rejects(
    save.saveOptimizedResume(
      { job: JOB, baseResume: p, optimizedData: { workExperience: [] }, engine: "claude", filter: {} },
      { Job: Lost, uploadJSON: upload }
    ),
    (err) => err.code === "lease_lost"
  );
});

test("saveOptimizedResume: an R2 failure throws with its stage and writes nothing", async () => {
  const Job = fakeJobModel();
  const p = save.prepareBaseResumeForAI(structuredClone(BASE));
  await assert.rejects(
    save.saveOptimizedResume(
      { job: JOB, baseResume: p, optimizedData: {}, engine: "gemini" },
      { Job, uploadJSON: async () => ({ success: false, error: "denied" }) }
    ),
    (err) => err._stage === "R2 Storage Upload" && /denied/.test(err.message)
  );
  assert.equal(Job.writes.length, 0);
});

test("markOptimizationFailed: backoff below the cap, failed at it", async () => {
  const Job = fakeJobModel();
  const origLog = console.log;
  const origErr = console.error;
  console.log = console.error = () => {};
  try {
    assert.deepEqual(await save.markOptimizationFailed("id1", "boom", 1, { Job }), { status: "pending", matched: true });
    assert.deepEqual(await save.markOptimizationFailed("id1", "boom", save.MAX_ATTEMPTS, { Job }), { status: "failed", matched: true });
    const guarded = fakeJobModel(null);
    assert.deepEqual(await save.markOptimizationFailed("id1", "x", 1, { Job: guarded, filter: { a: 1 } }), { status: "pending", matched: false });
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const [retry, failed] = Job.writes.map((w) => w.update.$set);
  assert.equal(retry["autoOptimization.status"], "pending");
  assert.ok(retry["autoOptimization.retryAfter"] instanceof Date);
  assert.equal(failed["autoOptimization.status"], "failed");
  assert.equal(failed["autoOptimization.retryAfter"], undefined);
});

test("releaseExpiredAgentLeases: only expired agent jobs, back to pending, attempts untouched", async () => {
  const Job = fakeJobModel();
  const now = new Date("2026-12-11T06:00:00Z");
  const origLog = console.log;
  console.log = () => {};
  try {
    assert.equal(await save.releaseExpiredAgentLeases({ now, Job }), 2);
  } finally {
    console.log = origLog;
  }
  const { filter, update } = Job.writes[0];
  assert.deepEqual(filter, {
    "autoOptimization.status": "processing",
    "autoOptimization.engine": { $in: ["claude", "codex"] },
    "autoOptimization.leaseUntil": { $lt: now },
  });
  assert.equal(update.$set["autoOptimization.status"], "pending");
  assert.equal(update.$set["autoOptimization.leaseUntil"], null);
  assert.equal(update.$inc, undefined);
  assert.equal("autoOptimization.attempts" in update.$set, false);
});
