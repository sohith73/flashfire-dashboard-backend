// One client email per hiring OUTCOME, not per mail.
//
// Real data, Nov 2026: one interview produced an invite, an updated invite and
// reminders, and the client was emailed for every one of them. This runs the
// real notifyClientForDigest against an in-memory digest store and checks that
// only the first mail of an outcome is sent, the rest are recorded as
// "duplicate-outcome", and a new round after 14 days is sent again.
//
// mock.module needs --experimental-test-module-mocks (npm test passes it).

import test, { mock } from "node:test";
import assert from "node:assert/strict";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// ─── In-memory maildigests ───────────────────────────────────────────
const store = new Map();
const queries = [];
let failFind = false;

const get = (doc, path) => path.split(".").reduce((v, k) => (v == null ? v : v[k]), doc);
function matches(doc, q) {
  for (const [k, cond] of Object.entries(q)) {
    const v = get(doc, k);
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("$ne" in cond && (cond.$ne === null ? v == null : String(v) === String(cond.$ne))) return false;
      if ("$gte" in cond && !(v >= cond.$gte)) return false;
      if ("$lte" in cond && !(v <= cond.$lte)) return false;
      if ("$lt" in cond && !(v < cond.$lt)) return false;
      if ("$nin" in cond && cond.$nin.includes(v ?? "")) return false;
      continue;
    }
    if (cond === null ? v != null : v !== cond) return false;
  }
  return true;
}
const chain = (rows) => {
  const c = { select: () => c, sort: () => c, limit: () => c, lean: () => c, then: (ok, err) => Promise.resolve(rows()).then(ok, err) };
  return c;
};

mock.module("../../Schema_Models/MailDigest.js", {
  namedExports: {
    MailDigest: {
      find: (q) => {
        queries.push(q);
        if (failFind) throw new Error("mongo down");
        return chain(() => [...store.values()].filter((d) => matches(d, q)).map((d) => ({ ...d })));
      },
      updateOne: async (filter, update) => {
        const { _id, ...guard } = filter;
        const doc = store.get(String(_id));
        if (!doc || !matches(doc, guard)) return { modifiedCount: 0 };
        Object.assign(doc, update.$set || {});
        for (const [k, n] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + n;
        return { modifiedCount: 1 };
      }
    }
  }
});

const sent = [];
mock.module("../smtpSender.js", {
  namedExports: {
    MAIL_CATEGORY: { CLIENT_MILESTONE: "client-milestone" },
    isMailCategoryPaused: () => false,
    isSmtpConfigured: () => true,
    sendViaSmtp: async (m) => {
      sent.push(m);
      return { ok: true, channel: "smtp", messageId: `<smtp-${sent.length}>` };
    }
  }
});
mock.module("../clientMailDays.js", { namedExports: { isClientMailOffDay: () => false } });
mock.module("../unsubscribe.js", {
  namedExports: {
    UNSUB_STREAMS: { ALL: "all", INBOX_ALERTS: "inbox_alerts" },
    unsubscribeUrl: () => "",
    unsubscribeHeaders: () => ({})
  }
});
mock.module("../../Schema_Models/ClientReminderConfig.js", {
  namedExports: { ClientReminderConfig: { findOne: () => chain(() => null) } }
});

const { notifyClientForDigest, retryPendingClientNotifications } = await import("../../src/services/clientMailNotifier.js");

const client = { email: "c@x.com", name: "Chakra", paymentEmail: "pay@x.com" };
const now = Date.now();
let seq = 0;
function add(from, offsetMs, extra = {}) {
  const _id = `d${++seq}`;
  const doc = {
    _id,
    ownerEmail: "c@x.com",
    gmailEmail: "c@x.com",
    messageId: `m${seq}`,
    threadId: `t${seq}`,
    from,
    subject: "Interview",
    date: new Date(now + offsetMs),
    category: "interview",
    clientNotifyEligible: true,
    clientNotifyCategory: "interview",
    opsNotifyEligible: true,
    verifyGenuine: true,
    clientNotifiedAt: null,
    clientNotifyAttempts: 0,
    clientNotifySkippedReason: "",
    summary: "",
    keyPoints: [],
    urls: [],
    ...extra
  };
  store.set(_id, doc);
  return doc;
}
const notify = (doc) => notifyClientForDigest({ digestDoc: { ...store.get(doc._id) }, client, mailbox: "c@x.com" });

test("the first mail of an outcome is emailed, its reminders are not", async () => {
  const invite = add("Samuel Lim <samuel.lim@axionray.com>", -3 * HOUR);
  const updated = add("Samuel Lim <samuel.lim@axionray.com>", -2 * HOUR);
  const reminder = add("Axion Calendar <calendar@axionray.com>", -1 * HOUR);
  const illumio = add("Illumio Hiring Team <no-reply@ashbyhq.com>", -1 * HOUR);

  assert.equal(await notify(invite), "sent");
  assert.equal(await notify(updated), "skipped");
  assert.equal(await notify(reminder), "skipped");
  assert.equal(await notify(illumio), "sent", "a different employer is a different outcome");
  assert.equal(sent.length, 2);

  for (const d of [updated, reminder]) {
    const saved = store.get(d._id);
    assert.equal(saved.clientNotifySkippedReason, "duplicate-outcome");
    assert.equal(saved.outcomeDuplicateOf, invite._id);
    assert.equal(saved.clientNotifiedAt, null);
    assert.equal(saved.clientNotifyAttempts, 0, "a duplicate burns no attempt");
  }

  // The lookup is scoped to this client's delivered milestones around the mail.
  const q = queries.at(-1);
  assert.equal(q.ownerEmail, "c@x.com");
  assert.equal(q.opsNotifyEligible, true);
  assert.deepEqual(q.clientNotifiedAt, { $ne: null });
  assert.ok(q.date.$gte instanceof Date && q.date.$lte instanceof Date);
});

test("a new round from the same employer after 14 days is emailed again", async () => {
  const later = add("Samuel Lim <samuel.lim@axionray.com>", 15 * DAY);
  assert.equal(await notify(later), "sent");
});

test("an assessment from the same employer is its own outcome", async () => {
  const test1 = add("Samuel Lim <samuel.lim@axionray.com>", -1 * HOUR, { category: "assessment", clientNotifyCategory: "assessment" });
  assert.equal(await notify(test1), "sent");
});

test("a lookup failure holds the alert instead of guessing", async () => {
  const before = sent.length;
  const d = add("Jane <jane@newco.com>", -1 * HOUR);
  failFind = true;
  try {
    assert.equal(await notify(d), "held");
  } finally {
    failFind = false;
  }
  assert.equal(sent.length, before, "nothing sent");
  assert.equal(store.get(d._id).clientNotifySkippedReason, "", "nothing recorded, so the retry sweep sends it");
  assert.equal(await notify(d), "sent");
});

test("the retry sweep never re-picks a duplicate", async () => {
  queries.length = 0;
  await retryPendingClientNotifications({ gmailEmail: "c@x.com", client });
  const sweep = queries.find((q) => q.gmailEmail === "c@x.com" && q.clientNotifyEligible === true);
  assert.ok(sweep, "sweep query ran");
  assert.ok(sweep.clientNotifySkippedReason.$nin.includes("duplicate-outcome"));
  // And nothing new was sent: every pending digest left is a duplicate.
  const pendingLeft = [...store.values()].filter((d) => d.clientNotifiedAt == null && d.clientNotifySkippedReason !== "duplicate-outcome");
  assert.equal(pendingLeft.length, 0);
});
