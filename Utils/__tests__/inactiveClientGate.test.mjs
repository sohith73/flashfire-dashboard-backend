// Inactive or paused clients get no mail and no automation.
//
// Reported 2026-12: an inactive client kept mailing recruiters for five weeks
// after being paused, because the recruiter cron never read dashboardtrackings.
//
// Two parts:
//   1. The helpers in Schema_Models/ClientPaymentLookup.js, with the model's
//      find/findOne swapped for in-memory stubs (no Mongo).
//   2. Source scans that each gate is still wired in. These paths need Gmail,
//      SMTP or the job API to run for real, so the scan is the cheap guard.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import mongoose from "mongoose";

mongoose.set("bufferCommands", false);

const {
  ClientPaymentLookup,
  ACTIVE_UNPAUSED_FILTER,
  getActiveUnpausedClients,
  getActiveUnpausedEmailSet,
  isClientActiveUnpaused
} = await import("../../Schema_Models/ClientPaymentLookup.js");

// ── tiny in-memory matcher for the filters the helpers send ──
let rows = [];
let throwOn = null; // "find" | "findOne" | null
let lastFilter = null;

const regexOrEq = (cond, val) => {
  if (cond && Array.isArray(cond.$in)) {
    return cond.$in.some((c) => (c instanceof RegExp ? c.test(String(val ?? "")) : c === val));
  }
  return cond === val;
};
const get = (doc, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);

function matches(doc, filter) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!cond.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    const val = get(doc, key);
    if (cond && typeof cond === "object" && "$ne" in cond) {
      if (val === cond.$ne) return false;
      continue;
    }
    if (cond && typeof cond === "object" && "$exists" in cond) {
      if ((val !== undefined) !== cond.$exists) return false;
      continue;
    }
    if (!regexOrEq(cond, val)) return false;
  }
  return true;
}

const chain = (result) => {
  const q = {
    select: () => q,
    lean: () => q,
    then: (res, rej) => Promise.resolve().then(() => result()).then(res, rej),
    catch: (rej) => q.then(undefined, rej)
  };
  return q;
};

const realFind = ClientPaymentLookup.find;
const realFindOne = ClientPaymentLookup.findOne;

beforeEach(() => {
  rows = [];
  throwOn = null;
  lastFilter = null;
  ClientPaymentLookup.find = (filter) => {
    lastFilter = filter;
    return chain(() => {
      if (throwOn === "find") throw new Error("db down");
      return rows.filter((r) => matches(r, filter));
    });
  };
  ClientPaymentLookup.findOne = (filter) => {
    lastFilter = filter;
    return chain(() => {
      if (throwOn === "findOne") throw new Error("db down");
      return rows.find((r) => matches(r, filter)) || null;
    });
  };
});

afterEach(() => {
  ClientPaymentLookup.find = realFind;
  ClientPaymentLookup.findOne = realFindOne;
});

const FIXTURE = () => [
  { email: "live@x.com", status: "active", isPaused: false, gmailCredentials: { email: "Live.Mailbox@Gmail.com" } },
  { email: "nofield@x.com", status: "active" }, // isPaused missing
  { email: "nullpause@x.com", status: "active", isPaused: null },
  { email: "paused@x.com", status: "active", isPaused: true, gmailCredentials: { email: "paused.box@gmail.com" } },
  { email: "srikant@x.com", status: "inactive", isPaused: true },
  { email: "closed@x.com", status: "inactive", isPaused: false }
];

// ── the filter itself ──

test("ACTIVE_UNPAUSED_FILTER matches the same rows as the old $or filter", () => {
  const oldFilter = {
    status: "active",
    $or: [{ isPaused: false }, { isPaused: { $exists: false } }, { isPaused: null }]
  };
  const docs = FIXTURE();
  const a = docs.filter((d) => matches(d, ACTIVE_UNPAUSED_FILTER)).map((d) => d.email);
  const b = docs.filter((d) => matches(d, oldFilter)).map((d) => d.email);
  assert.deepEqual(a, b);
  assert.deepEqual(a, ["live@x.com", "nofield@x.com", "nullpause@x.com"]);
});

test("ACTIVE_UNPAUSED_FILTER is frozen so a caller cannot widen it", () => {
  assert.ok(Object.isFrozen(ACTIVE_UNPAUSED_FILTER));
  assert.equal(ACTIVE_UNPAUSED_FILTER.status, "active");
  assert.deepEqual(ACTIVE_UNPAUSED_FILTER.isPaused, { $ne: true });
});

test("getActiveUnpausedClients uses the shared filter", async () => {
  rows = FIXTURE();
  const out = await getActiveUnpausedClients();
  assert.deepEqual(out.map((c) => c.email).sort(), ["live@x.com", "nofield@x.com", "nullpause@x.com"]);
  assert.equal(lastFilter.status, "active");
  assert.deepEqual(lastFilter.isPaused, { $ne: true });
});

