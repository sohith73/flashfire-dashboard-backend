// Operator sign-in, the session guard, the admin gate and token audiences.
// mock.module needs --experimental-test-module-mocks (npm test passes it).

import test, { mock } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET = "operator-test-secret";
process.env.RESUME_API_URL = "https://optimizer.example.invalid/";
const OP_ID = "a".repeat(24);
const db = { operator: { _id: OP_ID, code: "482913", email: "asha@flashfirehq", isActive: true }, access: null };
const chain = (fn) => { const q = { select: () => q, lean: () => Promise.resolve(fn()), then: (a, b) => Promise.resolve(fn()).then(a, b) }; return q; };
const active = (f) => (db.operator?.isActive && (f.code ? f.code === db.operator.code : f._id === OP_ID) ? db.operator : null);

mock.module("../../Schema_Models/SpeedyApplyOperatorCode.js", {
  namedExports: { SpeedyApplyOperatorCode: { findOne: (f) => chain(() => active(f)), findOneAndUpdate: async (f) => active(f) } },
});
mock.module("../../Schema_Models/SpeedyApplyAccessCode.js", { namedExports: { SpeedyApplyAccessCode: { findOne: () => chain(() => db.access) } } });
mock.module("../../Schema_Models/UserModel.js", {
  namedExports: { UserModel: { findOne: ({ email }) => chain(() => (email === "client@x.com" || email === "slow@x.com" ? { email, name: "Client", passwordHashed: "pw" } : null)) } },
});
mock.module("../CryptoHelper.js", { namedExports: { encrypt: (t) => t, decrypt: (t) => t } });

const { speedyApplyLogin, speedyApplyOperatorLogin } = await import("../../Controllers/Extensions/speedyApplyAccess.js");
const { default: SpeedyApplyAuth } = await import("../../Middlewares/SpeedyApplyAuth.js");
const { default: RequireOptimizerAdmin } = await import("../../Middlewares/RequireOptimizerAdmin.js");
const { default: LocalTokenValidator } = await import("../../Middlewares/LocalTokenValidator.js");
const { default: ExtensionAuth } = await import("../../Middlewares/ExtensionAuth.js");
const { signAuthToken, verifyAuthToken } = await import("../AuthToken.js");

function call(fn, { body = {}, token, ip = "1.1.1.1" } = {}) {
  return new Promise((resolve, reject) => {
    const req = { body, ip, headers: token ? { authorization: `Bearer ${token}` } : {} };
    const res = { code: 200, set() { return this; }, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b, req }); return this; } };
    Promise.resolve(fn(req, res, () => resolve({ code: "next", req }))).catch(reject);
  });
}
const step1 = (email = "client@x.com", ip) => call(speedyApplyLogin, { body: { email, password: "pw" }, ip });
const signIn = async () => (await call(speedyApplyOperatorLogin, { body: { ticket: (await step1()).body.ticket, code: "482 913" } })).body;

test("the right password asks for the operator code and gives no session", async () => {
  const r = await step1();
  assert.equal(r.code, 200);
  assert.equal(r.body.step, "operator_code");
  assert.equal(r.body.token, undefined);
  assert.equal((await call(SpeedyApplyAuth, { token: r.body.ticket })).code, 401, "the ticket is not a session");
});

test("a wrong password never reaches the operator step", async () => {
  const r = await call(speedyApplyLogin, { body: { email: "client@x.com", password: "no" } });
  assert.equal(r.code, 401);
  assert.equal(r.body.ticket, undefined);
});

test("the operator code opens a session that knows client and operator", async () => {
  const s = await signIn();
  assert.equal(s.operator.email, "asha@flashfirehq");
  const g = await call(SpeedyApplyAuth, { token: s.token });
  assert.equal(g.code, "next");
  assert.equal(g.req.speedyApplyEmail, "client@x.com");
  assert.equal(g.req.speedyApplyOperator.email, "asha@flashfirehq");
});

