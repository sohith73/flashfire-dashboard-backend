// One hiring outcome, however many mails it produces. These rules are shared
// with clients-tracking; a change here must be made there too.

import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeCompany,
  normalizeDisplayName,
  employerFromSenderEmail,
  employerFromAtsLocalPart,
  employerKey,
  registrableDomain,
  normalizeJobTitle,
  normalizeSubject,
  outcomeKey,
  findDuplicateOutcome,
  predatesFirstJob,
  countDistinctOutcomes,
  DUPLICATE_WINDOW_DAYS
} from "../mailOutcomeKey.js";

const DAY = 24 * 60 * 60 * 1000;
const at = (iso) => new Date(iso);

test("company names lose punctuation and legal suffixes", () => {
  assert.equal(normalizeCompany("Acme, Inc."), "acme");
  assert.equal(normalizeCompany("The Coca-Cola Company"), "cocacola");
  assert.equal(normalizeCompany("Axion Ray LLC"), "axionray");
  assert.equal(normalizeCompany("AxionRay"), "axionray");
  assert.equal(normalizeCompany("Palantir Technologies"), "palantir");
  assert.equal(normalizeCompany("Foo Corp"), "foo");
  assert.equal(normalizeCompany("Bar Corporation Ltd"), "bar");
  assert.equal(normalizeCompany("Société Générale"), "societegenerale");
  assert.equal(normalizeCompany("The Company"), "");
  assert.equal(normalizeCompany(""), "");
});

test("display names lose recruiting noise", () => {
  assert.equal(normalizeDisplayName("Accenture Recruiting"), "accenture");
  assert.equal(normalizeDisplayName("Exelixis Talent Acquisition Team"), "exelixis");
  assert.equal(normalizeDisplayName("NVIDIA HR"), "nvidia");
  assert.equal(normalizeDisplayName("Snowflake Hiring Team"), "snowflake");
  assert.equal(normalizeDisplayName("Acme Careers via LinkedIn"), "acmelinkedin");
  assert.equal(normalizeDisplayName("no-reply"), "");
  assert.equal(normalizeDisplayName("Jobs Notifications"), "");
  assert.equal(normalizeDisplayName("Tatiania Rasic (cw)"), "tatianiarasic");
  assert.equal(normalizeDisplayName("adam.hall@illumio.com"), "", "an address is not a name");
});

test("registrable domains", () => {
  assert.equal(registrableDomain("axionray.com"), "axionray.com");
  assert.equal(registrableDomain("mail.accenture.com"), "accenture.com");
  assert.equal(registrableDomain("careers.acme.co.uk"), "acme.co.uk");
  assert.equal(registrableDomain("talentacquisition.experian.com"), "experian.com");
});

test("sender domains name the employer unless ATS or free mail", () => {
  assert.equal(employerFromSenderEmail("samuel.lim@axionray.com"), "axionray");
  assert.equal(employerFromSenderEmail("donotreply@talentacquisition.experian.com"), "experian");
  assert.equal(employerFromSenderEmail("hr@acme.co.uk"), "acme");
  // ATS subdomain: the label left of the ATS host.
  assert.equal(employerFromSenderEmail("recruiting@accenture.paradox.ai"), "accenture");
  assert.equal(employerFromSenderEmail("x@mail.accenture.paradox.ai"), "accenture");
  // Bare ATS host, or ATS infrastructure subdomains: no employer.
  assert.equal(employerFromSenderEmail("no-reply@ashbyhq.com"), "");
  assert.equal(employerFromSenderEmail("nvidia@myworkday.com"), "");
  assert.equal(employerFromSenderEmail("no-reply@us.greenhouse-mail.io"), "");
  assert.equal(employerFromSenderEmail("mail@ats.rippling.com"), "");
  assert.equal(employerFromSenderEmail("x@wd5.myworkday.com"), "");
  assert.equal(employerFromSenderEmail("support@hackerrankforwork.com"), "");
  assert.equal(employerFromSenderEmail("jobs-noreply@linkedin.com"), "");
  // Free mail.
  assert.equal(employerFromSenderEmail("someone@gmail.com"), "");
  assert.equal(employerFromSenderEmail("someone@outlook.com"), "");
  assert.equal(employerFromSenderEmail(""), "");
});

