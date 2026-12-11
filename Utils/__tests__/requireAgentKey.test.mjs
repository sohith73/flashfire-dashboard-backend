// x-agent-key gate for the /ai-resume/agent/* routes.

import assert from "node:assert/strict";
import test from "node:test";

const { default: requireAgentKey, agentKeyMatches } = await import("../../Middlewares/RequireAgentKey.js");

function run(headers) {
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(p) { this.payload = p; return this; },
  };
  let nexted = false;
  requireAgentKey({ method: "POST", originalUrl: "/ai-resume/agent/claim", headers }, res, () => { nexted = true; });
  return { res, nexted };
}

test.afterEach(() => {
  delete process.env.AI_RESUME_AGENT_KEY;
});

test("503 when the key is not configured, even with a header", () => {
  delete process.env.AI_RESUME_AGENT_KEY;
  const { res, nexted } = run({ "x-agent-key": "anything" });
  assert.equal(nexted, false);
  assert.deepEqual([res.statusCode, res.payload], [503, { success: false, error: "agent_key_not_configured" }]);
});

test("401 for a missing, empty, wrong or differently sized key", () => {
  process.env.AI_RESUME_AGENT_KEY = "s3cret-agent-key";
  for (const headers of [{}, { "x-agent-key": "" }, { "x-agent-key": "nope" }, { "x-agent-key": "s3cret-agent-key-and-more" }]) {
    const { res, nexted } = run(headers);
    assert.equal(nexted, false);
    assert.deepEqual([res.statusCode, res.payload], [401, { success: false, error: "unauthorized" }]);
  }
});

test("the right key passes through", () => {
  process.env.AI_RESUME_AGENT_KEY = "s3cret-agent-key";
  const { res, nexted } = run({ "x-agent-key": "s3cret-agent-key" });
  assert.equal(nexted, true);
  assert.equal(res.payload, null);
});

test("the key is never logged", () => {
  process.env.AI_RESUME_AGENT_KEY = "s3cret-agent-key";
  const seen = [];
  const orig = { warn: console.warn, error: console.error, log: console.log };
  console.warn = console.error = console.log = (...a) => seen.push(a.join(" "));
  try {
    run({ "x-agent-key": "wrong-guess-123" });
    delete process.env.AI_RESUME_AGENT_KEY;
    run({ "x-agent-key": "wrong-guess-123" });
  } finally {
    Object.assign(console, orig);
  }
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((line) => !line.includes("s3cret") && !line.includes("wrong-guess")));
});

test("agentKeyMatches compares hashes, so length differences do not throw", () => {
  assert.equal(agentKeyMatches("a", "a-much-longer-key"), false);
  assert.equal(agentKeyMatches(undefined, "k"), false);
  assert.equal(agentKeyMatches(["k"], "k"), false);
  assert.equal(agentKeyMatches("k", ""), false);
  assert.equal(agentKeyMatches("k", "k"), true);
});
