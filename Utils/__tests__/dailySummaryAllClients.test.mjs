// The nightly tick sends the daily summary to every client, paused and
// inactive ones too, while the team's internal alert stays live-only and a
// dormant client's skip is not written to the Notifications log.
//
// Drives runReminderTick with the models patched in memory and stats, SMTP
// and the client list mocked. No Mongo, nothing sent.

import { test, mock } from "node:test";
import assert from "node:assert/strict";

const real = {
  lookup: await import("../../Schema_Models/ClientPaymentLookup.js?real"),
  stats: await import("../clientActivityStats.js?real"),
  smtp: await import("../smtpSender.js?real"),
  days: await import("../clientMailDays.js?real")
};

const CLIENTS = [
  { email: "live@x.com", name: "Live", paymentEmail: "live-pay@x.com", live: true },
  { email: "paused@x.com", name: "Paused", paymentEmail: "paused-pay@x.com", live: false },
  { email: "quiet@x.com", name: "Quiet", paymentEmail: "quiet-pay@x.com", live: false }
];
// Activity per client today: live and paused worked, quiet untouched.
const ACTIVITY = { "live@x.com": [6, 0], "paused@x.com": [0, 7], "quiet@x.com": [0, 0] };

mock.module(new URL("../../Schema_Models/ClientPaymentLookup.js", import.meta.url).href, {
  namedExports: {
    ...real.lookup,
    getAllClients: async () => CLIENTS,
    resolvePaymentEmail: async (email) => {
      const c = CLIENTS.find((x) => x.email === email);
      return { paymentEmail: c?.paymentEmail || "", matched: !!c, clientName: c?.name || "" };
    }
  }
});
mock.module(new URL("../clientActivityStats.js", import.meta.url).href, {
  namedExports: {
    ...real.stats,
    getClientActivityStats: async (email) => {
      const [addedCount, appliedCount] = ACTIVITY[email] || [0, 0];
      return { addedCount, appliedCount, isEmpty: !addedCount && !appliedCount };
    },
    getClientLifetimeStats: async () => ({ totalJobs: 100, totalApplied: 50 }),
    daysSinceLastActivity: async () => 30
  }
});
const sent = [];
mock.module(new URL("../smtpSender.js", import.meta.url).href, {
  namedExports: {
    ...real.smtp,
    isSmtpConfigured: () => true,
    sendViaSmtp: async (m) => {
      sent.push(m);
      return { ok: true, messageId: "x" };
    }
  }
});
mock.module(new URL("../clientMailDays.js", import.meta.url).href, {
  namedExports: { ...real.days, isClientMailOffDay: () => false }
});

const { ClientReminderConfig } = await import("../../Schema_Models/ClientReminderConfig.js");
const { ReminderDelivery } = await import("../../Schema_Models/ReminderDelivery.js");
const { defaultItems } = await import("../reminderItems.js");
const { runReminderTick } = await import("../../src/services/clientReminderWorker.js");

// Every client has a config with the daily summary on (default) and the
// internal no-activity alert switched on too.
const configs = CLIENTS.map((c) => ({
  clientEmail: c.email,
  clientName: c.name,
  items: defaultItems().map((i) => (i.key === "inactivity_alert" ? { ...i, enabled: true } : i)),
  history: []
}));
const logRows = [];
const historyPushes = [];
ClientReminderConfig.find = () => ({ lean: async () => configs, select: () => ({ lean: async () => configs }) });
ClientReminderConfig.bulkWrite = async () => ({ upsertedCount: 0 });
ClientReminderConfig.updateOne = async (filter, update) => {
  if (update?.$push?.history) historyPushes.push(filter.clientEmail);
  return { matchedCount: 1 };
};
ReminderDelivery.create = async (row) => {
  logRows.push(row);
  return row;
};

test("summary reaches live and paused clients with activity; quiet ones are skipped silently", async () => {
  process.env.SMTP_USER ||= "team@flashfire.test";
  // 21:45 IST on a Wednesday: both daily items are past their send time.
  const out = await runReminderTick({ now: new Date("2026-12-09T16:15:00Z") });

  const summaries = sent.filter((m) => /^Daily update/.test(m.subject));
  assert.deepEqual(summaries.map((m) => m.to).sort(), ["live-pay@x.com", "paused-pay@x.com"]);
  assert.match(summaries.find((m) => m.to === "paused-pay@x.com").subject, /^Daily update: 7 applications sent/);
  assert.match(summaries.find((m) => m.to === "live-pay@x.com").subject, /^Daily update: 6 new roles added \(/);

  // The internal alert only ever runs for live clients.
  const alerts = sent.filter((m) => /^\[Internal\]/.test(m.subject));
  assert.ok(alerts.length >= 1);
  assert.ok(alerts.every((m) => /live@x\.com/.test(m.subject)), alerts.map((m) => m.subject).join(" | "));

  // The quiet client's skip is not in either log.
  assert.equal(logRows.some((r) => r.clientEmail === "quiet@x.com"), false);
  assert.equal(historyPushes.includes("quiet@x.com"), false);
  // The two sends are logged.
  assert.ok(logRows.some((r) => r.clientEmail === "paused@x.com" && r.status === "sent"));
  assert.ok(out.sent >= 2);
});
