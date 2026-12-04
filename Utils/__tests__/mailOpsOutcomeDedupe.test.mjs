// The ops Discord channel gets one line per hiring OUTCOME. The 5 AM catch-up
// posts only the first undelivered mail of an outcome and records the rest as
// "duplicate-outcome" (the poll's own deliver() uses the same check).
//
// Offline: the webhook points at a local stub, Mongo model calls are stubbed
// with an in-memory store that understands the query shapes used here.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";

mongoose.set("bufferCommands", false);

const hits = [];
const srv = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  hits.push(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
  res.writeHead(204);
  res.end();
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
process.env.ONE_MAIN_DISCORD_FOR_MAIL_NOTIFICATIONS = `http://127.0.0.1:${srv.address().port}/hook`;

const { MailDigest } = await import("../../Schema_Models/MailDigest.js");
const { GmailUser } = await import("../../Schema_Models/GmailUser.js");
const { MailAppPassword } = await import("../../Schema_Models/MailAppPassword.js");
const { GmailPollState } = await import("../../Schema_Models/GmailPollState.js");
const { ClientPaymentLookup } = await import("../../Schema_Models/ClientPaymentLookup.js");
const { sendDailySummary } = await import("../../src/services/mailClientMonitor.js");

const thenable = (resolve) => {
  const p = { select: () => p, sort: () => p, lean: () => p, limit: () => p, then: (ok, err) => Promise.resolve().then(resolve).then(ok, err), catch: (err) => Promise.resolve().then(resolve).catch(err) };
  return p;
};

const now = Date.now();
const mk = (id, hoursAgo, from, extra = {}) => ({
  _id: id,
  ownerEmail: "a@c.com",
  gmailEmail: "a@c.com",
  messageId: id,
  threadId: `t-${id}`,
  subject: `Interview ${id}`,
  from,
  date: new Date(now - hoursAgo * 3600 * 1000),
  category: "interview",
  clientNotifyCategory: "interview",
  opsNotifyEligible: true,
  clientNotifyEligible: true,
  discordPostedAt: null,
  discordSkippedReason: "",
  ...extra
});
// Axion: posted 3 days ago; today an updated invite and a reminder, neither posted.
// Legora: two undelivered mails today, nothing posted before.
const store = [
  mk("axion-invite", 72, "Samuel Lim <samuel.lim@axionray.com>", { discordPostedAt: new Date(now - 72 * 3600 * 1000) }),
  mk("axion-update", 20, "Samuel Lim <samuel.lim@axionray.com>"),
  mk("legora-1", 10, "Kim Gibbons <kim.gibbons@legora.com>"),
  mk("legora-2", 9, "Kim Gibbons <kim.gibbons@legora.com>"),
  mk("axion-reminder", 5, "Axion Calendar <calendar@axionray.com>")
];

const get = (d, k) => d[k];
function matches(doc, q) {
  for (const [k, cond] of Object.entries(q)) {
    if (k === "$or") {
      if (!cond.some((alt) => matches(doc, alt))) return false;
      continue;
    }
    const v = get(doc, k);
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("$exists" in cond && (k in doc) !== cond.$exists) return false;
      if ("$ne" in cond && (cond.$ne === null ? v == null : String(v) === String(cond.$ne))) return false;
      if ("$gte" in cond && !(v >= cond.$gte)) return false;
      if ("$lte" in cond && !(v <= cond.$lte)) return false;
      if ("$in" in cond && !cond.$in.includes(v ?? null) && !(v === undefined && cond.$in.includes(null))) return false;
      continue;
    }
    if (cond === null ? v != null : v !== cond) return false;
  }
  return true;
}

const orig = {};
before(() => {
  Object.assign(orig, { find: MailDigest.find, count: MailDigest.countDocuments, update: MailDigest.updateOne, gmail: GmailUser.find, appPw: MailAppPassword.find, state: GmailPollState.find, clients: ClientPaymentLookup.find });
  MailDigest.find = (q) => thenable(() => store.filter((d) => matches(d, q)).sort((a, b) => a.date - b.date).map((d) => ({ ...d })));
  MailDigest.countDocuments = (q) => thenable(() => store.filter((d) => matches(d, q)).length);
  MailDigest.updateOne = (f, u) =>
    thenable(() => {
      const { _id, ...guard } = f;
      const doc = store.find((d) => d._id === _id);
      if (!doc || !matches(doc, guard)) return { modifiedCount: 0 };
      Object.assign(doc, u.$set || {});
      return { modifiedCount: 1 };
    });
  GmailUser.find = () => thenable(() => [{ email: "a@c.com", ownerEmail: "a@c.com" }]);
  MailAppPassword.find = () => thenable(() => []);
  GmailPollState.find = () => thenable(() => []);
  ClientPaymentLookup.find = () => thenable(() => [{ email: "a@c.com", name: "Asha", paymentEmail: "pay@c.com", gmailCredentials: { email: "a@c.com" } }]);
});
after(() => {
  MailDigest.find = orig.find;
  MailDigest.countDocuments = orig.count;
  MailDigest.updateOne = orig.update;
  GmailUser.find = orig.gmail;
  MailAppPassword.find = orig.appPw;
  GmailPollState.find = orig.state;
  ClientPaymentLookup.find = orig.clients;
  srv.close();
});

test("5 AM catch-up: one line per outcome, repeats recorded, headline counts outcomes", async () => {
  const out = await sendDailySummary();

  // Header + exactly one catch-up line (Legora's first mail).
  assert.equal(hits.length, 2, JSON.stringify(hits.map((h) => h.embeds?.[0]?.title)));
  assert.match(hits[1].embeds[0].description, /Interview legora-1/);
  assert.equal(out.posted, 1);

  const by = Object.fromEntries(store.map((d) => [d._id, d]));
  assert.ok(by["legora-1"].discordPostedAt instanceof Date);
  assert.equal(by["legora-2"].discordSkippedReason, "duplicate-outcome");
  assert.equal(by["legora-2"].outcomeDuplicateOf, "legora-1");
  assert.equal(by["axion-update"].discordSkippedReason, "duplicate-outcome");
  assert.equal(by["axion-reminder"].discordSkippedReason, "duplicate-outcome");
  assert.equal(by["axion-update"].discordPostedAt, null, "a skipped mail is not stamped as posted");

  // Window = last 24h: Axion (2 mails) + Legora (2 mails) = 2 outcomes.
  assert.equal(out.useful, 2);
  assert.equal(hits[0].embeds[0].fields.find((f) => f.name === "Hiring updates").value, "2");

  // A second run posts nothing: every leftover is decided.
  hits.length = 0;
  const again = await sendDailySummary();
  assert.equal(again.posted, 0);
  assert.equal(hits.length, 1, "header only");
});
