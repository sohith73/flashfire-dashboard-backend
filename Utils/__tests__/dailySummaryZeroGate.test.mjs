// "Daily update: 0 new roles added" must never leave the building.
//
// On 14 Sept 2026 a client received exactly that. The item is activityGated,
// but the gate asked "was anything added OR applied today?" while the mail
// prints one figure: roles added. A day with zero added and some applications
// therefore passed the gate and mailed a headline of 0.
//
// Since 2026-12-11 the summary sends when EITHER figure reaches 5 (5 roles
// added or 5 applications), and the mail prints only the non-zero figures, so
// a day with 0 added and 12 applied reads "12 applications sent".
//
// Properties locked down here:
//   1. below 5 on both figures = no send; nothing at all = "nothing_added"
//   2. no zero figure is ever printed in the subject
//   3. no override. 'nothing_added' is absent from FORCEABLE_REASONS, so the
//      Send-anyway button in Operations cannot push it out either.
//
// Pure functions only. No Mongo, no network.

import assert from "node:assert/strict";
import test from "node:test";

const { defaultItemConfig, reminderItemMeta } = await import("../reminderItems.js");
const { decideDelivery, FORCEABLE_REASONS } = await import("../../src/services/clientReminderWorker.js");
const { renderReminderEmail } = await import("../reminderTemplates.js");

const META = reminderItemMeta("daily_summary");
const ITEM = defaultItemConfig("daily_summary");
const LIFETIME = { totalJobs: 412, totalApplied: 337 };

const stats = (addedCount, appliedCount) => ({
  addedCount,
  appliedCount,
  isEmpty: addedCount === 0 && appliedCount === 0
});

const decide = (st) => decideDelivery({ meta: META, item: ITEM, stats: st, lifetime: LIFETIME });

test("the catalogue gates the daily summary on either figure and sends to every client", () => {
  assert.equal(META.activityGated, true);
  assert.equal(META.gateOn, "either");
  assert.equal(META.allClients, true);
  assert.equal(reminderItemMeta("inactivity_alert").allClients, undefined, "the internal alert stays live-clients-only");
});

test("zero roles added but 12 applied sends, and the mail never prints the zero", () => {
  const d = decide(stats(0, 12));
  assert.equal(d.shouldSend, true);
  const mail = renderReminderEmail({
    kind: "daily_summary",
    client: { name: "Asha", email: "asha@x.com" },
    stats: stats(0, 12),
    lifetime: LIFETIME,
    period: { label: "10 Dec", from: new Date("2026-12-09T18:30:00Z"), to: new Date("2026-12-10T18:29:59Z") }
  });
  assert.match(mail.subject, /^Daily update: 12 applications sent \(/);
  assert.doesNotMatch(mail.subject, /\b0 /);
  assert.doesNotMatch(mail.text, /New roles added/);
});

test("both figures show when both are non-zero", () => {
  const mail = renderReminderEmail({
    kind: "daily_summary",
    client: { name: "Asha", email: "asha@x.com" },
    stats: stats(9, 3),
    lifetime: LIFETIME,
    period: { label: "10 Dec", from: new Date("2026-12-09T18:30:00Z"), to: new Date("2026-12-10T18:29:59Z") }
  });
  assert.match(mail.subject, /^Daily update: 9 new roles added, 3 applications sent \(/);
  assert.match(mail.text, /New roles added: 9/);
  assert.match(mail.text, /Applications sent: 3/);
});

test("a completely empty day is also a skip", () => {
  const d = decide(stats(0, 0));
  assert.equal(d.shouldSend, false);
  assert.equal(d.reason, "nothing_added");
});

test("a broken stats read cannot turn into a zero-count mail", () => {
  // getClientActivityStats returns a zeroed shape on a DB failure. It must
  // land on silence, not on "0 new roles added".
  for (const st of [{}, { addedCount: null, isEmpty: true }, { addedCount: "", appliedCount: 3 }]) {
    assert.equal(decide(st).shouldSend, false, JSON.stringify(st));
  }
});

test("below 5 on both figures is a skip; 5 on either sends", () => {
  for (const [a, p] of [[1, 0], [4, 4], [0, 4], [4, 1]]) {
    const d = decide(stats(a, p));
    assert.equal(d.shouldSend, false, `${a} added / ${p} applied`);
    assert.equal(d.reason, "below_minimum");
    assert.deepEqual(d.extra, { added: a, applied: p, minAdded: 5, minApplied: 5 });
  }
  for (const [a, p] of [[5, 0], [0, 5], [4, 20], [20, 4], [5, 5], [30, 12]]) {
    assert.equal(decide(stats(a, p)).reason, "ok", `${a} added / ${p} applied`);
  }
});

test("below_minimum can never be forced through", () => {
  assert.equal(FORCEABLE_REASONS.has("below_minimum"), false);
});

test("nothing_added can never be forced through", () => {
  assert.equal(FORCEABLE_REASONS.has("nothing_added"), false);
  // The neighbouring reasons are still overridable - this change must not have
  // quietly taken the operator's escape hatch away from the other items.
  assert.equal(FORCEABLE_REASONS.has("no_activity"), true);
  assert.equal(FORCEABLE_REASONS.has("client_is_active"), true);
});

test("the internal inactivity alert is untouched by the new gate", () => {
  const meta = reminderItemMeta("inactivity_alert");
  const item = defaultItemConfig("inactivity_alert");
  assert.equal(meta.gateOn, undefined, "only the daily summary opts into the stricter gate");
  // It fires BECAUSE there is no activity; a zero day must still alert.
  const d = decideDelivery({ meta, item, stats: stats(0, 0), lifetime: LIFETIME, inactivityDays: 3, daysIdle: 5 });
  assert.equal(d.shouldSend, true);
});
