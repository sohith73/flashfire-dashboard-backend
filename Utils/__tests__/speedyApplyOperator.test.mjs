// Operator codes: format, and which tracker entries are credited to whom.

import test from "node:test";
import assert from "node:assert/strict";
import {
  generateOperatorCode,
  normalizeOperatorCode,
  normalizeOperatorEmail,
  applicationsFromTracker,
} from "../speedyApplyOperator.js";

const ME = { email: "asha@flashfirehq" };
const entry = (over = {}) => ({ id: "e1", company: "Acme", role: "Nurse", url: "https://x.com/j", portal: "workday", source: "autofill", appliedAt: "2026-12-01T10:00:00.000Z", loggedBy: ME.email, ...over });
const log = (tracker, over = {}) => applicationsFromTracker(tracker, { clientEmail: "c@x.com", operator: ME, now: new Date("2026-12-26T00:00:00Z"), ...over });

test("codes are always 6 digits with no leading zero", () => {
  for (let i = 0; i < 2000; i++) assert.match(generateOperatorCode(), /^[1-9]\d{5}$/);
});

test("typed codes ignore spaces and dashes, nothing else", () => {
  assert.equal(normalizeOperatorCode(" 482 913 "), "482913");
  assert.equal(normalizeOperatorCode("482-913"), "482913");
  assert.equal(normalizeOperatorCode(482913), "482913");
  for (const bad of ["48291", "4829133", "48291a", "", null, undefined, { $ne: "" }]) assert.equal(normalizeOperatorCode(bad), "");
});

test("operator emails may have no .com (team accounts)", () => {
  assert.equal(normalizeOperatorEmail(" Asha@FlashfireHQ "), "asha@flashfirehq");
  for (const bad of ["asha", "a b@x", "", null, { $ne: "" }]) assert.equal(normalizeOperatorEmail(bad), "");
});

test("an application is credited to the operator who logged it", () => {
  const [a] = log([entry()]);
  assert.equal(a.operatorEmail, ME.email);
  assert.equal(a.jobTitle, "Nurse");
  assert.equal(a.appliedAt.toISOString(), "2026-12-01T10:00:00.000Z");
});

test("entries from before operator codes are left out, not guessed", () => {
  assert.deepEqual(log([entry({ loggedBy: undefined })]), []);
});

test("an entry another operator logged offline stays theirs when they are real", () => {
  const other = [entry({ loggedBy: "ravi@flashfirehq" })];
  assert.equal(log(other, { knownOperators: new Set(["ravi@flashfirehq"]) })[0].operatorEmail, "ravi@flashfirehq");
  assert.equal(log(other)[0].operatorEmail, ME.email);
});

test("bad data is cleaned: links, duplicate ids, future times", () => {
  const out = log([entry({ url: "javascript:alert(1)", appliedAt: "2030-01-01" }), entry(), entry({ id: "" }), null]);
  assert.equal(out.length, 1);
  assert.equal(out[0].url, "");
  assert.equal(out[0].appliedAt.toISOString(), "2026-12-26T00:00:00.000Z");
});
