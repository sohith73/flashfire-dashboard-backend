import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { cleanPortalCreds, encryptPortalCreds, decryptPortalCreds } from "../speedyApplyPortalCreds.js";

const KEY = crypto.randomBytes(32);
const encrypt = (t) => { const iv = crypto.randomBytes(16); const c = crypto.createCipheriv("aes-256-cbc", KEY, iv); return iv.toString("hex") + ":" + c.update(t, "utf8", "hex") + c.final("hex"); };
const decrypt = (e) => { const [iv, d] = e.split(":"); const c = crypto.createDecipheriv("aes-256-cbc", KEY, Buffer.from(iv, "hex")); return c.update(d, "hex", "utf8") + c.final("utf8"); };

test("rejects non-objects", () => {
  for (const bad of [null, undefined, "x", 3, []]) assert.equal(cleanPortalCreds(bad), null);
});

test("keeps default and valid site rows, drops junk", () => {
  const out = cleanPortalCreds({
    default: { username: "  jo@x.com ", password: " pass with spaces " },
    sites: { workday: { username: "", password: "wd" }, "Bad Key!": { password: "x" }, icims: { username: "", password: "" } },
    extra: "dropped",
    updatedAt: "2026-12-18T10:00:00Z",
  });
  assert.deepEqual(out, {
    default: { username: "jo@x.com", password: " pass with spaces " },
    sites: { workday: { username: "", password: "wd" } },
    updatedAt: "2026-12-18T10:00:00.000Z",
  });
});

test("caps field length and site count", () => {
  const sites = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`s${i}`, { password: "p" }]));
  const out = cleanPortalCreds({ default: { password: "a".repeat(500) }, sites });
  assert.equal(out.default.password.length, 200);
  assert.equal(Object.keys(out.sites).length, 40);
});

test("round-trips through encryption and the ciphertext hides the password", () => {
  const creds = cleanPortalCreds({ default: { username: "jo@x.com", password: "S3cret!pw" }, sites: {} });
  const enc = encryptPortalCreds(creds, encrypt);
  assert.ok(!enc.includes("S3cret"));
  assert.deepEqual(decryptPortalCreds(enc, decrypt), creds);
  assert.equal(decryptPortalCreds("", decrypt), null);
});