test("employer key: company, then domain, then display name, then thread, then message", () => {
  assert.deepEqual(employerKey({ verifyCompany: "Accenture LLP", from: "x <a@b.paradox.ai>" }), { key: "accenturellp", source: "company" });
  assert.deepEqual(employerKey({ verifyCompany: "Accenture", from: "Recruiting <recruiting@accenture.paradox.ai>" }), { key: "accenture", source: "company" });
  assert.deepEqual(employerKey({ from: "Samuel Lim <samuel.lim@axionray.com>" }), { key: "axionray", source: "domain" });
  assert.deepEqual(employerKey({ from: "Recruiting <recruiting@accenture.paradox.ai>" }), { key: "accenture", source: "domain" });
  assert.equal(employerKey({ from: '"JPMorgan Chase & Co. Human Resources" <eino.fa.sender@workflow.mail.us2.cloud.oracle.com>' }).key, "jpmorganchase");
  assert.equal(employerKey({ from: "WorkdaySystem_DoNotReply <thomsonreuters@myworkday.com>" }).key, "thomsonreuters");
  assert.deepEqual(employerKey({ from: "Illumio Hiring Team <no-reply@ashbyhq.com>" }), { key: "illumio", source: "name" });
  assert.deepEqual(employerKey({ from: "NVIDIA HR <nvidia@myworkday.com>" }), { key: "nvidia", source: "name" });
  assert.deepEqual(employerKey({ from: "walmart@myworkday.com", threadId: "t1", messageId: "m1" }), { key: "walmart", source: "local" });
  assert.deepEqual(employerKey({ from: "no-reply@ashbyhq.com", threadId: "t1", messageId: "m1" }), { key: "thread:t1", source: "thread" });
  // A display name still wins over the local part.
  assert.deepEqual(employerKey({ from: "NVIDIA HR <nvidia@myworkday.com>" }), { key: "nvidia", source: "name" });
  assert.deepEqual(employerKey({ from: "noreply@greenhouse.io", messageId: "m1" }), { key: "message:m1", source: "message" });
  // fromEmail wins over a malformed header.
  assert.deepEqual(employerKey({ from: "Jane", fromEmail: "jane@acme.com" }), { key: "acme", source: "domain" });
  // The verifier's company and the sender domain agree on the same key.
  assert.equal(employerKey({ verifyCompany: "Axion Ray Inc" }).key, employerKey({ from: "s <s@axionray.com>" }).key);
});

test("titles and subjects normalize for rejection keys", () => {
  assert.equal(normalizeJobTitle("Senior Data Engineer (R12345)"), "senior data engineer");
  assert.equal(normalizeJobTitle("Software Engineer II - JR2018424"), "software engineer ii");
  assert.equal(normalizeJobTitle("  Data   Analyst!! "), "data analyst");
  assert.equal(normalizeSubject("RE: Fwd: Your application #4411 - Data Engineer!"), "your application data engineer");
  assert.equal(normalizeSubject("Re: Update on your application (Req 2026-0912)"), "update on your application");
  assert.equal(normalizeSubject("Your application for R46524"), "your application for");
  assert.equal(normalizeSubject("FW: Thanks from Acme"), normalizeSubject("Thanks from Acme"));
});