// ── getActiveUnpausedEmailSet ──

test("email set holds login and Gmail addresses of live clients only, lowercased", async () => {
  rows = FIXTURE();
  const set = await getActiveUnpausedEmailSet();
  assert.deepEqual([...set].sort(), ["live.mailbox@gmail.com", "live@x.com", "nofield@x.com", "nullpause@x.com"]);
  assert.ok(!set.has("paused@x.com"));
  assert.ok(!set.has("paused.box@gmail.com"));
  assert.ok(!set.has("srikant@x.com"));
});

test("email set throws on a DB error so the cron can send nothing", async () => {
  throwOn = "find";
  await assert.rejects(() => getActiveUnpausedEmailSet(), /db down/);
});

// ── isClientActiveUnpaused ──

test("isClientActiveUnpaused: live client is true, case-insensitive", async () => {
  rows = FIXTURE();
  assert.equal(await isClientActiveUnpaused("LIVE@X.com"), true);
  assert.equal(await isClientActiveUnpaused("  live.mailbox@gmail.com "), true);
});

test("isClientActiveUnpaused: missing isPaused counts as unpaused", async () => {
  rows = FIXTURE();
  assert.equal(await isClientActiveUnpaused("nofield@x.com"), true);
  assert.equal(await isClientActiveUnpaused("nullpause@x.com"), true);
});

test("isClientActiveUnpaused: paused, inactive and unknown are false", async () => {
  rows = FIXTURE();
  assert.equal(await isClientActiveUnpaused("paused@x.com"), false);
  assert.equal(await isClientActiveUnpaused("paused.box@gmail.com"), false);
  assert.equal(await isClientActiveUnpaused("srikant@x.com"), false);
  assert.equal(await isClientActiveUnpaused("closed@x.com"), false);
  assert.equal(await isClientActiveUnpaused("nobody@x.com"), false);
});

test("isClientActiveUnpaused: any one live address is enough", async () => {
  rows = FIXTURE();
  assert.equal(await isClientActiveUnpaused("nobody@x.com", "live@x.com"), true);
});

test("isClientActiveUnpaused: empty input is false, no query", async () => {
  rows = FIXTURE();
  assert.equal(await isClientActiveUnpaused(), false);
  assert.equal(await isClientActiveUnpaused("", null, undefined), false);
  assert.equal(lastFilter, null);
});

test("isClientActiveUnpaused: regex characters in the email are escaped", async () => {
  rows = [{ email: "a+b@x.com", status: "active" }];
  assert.equal(await isClientActiveUnpaused("a+b@x.com"), true);
  assert.equal(await isClientActiveUnpaused("a.b@x.com"), false);
  assert.equal(await isClientActiveUnpaused(".*"), false);
});

test("isClientActiveUnpaused fails closed on a DB error", async () => {
  rows = FIXTURE();
  throwOn = "findOne";
  assert.equal(await isClientActiveUnpaused("live@x.com"), false);
});

// ── source scans: every gate is wired ──

const src = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const fnBody = (code, signature) => {
  const start = code.indexOf(signature);
  assert.ok(start >= 0, `missing: ${signature}`);
  // Up to the next top-level declaration.
  const rest = code.slice(start + signature.length);
  const next = rest.search(/\n(?:export |async function |function |router\.)/);
  return next === -1 ? rest : rest.slice(0, next);
};

const GMAIL = src("../../Controllers/GmailRouter.js");

