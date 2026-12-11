// Agent routes for claude / codex resume optimization: claim, result, fail.
// Real express app with the real agent-key middleware; the job and config
// models, the resume service and R2 are in-memory fakes.

import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import mongoose from "mongoose";

mongoose.set("bufferCommands", false); // a stray real query must fail fast, not hang
process.env.OPS_SECRET_KEY = "test-ops-key";

const { default: requireOpsKey } = await import("../../Middlewares/RequireOpsKey.js");
const { createAiResumeAgentHandlers, validateAgentResume, LEASE_MS } = await import("../../Controllers/AiResumeAgent.js");
const { buildAiResumeAgentRules } = await import("../aiResumeAgentRules.js");
const { MAX_ATTEMPTS } = await import("../../src/services/optimizedResumeSave.js");

const NOW = new Date("2026-12-11T06:00:00.000Z");
const JOB_ID = "6a71a9c3e8f2e7f3b08c3201";
const CLIENT = "client@example.com";

const BASE = {
  resumeId: "r-1",
  firstName: "Asha",
  lastName: "Rao",
  personalInfo: { name: "Asha Rao" },
  summary: "Engineer.",
  workExperience: [
    { id: "w1", position: "SDE", company: "A", responsibilities: ["a1", "a2", "a3"] },
    { id: "w2", position: "SDE", company: "B", responsibilities: ["b1"] },
  ],
  skills: [{ id: "s1", category: "Languages", skills: "Go" }],
  projects: [{ id: "p1" }],
  certifications: [{ name: "AWS SAA" }],
  checkboxStates: { showSummary: true, showProjects: false, showSkills: true },
  sectionOrder: ["personalInfo", "summary", "workExperience", "skills"],
  sectionTitles: { skills: "TOOLS" },
};

let jobs, configs, calls, baseResponse, saveBehaviour;

function matchesUserFilter(userFilter, userID) {
  if (!userFilter) return true;
  return userFilter.$in.some((re) => re.test(userID));
}

const FakeJob = {
  findOneAndUpdate(filter, update) {
    calls.claimFilter = filter;
    calls.claimUpdate = update;
    const job = jobs.find(
      (j) => matchesUserFilter(filter.userID, j.userID) && j.autoOptimization.status === "pending"
    );
    if (job) {
      for (const [k, v] of Object.entries(update.$set)) job.autoOptimization[k.split(".")[1]] = v;
    }
    return { lean: async () => (job ? structuredClone(job) : null) };
  },
  findById(id) {
    const job = jobs.find((j) => j._id === id) || null;
    return { lean: async () => (job ? structuredClone(job) : null) };
  },
  async updateOne(filter, update) {
    calls.updateOne.push({ filter, update });
    const job = jobs.find((j) => j._id === filter._id);
    if (job) for (const [k, v] of Object.entries(update.$set)) job.autoOptimization[k.split(".")[1]] = v;
    return { matchedCount: job ? 1 : 0 };
  },
};

const FakeConfig = {
  find(query) {
    calls.configQuery = query;
    const rows = configs.filter((c) => c.engine === query.engine);
    return { select: () => ({ lean: async () => rows }) };
  },
  findOne(query) {
    const row = configs.find((c) => c.email === query.email) || null;
    return { select: () => ({ lean: async () => row }) };
  },
};

// A stored profile with fields the agent must never see next to ones it may.
const PROFILE = {
  email: "client@example.com",
  firstName: "Asha",
  preferredRoles: ["Backend Engineer"],
  yearsOfExperience: "4",
  ssn: "123-45-6789",
  openaiKey: "sk-should-never-leave",
  contactNumber: "+1 555 0100",
};
const FakeProfile = {
  findOne(query) {
    const ok = query.email.test(PROFILE.email);
    return {
      select(fields) {
        calls.profileSelect = fields;
        const keep = new Set(fields.split(" "));
        const picked = ok ? Object.fromEntries(Object.entries(PROFILE).filter(([k]) => keep.has(k))) : null;
        return { lean: async () => picked };
      },
    };
  },
};

