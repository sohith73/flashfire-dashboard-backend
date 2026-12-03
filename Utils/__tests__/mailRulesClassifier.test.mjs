// Rules classifier: the three real mails that reached the ops Discord channel
// on 2026-09-10 as "Offer" / "Interview", the ordering that now stops them,
// and the regression set that proves real invites still get through.
//
// Pure module, no network, no Mongo.

import { test } from "node:test";
import assert from "node:assert/strict";

const { classifyMailByRules } = await import("../mailRulesClassifier.js");
const { GENUINE_FIXTURES } = await import("../../src/services/mailRegexLearner.js");

const classify = (from, subject, body) =>
  classifyMailByRules({ from, subject, bodyText: body, snippet: body.slice(0, 120) });

// ── the incident ──────────────────────────────────────────────────────────

test("Reddit jobs digest is a newsletter, not an offer", () => {
  const c = classify(
    "Reddit <noreply@redditmail.com>",
    "13 High-Paying Remote Jobs Open to Beginners ($83,000+) | WFH.team",
    "r/remotework: 13 High-Paying Remote Jobs Open to Beginners. Some companies even extend a job offer after a short call. Unsubscribe."
  );
  assert.equal(c.category, "newsletter");
  assert.equal(c.priority, "low");
});

test("Workday candidate-account reminder is application housekeeping, not an offer", () => {
  const c = classify(
    "Workday <kbr@myworkday.com>",
    "REMINDER: KBR Candidate Account Home Creation",
    "Welcome aboard! To complete your candidate profile, please create your Candidate Home account. This is the next step in your application process. Your offer of employment, if extended, will be visible here."
  );
  assert.equal(c.category, "job-application");
});

test("Bloomberg thank-you-for-applying is an acknowledgement, not an interview", () => {
  const c = classify(
    "Bloomberg Recruiting <blprecruiting@recruiting.bloomberg.com>",
    "Bloomberg- Thank you for your Application (Senior Data Management Professional - 10052626)",
    "Thank you for applying to Bloomberg. We have received your application. If you are selected to move forward, we will contact you about the next step in the process."
  );
  assert.equal(c.category, "job-application");
});

// ── ordering rules ────────────────────────────────────────────────────────

test("job-board senders are job alerts whatever the body says", () => {
  for (const from of ["jobs-noreply@linkedin.com", "alerts@indeed.com", "noreply@jobright.ai", "hello@mail.ziprecruiter.com"]) {
    const c = classify(from, "Interview invitation inside", "We would like to invite you to an interview. Pleased to offer you a role.");
    assert.equal(c.category, "job-alert", from);
  }
});

test("an ack subject loses to a milestone phrase in the same subject", () => {
  const c = classify(
    "talent@acme.com",
    "Thank you for your application - schedule your interview",
    "Please pick a slot for your phone screen."
  );
  assert.equal(c.category, "interview");
  assert.equal(c.priority, "high");
});

test("weak phrases alone in the body do not make a milestone", () => {
  const nextStep = classify("hr@acme.com", "Update on your application", "We will be in touch about the next step. Thanks for your patience.");
  assert.equal(nextStep.category, "job-application");
  const yourOffer = classify("promo@shop.example", "Weekend deals", "Your offer expires tonight. Welcome aboard the savings train.");
  assert.equal(yourOffer.category, "other");
  const assignment = classify("teacher@school.example", "Week 3", "Your assignment is due Friday.");
  assert.equal(assignment.category, "other");
});

test("weak phrases in the SUBJECT still count", () => {
  const c = classify("hr@acme.com", "Next round: onsite with the team", "Details below.");
  assert.equal(c.category, "interview");
  assert.equal(c.priority, "high");
});

test("strong phrase in the body still makes a medium-priority milestone", () => {
  const c = classify("hr@acme.com", "Update on your application", "Good news - we would like to schedule an interview with you this week.");
  assert.equal(c.category, "interview");
  assert.equal(c.priority, "medium");
  const offer = classify("hr@acme.com", "Great news", "We are pleased to extend a formal offer for the Senior Engineer position.");
  assert.equal(offer.category, "offer");
  assert.equal(offer.priority, "medium");
});

test("a rejection still beats everything", () => {
  const c = classify("hr@acme.com", "Your interview with Acme", "Thank you for interviewing. Unfortunately, we have decided to move forward with other candidates.");
  assert.equal(c.category, "rejection");
});

// ── regression: the canonical genuine mails stay positive ─────────────────