test("cron builds the active set once and skips non-active owners", () => {
  const body = fnBody(GMAIL, "export async function runRecruiterAutomationDailyJob()");
  assert.match(body, /activeEmails = await getActiveUnpausedEmailSet\(\)/);
  assert.match(body, /\[RecruiterAutomation\] skip \$\{ownerLc\}: client_inactive/);
  assert.match(body, /if \(!activeEmails\.has\(ownerLc\)\)/);
  // A failed set load returns before anything is sent.
  assert.match(body, /catch \(e\) \{[\s\S]*?sending nothing tonight[\s\S]*?return;/);
  // The set is built before the pre-pass and the send loop.
  assert.ok(body.indexOf("getActiveUnpausedEmailSet") < body.indexOf("runAiTemplatePrePass("));
  assert.ok(body.indexOf("getActiveUnpausedEmailSet") < body.indexOf("processAutomation("));
});

test("processAutomation returns client_inactive before the user lookup", () => {
  const body = fnBody(GMAIL, "async function processAutomation(");
  const gate = body.indexOf("isClientActiveUnpaused(");
  assert.ok(gate > 0, "processAutomation has no active check");
  assert.match(body, /return \{ status: "client_inactive" \}/);
  assert.ok(gate < body.indexOf("UserModel.findOne"), "gate must run before the user lookup");
  assert.ok(gate < body.indexOf("sendGmail("), "gate must run before sending");
});

test("run-now explains client_inactive with a 409", () => {
  const body = fnBody(GMAIL, 'router.post("/automation/run-now"');
  assert.match(body, /client_inactive: "/);
  assert.match(body, /result\.status === "client_inactive"[\s\S]*?status\(409\)/);
});

test("resend refuses an inactive client with 409 before sending", () => {
  const body = fnBody(GMAIL, 'router.post("/automation/resend"');
  const gate = body.indexOf("isClientActiveUnpaused(ownerEmailLc)");
  assert.ok(gate > 0, "resend has no active check");
  assert.match(body.slice(gate, gate + 300), /status\(409\)[\s\S]*client_inactive/);
  assert.ok(gate < body.indexOf("sendGmail("));
});

test("AI template pre-pass only walks live clients", () => {
  const body = fnBody(GMAIL, "async function runAiTemplatePrePass(");
  assert.match(body, /getActiveUnpausedEmailSet\(\)/);
  assert.match(body, /if \(!activeSet\.has\(email\)\) continue;/);
  assert.ok(body.indexOf("activeSet.has(email)") < body.indexOf("ensureAiTemplateForOwner("));
});

test("ensureAiTemplateForOwner never upserts for a non-active owner", () => {
  const code = src("../../Controllers/RecruiterAiTemplate.js");
  const body = fnBody(code, "export async function ensureAiTemplateForOwner(");
  const gate = body.indexOf("isClientActiveUnpaused(owner)");
  assert.ok(gate > 0);
  assert.match(body, /return "skip_client_inactive"/);
  assert.ok(gate < body.indexOf("aiGenerateAndSaveTemplate("));
  assert.ok(gate < body.indexOf("findOneAndUpdate("));
  // The manual handler only sets enabled:true for a live client.
  const handler = fnBody(code, "export async function aiGenerateTemplateHandler(");
  assert.match(handler, /const live = await isClientActiveUnpaused\(owner\)/);
  assert.match(handler, /\.\.\.\(live && \{ enabled: true \}\)/);
  assert.doesNotMatch(handler, /^\s*enabled: true\s*$/m);
});

test("onboarding worker filters candidates and re-checks before each send", () => {
  const code = src("../../src/services/onboardingMailWorker.js");
  const detect = fnBody(code, "async function detectAndSchedule()");
  assert.match(detect, /ClientPaymentLookup\.find\(\{ \.\.\.ACTIVE_UNPAUSED_FILTER \}\)/);
  const send = fnBody(code, "export async function sendDue()");
  const gate = send.indexOf("isClientActiveUnpaused(doc.clientEmail)");
  assert.ok(gate > 0, "sendDue has no active re-check");
  assert.ok(gate < send.indexOf("sendViaSmtp("), "re-check must run before the send");
  // Skipping must not consume an attempt.
  assert.ok(gate < send.indexOf("step.attempts = (step.attempts || 0) + 1"));
  assert.doesNotMatch(send.slice(gate, gate + 300), /attempts/);
});

test("JobApiScrape refuses inactive clients with 409 CLIENT_INACTIVE before work", () => {
  const code = src("../../Controllers/JobApiScrape.js");
  const run = fnBody(code, "export const runJobApiScrape");
  const g1 = run.indexOf("isClientActiveUnpaused(clientEmail)");
  assert.ok(g1 > 0);
  assert.match(run.slice(g1, g1 + 200), /status\(409\)[\s\S]*CLIENT_INACTIVE/);
  assert.ok(g1 < run.indexOf("fetchPage("));
  assert.ok(g1 < run.indexOf("importJobs("));

  const ingest = fnBody(code, "export const ingestJobApiJobs");
  const g2 = ingest.indexOf("isClientActiveUnpaused(clientEmail)");
  assert.ok(g2 > 0);
  assert.match(ingest.slice(g2, g2 + 200), /status\(409\)[\s\S]*CLIENT_INACTIVE/);
  assert.ok(g2 < ingest.indexOf("importJobs("));
});

test("isClientLocked locks inactive clients, keeps the onboarding exception for paused", () => {
  const code = src("../../Controllers/operations/ClientOperations.js");
  const body = fnBody(code, "export const isClientLocked");
  assert.match(body, /client\.status !== "active"/);
  assert.match(body, /client\.isPaused && !client\.onboardingPhase/);
  assert.ok(body.indexOf('client.status !== "active"') < body.indexOf("client.isPaused && !client.onboardingPhase"));
});