const h = createAiResumeAgentHandlers({
  Job: FakeJob,
  Config: FakeConfig,
  Profile: FakeProfile,
  now: () => NOW,
  fetchBaseResume: async (email) => {
    calls.fetchBase.push(email);
    if (baseResponse instanceof Error) throw baseResponse;
    return structuredClone(baseResponse);
  },
  saveOptimizedResume: async (args) => {
    calls.save.push(args);
    if (saveBehaviour) return saveBehaviour(args);
    return { resumeDataKey: `flashfirejobs/${args.job.userID}/resume-data/${args.job.jobID}.json`, version: 1 };
  },
  markOptimizationFailed: async (jobId, message, attempts, opts) => {
    calls.failed.push({ jobId, message, attempts, opts });
    const job = jobs.find((j) => j._id === String(jobId));
    const held = job && job.autoOptimization.status === "processing";
    return { status: attempts >= MAX_ATTEMPTS ? "failed" : "pending", matched: Boolean(held) };
  },
  markOptimizationSkipped: async (jobId, reason) => {
    calls.skipped.push({ jobId, reason });
  },
  releaseExpiredAgentLeases: async () => {
    calls.released += 1;
    return 0;
  },
  enqueueCoverLetter: async (job, opts) => {
    calls.coverLetter.push({ id: job._id, opts });
    return false;
  },
});

const app = express();
app.use(express.json());
app.post("/ai-resume/agent/claim", requireOpsKey, h.claim);
app.post("/ai-resume/agent/jobs/:id/result", requireOpsKey, h.result);
app.post("/ai-resume/agent/jobs/:id/fail", requireOpsKey, h.fail);
const server = app.listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

const call = (path, body = {}, key = "test-ops-key") =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { "x-ops-key": key } : {}) },
    body: JSON.stringify(body),
  }).then(async (r) => {
    const text = await r.text();
    return { status: r.status, text, body: text ? JSON.parse(text) : null };
  });

function pendingJob(overrides = {}) {
  return {
    _id: JOB_ID,
    jobID: "job-1",
    userID: "Client@Example.com",
    jobTitle: "Backend Engineer",
    companyName: "Acme",
    jobLocation: "Remote",
    joblink: "https://acme.example/jobs/1",
    jobDescription: "SECRET JD TEXT about Go and Kafka",
    autoOptimization: { status: "pending", attempts: 0 },
    ...overrides,
  };
}

function heldJob(overrides = {}) {
  const job = pendingJob(overrides);
  job.autoOptimization = {
    status: "processing",
    attempts: 1,
    engine: "claude",
    claimedBy: "laptop",
    leaseUntil: new Date(NOW.getTime() + LEASE_MS),
    ...(overrides.autoOptimization || {}),
  };
  return job;
}

function goodResult() {
  return {
    personalInfo: { name: "Asha Rao" },
    summary: "Engineer with Go and Kafka.",
    workExperience: [
      { id: "w1", position: "SDE", company: "A", responsibilities: ["a1 Go", "a2", "a3 Kafka"] },
      { id: "w2", position: "SDE", company: "B", responsibilities: ["b1"] },
    ],
    skills: [{ id: "s1", category: "Languages", skills: "Go, Kafka" }],
  };
}

test.beforeEach(() => {
  jobs = [pendingJob()];
  configs = [{ email: CLIENT, engine: "claude", prompt: "Lead with Go." }];
  baseResponse = structuredClone(BASE);
  saveBehaviour = null;
  calls = { fetchBase: [], save: [], failed: [], skipped: [], coverLetter: [], updateOne: [], released: 0 };
});

// -- auth ------------------------------------------------------------------------

test("every agent route refuses a missing or wrong key", async () => {
  for (const path of ["/ai-resume/agent/claim", `/ai-resume/agent/jobs/${JOB_ID}/result`, `/ai-resume/agent/jobs/${JOB_ID}/fail`]) {
    assert.equal((await call(path, { engine: "claude" }, null)).status, 401);
    assert.equal((await call(path, { engine: "claude" }, "wrong")).status, 401);
  }
  assert.equal(calls.fetchBase.length, 0);
});

// -- claim -----------------------------------------------------------------------

test("claim: a bad engine is a 400", async () => {
  for (const engine of [undefined, "", "gemini", "gpt"]) {
    const r = await call("/ai-resume/agent/claim", { engine });
    assert.deepEqual([r.status, r.body], [400, { success: false, error: "invalid_engine" }]);
  }
});

