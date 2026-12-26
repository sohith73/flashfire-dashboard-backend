// POST/GET /extension/speedyapply/profile with portalCreds: stored only
// encrypted, returned decrypted to the owner, bad input refused.
// mock.module needs --experimental-test-module-mocks (npm test passes it).

import test, { mock } from "node:test";
import assert from "node:assert/strict";

const db = { doc: null, encryptFails: false };
const chain = (fn) => { const q = { select: () => q, lean: () => Promise.resolve(fn()) }; return q; };

mock.module("../../Schema_Models/SpeedyApplyProfile.js", {
  namedExports: {
    SpeedyApplyProfile: {
      findOne: () => chain(() => db.doc),
      findOneAndUpdate: (filter, update) => chain(() => { db.doc = { ...(db.doc || {}), ...update.$set }; return db.doc; }),
    },
  },
});
mock.module("../../Schema_Models/ProfileModel.js", { namedExports: { ProfileModel: { findOne: () => chain(() => null) } } });
mock.module("../../Schema_Models/UserModel.js", { namedExports: { UserModel: { findOne: () => chain(() => null) } } });
mock.module("../storageService.js", { namedExports: { uploadFile: async () => ({}) } });
mock.module("../r2Storage.js", { namedExports: { getPresignedUrl: async () => "" } });
mock.module("../CryptoHelper.js", {
  namedExports: {
    encrypt: (t) => { if (db.encryptFails) throw new Error("no key"); return "enc:" + Buffer.from(t).toString("base64"); },
    decrypt: (e) => Buffer.from(e.slice(4), "base64").toString(),
  },
});

const { saveSpeedyApplyProfile, getSpeedyApplyProfile } = await import("../../Controllers/Extensions/speedyApplyProfile.js");

function call(fn, body) {
  return new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    fn({ speedyApplyEmail: "client@x.com", body }, res);
  });
}

const CREDS = { default: { username: "client@x.com", password: "Pw-123!" }, sites: { workday: { username: "", password: "Wd-9" } } };

test("saves portalCreds encrypted, never plaintext", async () => {
  db.doc = null;
  const r = await call(saveSpeedyApplyProfile, { portalCreds: CREDS });
  assert.equal(r.code, 200);
  assert.ok(db.doc.portalCredsEnc.startsWith("enc:"));
  assert.ok(!JSON.stringify(db.doc).includes("Pw-123!"));
  assert.equal(db.doc.portalCreds, undefined);
});

test("returns them decrypted to the owner", async () => {
  const r = await call(getSpeedyApplyProfile);
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.portalCreds.default, CREDS.default);
  assert.deepEqual(r.body.portalCreds.sites.workday, CREDS.sites.workday);
});

test("a profile-only save leaves the stored logins alone", async () => {
  const before = db.doc.portalCredsEnc;
  const r = await call(saveSpeedyApplyProfile, { profile: { firstName: "Jo" } });
  assert.equal(r.code, 200);
  assert.equal(db.doc.portalCredsEnc, before);
});

test("rejects a non-object with 400", async () => {
  const r = await call(saveSpeedyApplyProfile, { portalCreds: "Pw-123!" });
  assert.equal(r.code, 400);
  assert.equal(r.body.error, "invalid_portal_creds");
});

test("refuses to store plaintext when encryption fails", async () => {
  db.encryptFails = true;
  const before = db.doc.portalCredsEnc;
  const r = await call(saveSpeedyApplyProfile, { portalCreds: CREDS });
  db.encryptFails = false;
  assert.equal(r.code, 500);
  assert.equal(r.body.error, "encryption_failed");
  assert.equal(db.doc.portalCredsEnc, before);
});

test("null clears them", async () => {
  const r = await call(saveSpeedyApplyProfile, { portalCreds: null });
  assert.equal(r.code, 200);
  assert.equal(db.doc.portalCredsEnc, "");
  assert.equal((await call(getSpeedyApplyProfile)).body.portalCreds, null);
});
