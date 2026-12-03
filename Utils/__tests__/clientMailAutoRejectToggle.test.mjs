// POST /operations/reminders/auto-reject: the one-field switch the
// clients-tracking "Client Mails" tab calls. Model methods are swapped in
// place (no mongod), like mailAutoReject.test.mjs.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { ClientReminderConfig } = await import("../../Schema_Models/ClientReminderConfig.js");
const { MailDigest } = await import("../../Schema_Models/MailDigest.js");
const { setClientMailAutoReject } = await import("../../Controllers/operations/ClientReminders.js");

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

let stored, updates, backfillFinds, saved;

beforeEach(() => {
  stored = null;
  updates = [];
  backfillFinds = 0;
  saved = { fou: ClientReminderConfig.findOneAndUpdate, findOne: ClientReminderConfig.findOne, digestFind: MailDigest.find };
  // Returns the PRE-image, like { new: false } does.
  ClientReminderConfig.findOneAndUpdate = (filter, update, opts) => {
    updates.push({ filter, update, opts });
    const before = stored ? { ...stored } : null;
    stored = { ...(stored || { ...update.$setOnInsert }), ...update.$set };
    return { lean: async () => before };
  };
  // The backfill reads the toggle, then the client's unclaimed rejections.
  ClientReminderConfig.findOne = () => {
    const chain = { select: () => chain, lean: async () => (stored?.mailAutoRejectEnabled ? { _id: "c1" } : null) };
    return chain;
  };
  MailDigest.find = () => {
    backfillFinds++;
    const chain = { select: () => chain, sort: () => chain, limit: () => chain, lean: async () => [] };
    return chain;
  };
});

afterEach(() => {
  ClientReminderConfig.findOneAndUpdate = saved.fou;
  ClientReminderConfig.findOne = saved.findOne;
  MailDigest.find = saved.digestFind;
});

const call = async (body) => {
  const res = { code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await setClientMailAutoReject({ body }, res);
  return res;
};
const tick = () => new Promise((r) => setTimeout(r, 50));

test("off -> on: 200, saves only the switch, starts the catch-up once", async () => {
  stored = { clientEmail: "client@example.com", mailAutoRejectEnabled: false, items: [{ key: "daily_summary" }] };
  const r = await call({ clientEmail: "Client@Example.com", enabled: true, updatedBy: "admin@flashfire.com" });
  assert.equal(r.code, 200);
  assert.deepEqual(r.body, {
    success: true,
    data: { clientEmail: "client@example.com", mailAutoRejectEnabled: true, autoRejectBackfill: "started" }
  });
  const u = updates[0];
  assert.deepEqual(u.filter, { clientEmail: "client@example.com" });
  assert.deepEqual(Object.keys(u.update.$set).sort(), ["mailAutoRejectEnabled", "updatedAt", "updatedBy"], "reminder items are not touched");
  assert.equal(u.opts.new, false, "the flip is read from the pre-image");
  assert.equal(u.opts.upsert, true);
  await tick();
  assert.equal(backfillFinds, 1);
});

test("on -> on and on -> off do not start a catch-up", async () => {
  stored = { clientEmail: "client@example.com", mailAutoRejectEnabled: true };
  const again = await call({ clientEmail: "client@example.com", enabled: true });
  assert.equal(again.body.data.autoRejectBackfill, null);
  const off = await call({ clientEmail: "client@example.com", enabled: false });
  assert.equal(off.code, 200);
  assert.deepEqual(off.body.data, { clientEmail: "client@example.com", mailAutoRejectEnabled: false, autoRejectBackfill: null });
  await tick();
  assert.equal(backfillFinds, 0);
});

test("a client with no config yet is created with the default reminder items", async () => {
  const r = await call({ clientEmail: "new@example.com", enabled: true });
  assert.equal(r.body.data.autoRejectBackfill, "started");
  const ins = updates[0].update.$setOnInsert;
  assert.equal(ins.clientEmail, "new@example.com");
  assert.ok(Array.isArray(ins.items) && ins.items.length > 0, "catalogue defaults");
  await tick();
});

test("400 on a missing or bad email, and on an enabled that is not a real boolean", async () => {
  assert.equal((await call({ enabled: true })).code, 400);
  assert.equal((await call({ clientEmail: "nope", enabled: true })).code, 400);
  for (const enabled of ["true", 1, null, undefined]) {
    const r = await call({ clientEmail: "client@example.com", enabled });
    assert.equal(r.code, 400, String(enabled));
    assert.equal(r.body.success, false);
  }
  assert.equal(updates.length, 0);
});

test("500 with a plain sentence when the DB fails", async () => {
  ClientReminderConfig.findOneAndUpdate = () => ({ lean: async () => { throw new Error("mongo down"); } });
  const origError = console.error;
  console.error = () => {};
  try {
    const r = await call({ clientEmail: "client@example.com", enabled: true });
    assert.equal(r.code, 500);
    assert.deepEqual(r.body, { success: false, message: "Failed to save the auto-reject setting" });
  } finally {
    console.error = origError;
  }
});

test("the route is behind the ops key", () => {
  const routes = read("../../Routes.js");
  assert.match(routes, /app\.post\('\/operations\/reminders\/auto-reject', requireOpsKey, setClientMailAutoReject\);/);
});