test("claim: a malformed email filter is a 400", async () => {
  const r = await call("/ai-resume/agent/claim", { engine: "claude", email: "nope" });
  assert.deepEqual([r.status, r.body.error], [400, "invalid_email"]);
});

test("claim: nobody on this engine is a 204 with an empty body", async () => {
  const r = await call("/ai-resume/agent/claim", { engine: "codex" });
  assert.deepEqual([r.status, r.text], [204, ""]);
  assert.equal(jobs[0].autoOptimization.status, "pending");
});

test("claim: an email filter for a client on another engine is a 204", async () => {
  configs.push({ email: "other@example.com", engine: "codex" });
  const r = await call("/ai-resume/agent/claim", { engine: "claude", email: "other@example.com" });
  assert.equal(r.status, 204);
});

test("claim: no pending job is a 204", async () => {
  jobs[0].autoOptimization.status = "completed";
  const r = await call("/ai-resume/agent/claim", { engine: "claude" });
  assert.equal(r.status, 204);
});

test("claim: the filter matches the worker's queue rules plus the engine's clients", async () => {
  await call("/ai-resume/agent/claim", { engine: "claude", agentName: "  laptop  one " });
  const f = calls.claimFilter;
  assert.equal(f["autoOptimization.status"], "pending");
  assert.deepEqual(f["autoOptimization.attempts"], { $lt: MAX_ATTEMPTS });
  assert.deepEqual(f.jobDescription, { $exists: true, $nin: [null, ""] });
  assert.deepEqual(f["optimizedResume.hasResume"], { $ne: true });
  assert.equal(f.$or.length, 3);
  assert.equal(f.userID.$in.length, 1);
  assert.ok(f.userID.$in[0].test("CLIENT@example.com"), "userID match is case-insensitive");
  assert.ok(!f.userID.$in[0].test("xclient@example.com"), "userID match is anchored");
  assert.deepEqual(calls.configQuery, { engine: "claude" });

  const set = calls.claimUpdate.$set;
  assert.equal(set["autoOptimization.status"], "processing");
  assert.equal(set["autoOptimization.engine"], "claude");
  assert.equal(set["autoOptimization.claimedBy"], "laptop one");
  assert.equal(set["autoOptimization.leaseUntil"].getTime(), NOW.getTime() + 15 * 60 * 1000);
  assert.equal(calls.claimUpdate.$inc, undefined, "a claim does not spend an attempt");
  assert.equal(calls.released, 1, "expired leases are swept before claiming");
});

test("claim: 200 carries the lease, job and JD, filtered base resume, safe profile, client prompt and rules", async () => {
  const r = await call("/ai-resume/agent/claim", { engine: "claude", email: "CLIENT@example.com" });
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(r.body.lease.jobId, JOB_ID);
  assert.equal(new Date(r.body.lease.leaseUntil).getTime(), NOW.getTime() + LEASE_MS);
  assert.deepEqual(r.body.job, {
    _id: JOB_ID,
    jobID: "job-1",
    userID: "Client@Example.com",
    jobTitle: "Backend Engineer",
    companyName: "Acme",
    jobLocation: "Remote",
    joblink: "https://acme.example/jobs/1",
    jobDescription: "SECRET JD TEXT about Go and Kafka",
  });
  assert.deepEqual(r.body.profile, { firstName: "Asha", preferredRoles: ["Backend Engineer"], yearsOfExperience: "4" });
  assert.ok(!/123-45-6789|sk-should-never-leave|555 0100/.test(r.text), "no SSN, key or phone in the response");
  assert.equal(r.body.clientPrompt, "Lead with Go.");
  const rd = r.body.baseResume.resumeData;
  assert.equal(rd.resumeId, undefined, "service envelope stripped");
  assert.equal(rd.firstName, undefined);
  assert.equal(rd.certifications, undefined, "operator sections are not sent");
  assert.deepEqual(rd.projects, [], "projects switched off are not sent");
  assert.equal(rd.workExperience.length, 2);
  assert.deepEqual(r.body.baseResume.checkboxStates, BASE.checkboxStates);
  assert.deepEqual(r.body.baseResume.sectionOrder, BASE.sectionOrder);
  assert.deepEqual(r.body.baseResume.sectionTitles, { skills: "TOOLS" });
  assert.match(r.body.rules, /Return ONLY the resume JSON object, same shape and ids as baseResume\.resumeData\./);
  assert.deepEqual(calls.fetchBase, ["Client@Example.com"]);
});