test("outcome keys: milestones per employer and category, rejections per title or subject", () => {
  const base = { ownerEmail: "C@x.com", from: "Samuel Lim <samuel.lim@axionray.com>" };
  assert.equal(outcomeKey({ ...base, clientNotifyCategory: "interview" }), "c@x.com|axionray|interview");
  assert.equal(outcomeKey({ ...base, category: "assessment" }), "c@x.com|axionray|assessment");
  assert.equal(outcomeKey({ ...base, category: "job-alert" }), "", "not an outcome");
  assert.equal(
    outcomeKey({ ownerEmail: "c@x.com", category: "rejection", verifyCompany: "Acme", verifyJobTitle: "Data Engineer (R1234)" }),
    "c@x.com|acme|rejection|title:data engineer"
  );
  assert.equal(
    outcomeKey({ ownerEmail: "c@x.com", category: "rejection", verifyCompany: "Acme", subject: "Re: Your application 123" }),
    "c@x.com|acme|rejection|subject:your application"
  );
  // The client is the dashboard owner; a second mailbox of the same client groups with the first.
  assert.equal(
    outcomeKey({ ownerEmail: "c@x.com", gmailEmail: "other@gmail.com", category: "interview", from: "a <a@acme.com>" }),
    outcomeKey({ ownerEmail: "c@x.com", gmailEmail: "c@x.com", category: "interview", from: "b <b@acme.com>" })
  );
});

// ─── The notify-time dedupe decision ─────────────────────────────────

const axion = (id, iso, extra = {}) => ({
  _id: id,
  ownerEmail: "c@x.com",
  from: "Samuel Lim <samuel.lim@axionray.com>",
  date: at(iso),
  category: "interview",
  clientNotifyCategory: "interview",
  ...extra
});

test("a reminder for an interview already emailed is a duplicate", () => {
  const invite = axion("a", "2026-11-01T10:00:00Z", { clientNotifiedAt: at("2026-11-01T10:05:00Z"), discordPostedAt: at("2026-11-01T10:05:00Z") });
  const reminder = axion("b", "2026-11-03T10:00:00Z");
  const client = findDuplicateOutcome(reminder, [invite, reminder], { channel: "client" });
  assert.deepEqual(client, { duplicate: true, key: "c@x.com|axionray|interview", of: "a" });
  assert.equal(findDuplicateOutcome(reminder, [invite], { channel: "ops" }).duplicate, true);
});

test("the first mail of an outcome is never a duplicate, even of itself", () => {
  const invite = axion("a", "2026-11-01T10:00:00Z", { clientNotifiedAt: at("2026-11-01T10:05:00Z") });
  assert.equal(findDuplicateOutcome(invite, [invite], { channel: "client" }).duplicate, false);
  assert.equal(findDuplicateOutcome(axion("a2", "2026-11-01T10:00:00Z"), [], { channel: "client" }).duplicate, false);
});

test("an earlier mail that was NOT delivered does not block the next one", () => {
  const failed = axion("a", "2026-11-01T10:00:00Z", { clientNotifiedAt: null, clientNotifySkippedReason: "no_payment_email" });
  const next = axion("b", "2026-11-02T10:00:00Z");
  assert.equal(findDuplicateOutcome(next, [failed], { channel: "client" }).duplicate, false);
  // Delivery is per channel: posted to Discord but not emailed still allows the email.
  const postedOnly = axion("c", "2026-11-01T10:00:00Z", { discordPostedAt: at("2026-11-01T10:01:00Z") });
  assert.equal(findDuplicateOutcome(next, [postedOnly], { channel: "client" }).duplicate, false);
  assert.equal(findDuplicateOutcome(next, [postedOnly], { channel: "ops" }).duplicate, true);
});

test("after the window a new round from the same employer counts again", () => {
  const first = axion("a", "2026-11-01T10:00:00Z", { clientNotifiedAt: at("2026-11-01T10:05:00Z") });
  const inside = axion("b", new Date(at("2026-11-01T10:00:00Z").getTime() + DUPLICATE_WINDOW_DAYS * DAY).toISOString());
  const outside = axion("c", new Date(at("2026-11-01T10:00:00Z").getTime() + DUPLICATE_WINDOW_DAYS * DAY + 60_000).toISOString());
  assert.equal(findDuplicateOutcome(inside, [first], { channel: "client" }).duplicate, true);
  assert.equal(findDuplicateOutcome(outside, [first], { channel: "client" }).duplicate, false);
});