test("every GENUINE_FIXTURE still classifies as a milestone", () => {
  for (const f of GENUINE_FIXTURES) {
    const c = classify(f.from, f.subject, f.body);
    assert.ok(["interview", "assessment", "offer"].includes(c.category), `${f.subject} → ${c.category}`);
  }
});

test("ATS no-reply senders are not treated as newsletters when the subject is a real invite", () => {
  const c = classify("no-reply@codility.com", "Grant Street Group invites you to complete a Codility assessment", "The assessment expires in 5 days.");
  assert.equal(c.category, "assessment");
  const cal = classify("notifications@calendly.com", "Interview confirmed: Thursday 2 PM ET", "Your interview with Hooli has been scheduled.");
  assert.equal(cal.category, "interview");
});

// ── German rejections (Dec 2026: a German-market client's all fell through) ──

const GERMAN_REJECTIONS = [
  ["Ihre Bewerbung als Projektmanager", "Sehr geehrter Herr Naveen, leider müssen wir Ihnen mitteilen, dass wir uns für einen anderen Kandidaten entschieden haben."],
  ["Rückmeldung zur Bewerbung KB Marketing", "Hallo Naveen, leider müssen wir dir mitteilen, dass wir deine Bewerbung aktuell nicht weiter berücksichtigen können."],
  ["Absage zu Ihrer Bewerbung", "Sehr geehrter Herr Naveen, vielen Dank für Ihr Interesse."],
  ["Ihre Bewerbung", "Nach sorgfältiger Prüfung können wir Ihre Bewerbung leider nicht berücksichtigen."],
  ["Ihre Bewerbung", "Leider können wir Ihnen keine positive Rückmeldung geben."],
  ["Ihre Bewerbung", "Leider sind Sie nicht in die engere Auswahl gekommen."],
  ["Ihre Bewerbung", "Die Stelle wurde zwischenzeitlich anderweitig besetzt."],
  ["Ihre Bewerbung", "Wir haben uns nach reiflicher Überlegung gegen Ihre Bewerbung entschieden."],
  ["Ihre Bewerbung", "Wir haben uns für andere Bewerber entschieden, deren Profil besser passt."],
  ["Ihre Bewerbung", "Wir haben uns zugunsten einer anderen Kandidatin entschieden."],
  ["Deine Bewerbung", "Leider mussten wir uns gegen eine weitere Berücksichtigung deiner Bewerbung entscheiden."],
  ["Ihre Bewerbung", "Leider muessen wir Ihnen mitteilen, dass es diesmal nicht geklappt hat."],
  // Decomposed umlaut (u + combining diaeresis), as some mailers send it.
  ["Ihre Bewerbung", "Leider müssen wir Ihnen mitteilen, dass wir anders entschieden haben."]
];

test("German rejections are rejections", () => {
  for (const [subject, body] of GERMAN_REJECTIONS) {
    assert.equal(classify("Recruiting <jobs@acme.de>", subject, body).category, "rejection", `${subject} | ${body}`);
  }
});

test("German acknowledgements, invites and reschedules are not rejections", () => {
  const cases = [
    ["Ihre Bewerbung bei Acme", "Vielen Dank für Ihre Bewerbung, wir melden uns in Kürze bei Ihnen."],
    ["Eingangsbestätigung", "Vielen Dank für Ihre Bewerbung. Sollten wir Ihre Bewerbung nicht berücksichtigen können, werden Ihre Daten nach sechs Monaten gelöscht."],
    ["Eingangsbestätigung", "Sollten Sie nicht in die engere Auswahl kommen, informieren wir Sie per E-Mail."],
    ["Eingangsbestätigung", "Sollten Sie innerhalb von vier Wochen keine positive Rückmeldung erhalten, ist die Stelle vergeben."],
    ["Eingangsbestätigung", "Bewerbungen per Post können nicht berücksichtigt werden. Sie erhalten eine Zusage oder Absage innerhalb von vier Wochen."],
    ["Einladung zum Vorstellungsgespräch", "Wir möchten Sie gerne zu einem Vorstellungsgespräch einladen."],
    ["Ihr Interview", "Leider müssen wir den Termin verschieben. Passt Ihnen Donnerstag um 10 Uhr?"],
    ["Absage Termin Vorstellungsgespräch", "Leider müssen wir den Termin absagen, wir melden uns mit einem neuen Vorschlag."]
  ];
  for (const [subject, body] of cases) {
    assert.notEqual(classify("Recruiting <jobs@acme.de>", subject, body).category, "rejection", `${subject} | ${body}`);
  }
  assert.equal(classify("Recruiting <jobs@acme.de>", "Ihr Interview", "Leider müssen wir den Termin verschieben. Passt Ihnen Donnerstag?").category, "interview");
});