test("claim: a client with no base resume skips the job and answers 409", async () => {
  baseResponse = null;
  const r = await call("/ai-resume/agent/claim", { engine: "claude" });
  assert.deepEqual([r.status, r.body], [409, { success: false, error: "no_base_resume" }]);
  assert.deepEqual(calls.skipped, [{ jobId: JOB_ID, reason: "No resume assigned to user" }]);
});

test("claim: a resume service failure hands the job back and answers 502", async () => {
  baseResponse = new Error("ECONNREFUSED");
  const r = await call("/ai-resume/agent/claim", { engine: "claude" });
  assert.deepEqual([r.status, r.body], [502, { success: false, error: "base_resume_unavailable" }]);
  assert.equal(jobs[0].autoOptimization.status, "pending");
  assert.equal(jobs[0].autoOptimization.leaseUntil, null);
  assert.equal(calls.skipped.length, 0);
});

// -- result ----------------------------------------------------------------------

test("result: a bad id is 400, an unknown job 404", async () => {
  assert.equal((await call("/ai-resume/agent/jobs/nope/result", { resumeData: goodResult() })).status, 400);
  const r = await call("/ai-resume/agent/jobs/6a71a9c3e8f2e7f3b08c3299/result", { resumeData: goodResult() });
  assert.deepEqual([r.status, r.body.error], [404, "job_not_found"]);
});

test("result: 409 unless an agent holds the job", async () => {
  for (const ao of [
    { status: "pending", engine: "claude" },
    { status: "completed", engine: "claude" },
    { status: "processing", engine: "gemini" },
    { status: "processing", engine: "" },
  ]) {
    jobs = [heldJob({ autoOptimization: ao })];
    const r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData: goodResult() });
    assert.deepEqual([r.status, r.body], [409, { success: false, error: "lease_not_held" }], JSON.stringify(ao));
  }
  assert.equal(calls.save.length, 0);
});

test("result: 422 for a non-object resume or a missing workExperience array", async () => {
  jobs = [heldJob()];
  for (const resumeData of [undefined, "json", [1], { summary: "x" }, { workExperience: {} }]) {
    const r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData });
    assert.equal(r.status, 422);
    assert.equal(r.body.error, "invalid_resume");
    assert.ok(Array.isArray(r.body.details) && r.body.details.length > 0);
  }
  assert.equal(calls.save.length, 0);
});

test("result: 422 when a base role is missing or loses bullets", async () => {
  jobs = [heldJob()];
  const dropped = goodResult();
  dropped.workExperience = [dropped.workExperience[0]];
  let r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData: dropped });
  assert.equal(r.status, 422);
  assert.deepEqual(r.body.details, ["workExperience id w2 is missing"]);

  const shorter = goodResult();
  shorter.workExperience[0].responsibilities = ["a1", "a2"];
  r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData: shorter });
  assert.equal(r.status, 422);
  assert.deepEqual(r.body.details, ["workExperience id w1 has 2 bullets, the base has 3"]);
  assert.equal(calls.save.length, 0);
});

test("result: saves with the holding engine, restores protected sections, queues the cover letter", async () => {
  jobs = [heldJob({ autoOptimization: { engine: "codex", attempts: 1 } })];
  const r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData: goodResult() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    success: true,
    resumeDataKey: "flashfirejobs/Client@Example.com/resume-data/job-1.json",
    version: 1,
  });
  const saved = calls.save[0];
  assert.equal(saved.engine, "codex");
  assert.equal(saved.attempts, 2);
  assert.deepEqual(saved.filter["autoOptimization.status"], "processing");
  assert.deepEqual(saved.optimizedData.certifications, BASE.certifications, "certifications copied back from the base");
  assert.equal(saved.baseResume.filteredResume.certifications, undefined);
  assert.equal(calls.coverLetter.length, 1);
});