test("a retried OLDER mail is a duplicate of a newer one already sent", () => {
  const older = axion("a", "2026-11-01T10:00:00Z");
  const newerSent = axion("b", "2026-11-02T10:00:00Z", { clientNotifiedAt: at("2026-11-02T10:01:00Z") });
  assert.equal(findDuplicateOutcome(older, [newerSent], { channel: "client" }).duplicate, true);
});

test("a different category, employer or client is a different outcome", () => {
  const sent = axion("a", "2026-11-01T10:00:00Z", { clientNotifiedAt: at("2026-11-01T10:05:00Z"), discordPostedAt: at("2026-11-01T10:05:00Z") });
  const offer = axion("b", "2026-11-02T10:00:00Z", { category: "offer", clientNotifyCategory: "offer" });
  const other = axion("c", "2026-11-02T10:00:00Z", { from: "Jane <jane@illumio.com>" });
  const otherClient = axion("d", "2026-11-02T10:00:00Z", { ownerEmail: "z@x.com" });
  for (const d of [offer, other, otherClient]) {
    assert.equal(findDuplicateOutcome(d, [sent], { channel: "client" }).duplicate, false, d._id);
    assert.equal(findDuplicateOutcome(d, [sent], { channel: "ops" }).duplicate, false, d._id);
  }
});

test("ops: an unverifiable digest is keyed on its rules category", () => {
  const posted = axion("a", "2026-11-01T10:00:00Z", { clientNotifyCategory: "", discordPostedAt: at("2026-11-01T10:01:00Z") });
  const verified = axion("b", "2026-11-02T10:00:00Z");
  assert.equal(findDuplicateOutcome(verified, [posted], { channel: "ops" }).duplicate, true);
  // The client channel only counts what the client was actually emailed.
  assert.equal(findDuplicateOutcome(verified, [posted], { channel: "client" }).duplicate, false);
});

test("rejections and non-outcomes never go through the notify dedupe", () => {
  const rej = { _id: "r", ownerEmail: "c@x.com", category: "rejection", verifyCompany: "Acme", date: at("2026-11-02T10:00:00Z") };
  const sent = { ...rej, _id: "s", discordPostedAt: at("2026-11-01T10:00:00Z") };
  assert.equal(findDuplicateOutcome(rej, [sent], { channel: "ops" }).duplicate, false);
});

test("a mail with no date never blocks and is never blocked", () => {
  const sent = axion("a", "2026-11-01T10:00:00Z", { clientNotifiedAt: at("2026-11-01T10:05:00Z") });
  assert.equal(findDuplicateOutcome({ ...axion("b", "2026-11-02T10:00:00Z"), date: null }, [sent], { channel: "client" }).duplicate, false);
  assert.equal(findDuplicateOutcome(axion("c", "2026-11-02T10:00:00Z"), [{ ...sent, date: null }], { channel: "client" }).duplicate, false);
});

// ─── Counting ────────────────────────────────────────────────────────

test("rule 4: rejections dated before the first job are ignored; unknown dates are kept", () => {
  assert.equal(predatesFirstJob({ date: at("2026-09-01T00:00:00Z") }, at("2026-09-10T00:00:00Z")), true);
  assert.equal(predatesFirstJob({ date: at("2026-09-11T00:00:00Z") }, at("2026-09-10T00:00:00Z")), false);
  assert.equal(predatesFirstJob({ date: at("2026-09-01T00:00:00Z") }, null), false);
  assert.equal(predatesFirstJob({ date: null }, at("2026-09-10T00:00:00Z")), false);
});

