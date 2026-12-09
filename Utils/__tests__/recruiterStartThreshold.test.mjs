// Recruiter cold email starts at 5 applications and a connected mailbox, not
// at 200. Source checks only: no Mongo, nothing sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const GMAIL = readFileSync(new URL("../../Controllers/GmailRouter.js", import.meta.url), "utf8");
const fnBody = (signature) => {
  const start = GMAIL.indexOf(signature);
  assert.ok(start >= 0, `missing: ${signature}`);
  const rest = GMAIL.slice(start + signature.length);
  const next = rest.search(/\n(?:export |async function |function |router\.)/);
  return next === -1 ? rest : rest.slice(0, next);
};

test("the threshold is 5 applications", () => {
  assert.match(GMAIL, /const EXECUTIVE_AUTOMATION_THRESHOLD = 5;/);
});

test("only applied, interviewing and offer cards count as applications", () => {
  const m = GMAIL.match(/const PIPELINE_STATUS_RE = (\/.*\/i);/);
  assert.ok(m);
  const re = eval(m[1]);
  for (const s of ["applied by Sonali", "Applied", "interviewing by user", "offer by Jyoti"]) assert.equal(re.test(s), true, s);
  for (const s of ["saved", "deleted by user", "removed by AI", "rejected by mail"]) assert.equal(re.test(s), false, s);
});

test("the template pre-pass waits for a connected mailbox before spending a GPT call", () => {
  const body = fnBody("async function runAiTemplatePrePass(");
  const mailbox = body.indexOf("ownerHasMailbox(email)");
  assert.ok(mailbox > 0, "pre-pass has no mailbox check");
  assert.ok(mailbox < body.indexOf("ensureAiTemplateForOwner("));
  assert.match(body, /count < EXECUTIVE_AUTOMATION_THRESHOLD\) continue;/);
});

test("the nightly job builds templates before it sends, so the first batch goes the same night", () => {
  const body = fnBody("export async function runRecruiterAutomationDailyJob()");
  assert.ok(body.indexOf("runAiTemplatePrePass(") < body.indexOf("RecruiterEmailAutomation.find("));
});

test("config/get reports the threshold in both shapes", () => {
  const body = fnBody('router.post("/automation/config/get"');
  assert.match(body, /return res\.json\(\{ config: null, applicationThreshold: EXECUTIVE_AUTOMATION_THRESHOLD \}\)/);
  assert.match(body, /res\.json\(\{\n\s+applicationThreshold: EXECUTIVE_AUTOMATION_THRESHOLD,/);
});