test("result: fields an agent may not touch are put back before saving", async () => {
  jobs = [heldJob()];
  const changed = goodResult();
  changed.personalInfo = { name: "Someone Else" };
  changed.workExperience[0].position = "Principal Engineer";
  changed.workExperience[1].company = "Google";
  changed.projects = [{ id: "p1", title: "invented" }];
  const r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData: changed });
  assert.equal(r.status, 200);
  const saved = calls.save[0].optimizedData;
  assert.deepEqual(saved.personalInfo, { name: "Asha Rao" });
  assert.equal(saved.workExperience[0].position, "SDE");
  assert.equal(saved.workExperience[1].company, "B");
  // Projects were switched off for this client, so the agent was sent none.
  assert.deepEqual(saved.projects, []);
  // The rewritten bullets are kept: those are the agent's job.
  assert.deepEqual(saved.workExperience[0].responsibilities, ["a1 Go", "a2", "a3 Kafka"]);
});

test("result: a lease lost during the save is a 409", async () => {
  jobs = [heldJob()];
  saveBehaviour = () => {
    const err = new Error("gone");
    err.code = "lease_lost";
    throw err;
  };
  const r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData: goodResult() });
  assert.deepEqual([r.status, r.body.error], [409, "lease_not_held"]);
  assert.equal(calls.coverLetter.length, 0);
});

test("result: an R2 failure is a 500 with the same shape", async () => {
  jobs = [heldJob()];
  saveBehaviour = () => {
    throw new Error("R2 upload failed: boom");
  };
  const r = await call(`/ai-resume/agent/jobs/${JOB_ID}/result`, { resumeData: goodResult() });
  assert.deepEqual([r.status, r.body], [500, { success: false, error: "save_failed" }]);
});

// -- fail ------------------------------------------------------------------------

test("fail: 409 unless an agent holds the job", async () => {
  jobs = [pendingJob()];
  const r = await call(`/ai-resume/agent/jobs/${JOB_ID}/fail`, { error: "x" });
  assert.deepEqual([r.status, r.body.error], [409, "lease_not_held"]);
  assert.equal(calls.failed.length, 0);
});

test("fail: spends an attempt, clears the lease, returns the new status", async () => {
  jobs = [heldJob({ autoOptimization: { attempts: 0 } })];
  let r = await call(`/ai-resume/agent/jobs/${JOB_ID}/fail`, { error: "  could not   parse JD " });
  assert.deepEqual([r.status, r.body], [200, { success: true, status: "pending" }]);
  const f = calls.failed[0];
  assert.equal(f.attempts, 1);
  assert.equal(f.message, "Agent claude (laptop): could not parse JD");
  assert.equal(f.opts.extraSet["autoOptimization.attempts"], 1);
  assert.equal(f.opts.extraSet["autoOptimization.leaseUntil"], null);
  assert.equal(f.opts.filter["autoOptimization.status"], "processing");

  jobs = [heldJob({ autoOptimization: { attempts: MAX_ATTEMPTS - 1 } })];
  r = await call(`/ai-resume/agent/jobs/${JOB_ID}/fail`, {});
  assert.deepEqual([r.status, r.body], [200, { success: true, status: "failed" }]);
  assert.match(calls.failed[1].message, /no reason given/);
});

// -- pure helpers ------------------------------------------------------------------

test("validateAgentResume: roles without ids are matched by position", () => {
  const baseData = { workExperience: [{ responsibilities: ["x", "y"] }] };
  assert.deepEqual(validateAgentResume({ workExperience: [{ responsibilities: ["x", "y", "z"] }] }, baseData), []);
  assert.deepEqual(validateAgentResume({ workExperience: [] }, baseData), ["workExperience[0] is missing"]);
  assert.deepEqual(validateAgentResume({ workExperience: [null] }, baseData), ["workExperience[0] must be an object"]);
});

test("rules: house prefix, ported Gemini rules, output line; India variant follows the JD", () => {
  const rules = buildAiResumeAgentRules({ jobDescription: "Go role in New York" });
  assert.match(rules, /Make sure not to cut down or shorten any points/);
  assert.match(rules, /Skills: append only/);
  assert.match(rules, /clientPrompt: the client.s own instructions/);
  assert.ok(rules.trimEnd().endsWith("Return ONLY the resume JSON object, same shape and ids as baseResume.resumeData."));
  assert.ok(!rules.includes("Go role in New York"), "the JD text itself is not in the rules");
  assert.ok(!rules.includes("India"));
  assert.match(buildAiResumeAgentRules({ jobDescription: "Role based in Bengaluru, India" }), /references India/);
  assert.ok(!/—/.test(rules), "no em dashes");
});