test("the session has no practical expiry, and ends when the code is deleted", async () => {
  const s = await signIn();
  const years = (verifyAuthToken(s.token, { audience: "speedyapply" }).exp * 1000 - Date.now()) / (365 * 864e5);
  assert.ok(years > 9);
  db.operator.isActive = false;
  const g = await call(SpeedyApplyAuth, { token: s.token });
  db.operator.isActive = true;
  assert.equal(g.code, 401);
  assert.equal(g.body.error, "operator_code_removed");
});

test("an extension token cannot be used as a dashboard or scraper session", async () => {
  const s = await signIn();
  assert.equal(verifyAuthToken(s.token), null, "refresh-token uses this and would mint a dashboard session");
  assert.equal((await call(LocalTokenValidator, { token: s.token })).code, 403);
  assert.equal((await call(ExtensionAuth, { token: s.token })).code, 401);
  assert.equal((await call(LocalTokenValidator, { token: signAuthToken({ email: "client@x.com" }) })).code, "next", "normal logins still work");
});

test("a missing, forged or used-elsewhere ticket is refused", async () => {
  for (const ticket of [undefined, "junk", { a: 1 }, signAuthToken({ email: "client@x.com" }), (await signIn()).token]) {
    assert.equal((await call(speedyApplyOperatorLogin, { body: { ticket, code: "482913" } })).code, 401);
  }
});

test("guessing the 6 digits stops after 8 tries, even with a fresh password step", async () => {
  const guess = async () => call(speedyApplyOperatorLogin, { ip: "9.9.9.9", body: { ticket: (await step1("slow@x.com", "9.9.9.9")).body.ticket, code: "111111" } });
  for (let i = 0; i < 8; i++) assert.equal((await guess()).code, 401);
  assert.equal((await guess()).code, 429);
});

test("older extensions sign in with the access code until it is turned off", async () => {
  db.access = { codeEnc: "K7QM-4XZP", version: 3, expiresAt: new Date(Date.now() + 864e5) };
  const body = { email: "client@x.com", password: "pw", code: "k7qm4xzp" };
  const old = await call(speedyApplyLogin, { body });
  assert.equal(old.code, 200);
  const g = await call(SpeedyApplyAuth, { token: old.body.token });
  assert.equal(g.code, "next");
  assert.equal(g.req.speedyApplyOperator, undefined);

  process.env.SPEEDYAPPLY_ACCESS_CODE_LOGIN = "false";
  assert.equal((await call(speedyApplyLogin, { body })).code, 400);
  assert.equal((await call(SpeedyApplyAuth, { token: old.body.token })).code, 401);
  delete process.env.SPEEDYAPPLY_ACCESS_CODE_LOGIN;
});

test("the admin gate asks the optimizer and trusts only its answer", async (t) => {
  const answers = { admin: { status: 200, role: "admin" }, user: { status: 200, role: "user" }, dead: { status: 401 }, down: { status: 502 } };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const a = answers[init.headers.Authorization.slice(7)];
    if (!a) throw new Error("ECONNREFUSED");
    calls.push(url);
    return new Response(JSON.stringify(a.role ? { valid: true, user: { username: "boss", role: a.role } } : { error: "x" }), { status: a.status });
  });
  assert.equal((await call(RequireOptimizerAdmin)).code, 401);
  assert.equal((await call(RequireOptimizerAdmin, { token: "user" })).code, 403);
  assert.equal((await call(RequireOptimizerAdmin, { token: "dead" })).code, 401);
  assert.equal((await call(RequireOptimizerAdmin, { token: "down" })).code, 503);
  assert.equal((await call(RequireOptimizerAdmin, { token: "unreachable" })).code, 503);
  const n = calls.length;
  const ok = await call(RequireOptimizerAdmin, { token: "admin" });
  assert.equal(ok.code, "next");
  assert.equal(ok.req.adminUser.username, "boss");
  await call(RequireOptimizerAdmin, { token: "admin" });
  assert.equal(calls.length, n + 1, "the second call within a minute is cached");
  assert.equal(calls[0], "https://optimizer.example.invalid/api/validate-session");
});
