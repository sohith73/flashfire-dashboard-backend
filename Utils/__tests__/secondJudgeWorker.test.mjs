// Second-stage screening FLAGS, it never removes.
//
// A closed or expired posting (skipKind 'threshold') used to be moved to the
// Removed column as "removed by AI". It is now flagged exactly like a location
// mismatch: secondJudge.status 'failed' with kind, score and reason, and the
// job's column, removal fields, timeline and the client's removed counter are
// left alone. An operator keeps or removes it.
//
// The real processJob runs; the scraper and grader are a stubbed fetch, the
// models are module mocks. mock.module needs --experimental-test-module-mocks.

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const writes = [];
const userWrites = [];
const chain = (v) => {
  const c = { select: () => c, lean: async () => v };
  return c;
};

mock.module("../../Schema_Models/JobModel.js", {
  namedExports: {
    JobModel: {
      findByIdAndUpdate: async (id, update) => { writes.push({ op: "findByIdAndUpdate", id, update }); return {}; },
      findOneAndUpdate: (filter, update) => { writes.push({ op: "findOneAndUpdate", filter, update }); return chain({}); },
      updateOne: async (filter, update) => { writes.push({ op: "updateOne", filter, update }); return { modifiedCount: 1 }; },
      updateMany: async (filter, update) => { writes.push({ op: "updateMany", filter, update }); return { modifiedCount: 0 }; }
    }
  }
});
mock.module("../../Schema_Models/ProfileModel.js", {
  namedExports: { ProfileModel: { findOne: () => chain({ email: "client@x.com", preferredLocations: ["United States"] }) } }
});
mock.module("../../Schema_Models/UserModel.js", {
  namedExports: { UserModel: { findOneAndUpdate: async (...a) => { userWrites.push(a); return {}; } } }
});
mock.module("../aiUsage.js", {
  namedExports: { recordAiUsage: async () => {}, AI_USAGE_SOURCES: { SECOND_JUDGE: "second-judge" } }
});

process.env.OPENAI_API_KEY = "test-key";

let page = "";
let verdict = {};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const body = String(url).includes("/extract/")
    ? { pageText: page, title: "Senior Engineer" }
    : { model: "gpt-4o-mini", usage: {}, choices: [{ message: { content: JSON.stringify(verdict) } }] };
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
test.after(() => { globalThis.fetch = realFetch; });

const { __test, freshnessEvidence } = await import("../../src/services/secondJudgeWorker.js");

const job = () => ({
  _id: "job1",
  userID: "client@x.com",
  jobID: "j1",
  jobTitle: "Senior Engineer",
  companyName: "Acme",
  joblink: "https://boards.greenhouse.io/acme/jobs/1",
  currentStatus: "saved by Ops",
  secondJudge: { attempts: 1 }
});
const filler = "Acme builds things. ".repeat(20);

test("a closed posting is flagged, not removed", async () => {
  writes.length = 0;
  page = `Senior Engineer, Remote (US). ${filler} This job is no longer accepting applications.`;
  assert.equal(freshnessEvidence(page).stale, true, "fixture must carry deterministic closed evidence");
  verdict = { pick: false, score: 12, reason: "The posting says it is no longer accepting applications.", skipKind: "threshold" };

  await __test.processJob(job());

  assert.equal(writes.length, 1, JSON.stringify(writes));
  const w = writes[0];
  assert.equal(w.op, "findByIdAndUpdate");
  assert.equal(w.id, "job1");
  const set = w.update.$set;
  assert.equal(set["secondJudge.status"], "failed");
  assert.equal(set["secondJudge.skipKind"], "threshold");
  assert.equal(set["secondJudge.score"], 12);
  assert.match(set["secondJudge.reason"], /^Posting looks closed: The posting says it is no longer accepting applications\.$/);
  assert.ok(set["secondJudge.completedAt"] instanceof Date);
  // Nothing about the job's place in the pipeline changes.
  for (const k of ["currentStatus", "removalReason", "removalDate", "removedBy", "updatedAt"]) {
    assert.equal(k in set, false, `${k} must not be written`);
  }
  assert.equal(w.update.$push, undefined, "timeline untouched");
  assert.equal(userWrites.length, 0, "no removed counter is bumped");
});

test("a closed posting with no grader reason still says why", async () => {
  writes.length = 0;
  page = `Senior Engineer, Remote (US). ${filler} This position has been filled.`;
  verdict = { pick: false, score: 5, reason: "", skipKind: "threshold" };
  await __test.processJob(job());
  const set = writes[0].update.$set;
  assert.equal(set["secondJudge.status"], "failed");
  assert.match(set["secondJudge.reason"], /^Posting looks closed: the posting states it is closed/);
});

test("the grader alone cannot flag a posting the page shows as open", async () => {
  writes.length = 0;
  page = `Senior Engineer, Remote (US). ${filler} Apply now. Posted in London office newsletter.`;
  verdict = { pick: false, score: 20, reason: "Looks expired.", skipKind: "threshold" };
  await __test.processJob(job());
  assert.equal(writes[0].update.$set["secondJudge.status"], "passed");
});

test("a location mismatch is still flagged the same way", async () => {
  writes.length = 0;
  page = `Senior Engineer, London, United Kingdom. On-site. ${filler}`;
  verdict = { pick: false, score: 15, reason: "On-site in London.", skipKind: "location-mismatch" };
  await __test.processJob(job());
  const set = writes[0].update.$set;
  assert.equal(set["secondJudge.status"], "failed");
  assert.equal(set["secondJudge.skipKind"], "location-mismatch");
  assert.equal(set["secondJudge.reason"], "On-site in London.");
  assert.equal("currentStatus" in set, false);
});

test("the worker has no removal path left", () => {
  const src = readFileSync(new URL("../../src/services/secondJudgeWorker.js", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /removedJobsCount/);
  // removedBy: 'AI' survives only as a READ in the legacy audit query.
  assert.doesNotMatch(code, /AI_REMOVAL_STATUS/);
  assert.doesNotMatch(code, /\$push:\s*\{\s*timeline/);
  assert.doesNotMatch(code, /'removed by AI'/);
  assert.doesNotMatch(code, /SECOND_JUDGE_AUTO_REMOVE_ENABLED/);
});

test("operators see the flag kind by name", async () => {
  const { secondJudgeFlagLabel } = await import("../../Controllers/GetAiRemovedJobs.js");
  assert.equal(secondJudgeFlagLabel("threshold"), "Posting looks closed");
  assert.equal(secondJudgeFlagLabel("location-mismatch"), "Location mismatch");
  assert.equal(secondJudgeFlagLabel(null), "Flagged by AI", "pre-skipKind rows");
});