test("counts distinct outcomes, not mails", () => {
  const first = at("2026-11-01T00:00:00Z");
  const digests = [
    // Axion: invite, updated invite and two reminders = one interview.
    axion("1", "2026-11-03T10:00:00Z"),
    axion("2", "2026-11-03T11:00:00Z"),
    axion("3", "2026-11-04T10:00:00Z"),
    axion("4", "2026-11-05T10:00:00Z"),
    // Accenture via Paradox, with and without the verifier company.
    { _id: "5", ownerEmail: "c@x.com", category: "assessment", from: "recruiting@accenture.paradox.ai", date: at("2026-11-03T10:00:00Z") },
    { _id: "6", ownerEmail: "c@x.com", category: "assessment", from: "recruiting@accenture.paradox.ai", date: at("2026-11-04T10:00:00Z") },
    // The same rejection sent twice, and a second role at the same employer.
    { _id: "7", ownerEmail: "c@x.com", category: "rejection", verifyCompany: "Acme", verifyJobTitle: "Data Engineer", date: at("2026-11-03T10:00:00Z") },
    { _id: "8", ownerEmail: "c@x.com", category: "rejection", verifyCompany: "Acme Inc", verifyJobTitle: "Data Engineer (R123)", date: at("2026-11-04T10:00:00Z") },
    { _id: "9", ownerEmail: "c@x.com", category: "rejection", verifyCompany: "Acme", verifyJobTitle: "ML Engineer", date: at("2026-11-04T10:00:00Z") },
    // A rejection from before the client's first Flashfire job.
    { _id: "10", ownerEmail: "c@x.com", category: "rejection", verifyCompany: "Old Co", subject: "Your application", date: at("2026-10-01T10:00:00Z") },
    // Not an outcome.
    { _id: "11", ownerEmail: "c@x.com", category: "job-alert", from: "a@b.com", date: at("2026-11-04T10:00:00Z") }
  ];
  const r = countDistinctOutcomes(digests, { firstJobAt: new Map([["c@x.com", first]]) });
  assert.equal(r.total, 4);
  assert.deepEqual(r.byCategory, { interview: 1, assessment: 1, rejection: 2 });
  // Without a first-job date nothing is dropped.
  assert.equal(countDistinctOutcomes(digests).byCategory.rejection, 3);
});

test("digests with nothing to group on stay separate", () => {
  const r = countDistinctOutcomes([
    { _id: "a", ownerEmail: "c@x.com", clientNotifyCategory: "interview" },
    { _id: "b", ownerEmail: "c@x.com", clientNotifyCategory: "interview" }
  ]);
  assert.equal(r.total, 2);
});

test("ATS local part names the employer unless it is generic", () => {
  assert.equal(employerFromAtsLocalPart("walmart@myworkday.com"), "walmart");
  assert.equal(employerFromAtsLocalPart("Acme-Corp@greenhouse-mail.io"), "acme");
  assert.equal(employerFromAtsLocalPart("walmart@wd5.myworkday.com"), "walmart", "ATS subdomain host");
  for (const g of ["noreply", "no-reply", "donotreply", "do-not-reply", "notifications", "notification", "careers", "jobs", "recruiting", "recruitment", "talent", "hr", "hiring", "info", "mail", "team", "support", "No_Reply", "do.not.reply"]) {
    assert.equal(employerFromAtsLocalPart(`${g}@myworkday.com`), "", g);
  }
  // Only ATS senders: an employer's own domain or free mail never uses the local part.
  assert.equal(employerFromAtsLocalPart("walmart@gmail.com"), "");
  assert.equal(employerFromAtsLocalPart("samuel.lim@axionray.com"), "");
  assert.equal(employerFromAtsLocalPart(""), "");
  // No display name, ATS sender with a generic local part: falls through to the thread.
  assert.deepEqual(employerKey({ from: "support@hackerrankforwork.com", threadId: "t9" }), { key: "thread:t9", source: "thread" });
});
