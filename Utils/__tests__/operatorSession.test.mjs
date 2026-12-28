// Who may open a client's dashboard from Operations, and what that session says.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

const ASHA = "64b000000000000000000001", RAVI = "64b000000000000000000002";
const MINE = "64a000000000000000000001", OTHER = "64a000000000000000000002", GONE = "64a000000000000000000003";
let operators, users, dbDown;
const reset = () => {
  dbDown = false;
  operators = [
    { _id: ASHA, name: "Asha", email: "asha@flashfirehq", role: "operations", managedUsers: [MINE, GONE] },
    { _id: RAVI, name: "Ravi", email: "ravi@flashfirehq", role: "operations", managedUsers: [OTHER] },
  ];
  users = [{ _id: MINE, name: "Mine", email: "mine@example.com" }, { _id: OTHER, name: "Other", email: "other@example.com" }];
};
const byEmail = (list) => async ({ email }) => list().find((x) => typeof email === "string" && x.email === email) || null;

mock.module("../../Schema_Models/Operations.js", {
  defaultExport: {
    findById: (id) => ({ select: () => ({ lean: async () => {
      if (dbDown) throw new Error("down");
      return operators.find((o) => o._id === id) || null;
    } }) }),
    findOne: byEmail(() => operators),
    exists: async ({ email, managedUsers }) => operators.find((o) => o.email === email && o.managedUsers.includes(String(managedUsers))) || null,
  },
});
mock.module("../../Schema_Models/UserModel.js", {
  namedExports: { UserModel: { findById: async (id) => users.find((u) => u._id === id) || null, findOne: byEmail(() => users) } },
});
mock.module("../../Schema_Models/ProfileModel.js", { namedExports: { ProfileModel: { findOne: async () => null } } });

const { signAuthToken, signOperatorToken, verifyAuthToken, isOperatorView, OPERATOR_AUDIENCE } = await import("../AuthToken.js");
const RequireOperator = (await import("../../Middlewares/RequireOperator.js")).default;
const GetUserDetails = (await import("../../Controllers/operations/GetUserDetails.js")).default;
const RefreshToken = (await import("../../Controllers/RefreshToken.js")).default;

const run = async (handlers, { token, body = {} } = {}) => {
  const out = { status: 0, body: null };
  const res = { status: (c) => { out.status = c; return res; }, json: (b) => { out.body = b; return res; } };
  const req = { headers: token ? { authorization: `Bearer ${token}` } : {}, body };
  for (const h of handlers) {
    let passed = false;
    await h(req, res, () => { passed = true; });
    if (!passed) break;
  }
  return out;
};
const open = (token, body) => run([RequireOperator, GetUserDetails], { token, body });
const refresh = (token) => run([RefreshToken], { token });
const asha = () => signOperatorToken(operators[0]);

test.beforeEach(reset);

test("an assigned operator opens the client, and the session names both", async () => {
  const r = await open(asha(), { id: MINE, email: "Mine@example.com" });
  assert.equal(r.status, 200);
  const session = verifyAuthToken(r.body.token);
  assert.deepEqual([session.email, session.operator, isOperatorView(session)], ["mine@example.com", "asha@flashfirehq", true]);
  assert.equal(r.body.userDetails.email, "mine@example.com");
});

test("no sign-in, a client's login, or an operator view does not open anything", async () => {
  const wrong = [
    undefined,
    "garbage",
    signAuthToken({ email: "mine@example.com" }),
    signAuthToken({ email: "asha@flashfirehq", id: ASHA }), // the older, general token shape
    signAuthToken({ email: "mine@example.com", via: "operations", operator: "asha@flashfirehq" }),
    signAuthToken({ email: "asha@flashfirehq", id: ASHA, aud: OPERATOR_AUDIENCE }, { expiresIn: "-1s" }),
  ];
  for (const token of wrong) {
    const r = await open(token, { id: MINE, email: "mine@example.com" });
    assert.deepEqual([r.status, r.body.code, r.body.token], [401, "OPERATOR_SIGN_IN", undefined]);
  }
});

test("a client assigned to someone else is refused", async () => {
  const r = await open(asha(), { id: OTHER, email: "other@example.com" });
  assert.deepEqual([r.status, r.body.code, r.body.token], [403, "NOT_YOUR_CLIENT", undefined]);
});

test("an assigned id cannot be paired with another client's email", async () => {
  const r = await open(asha(), { id: MINE, email: "other@example.com" });
  assert.deepEqual([r.status, r.body.code, r.body.token], [403, "EMAIL_MISMATCH", undefined]);
});

test("bad ids, removed clients and a failed lookup get the right status", async () => {
  assert.equal((await open(asha(), {})).status, 400);
  assert.equal((await open(asha(), { id: { $ne: null } })).status, 400);
  assert.equal((await open(asha(), { id: GONE })).status, 404);
  dbDown = true;
  assert.equal((await open(asha(), { id: MINE })).status, 500);
});

test("a removed operator is out at once", async () => {
  const token = asha();
  operators.shift();
  assert.equal((await open(token, { id: MINE })).status, 401);
});

test("an operator's own token is not a client login", async () => {
  assert.equal(verifyAuthToken(asha()), null);
  assert.equal((await refresh(asha())).status, 401);
});

test("refreshing keeps the operator, until the client is unassigned", async () => {
  const { body } = await open(asha(), { id: MINE });
  const r = await refresh(body.token);
  assert.equal(r.status, 200);
  const session = verifyAuthToken(r.body.token);
  assert.deepEqual([session.via, session.operator], ["operations", "asha@flashfirehq"]);
  operators[0].managedUsers = [];
  assert.equal((await refresh(body.token)).status, 401);
});

test("a view opened before this check cannot be refreshed; a client's own login still can", async () => {
  assert.equal((await refresh(signAuthToken({ email: "mine@example.com", via: "operations" }))).status, 401);
  const own = await refresh(signAuthToken({ email: "mine@example.com" }));
  assert.equal(own.status, 200);
  assert.equal(isOperatorView(verifyAuthToken(own.body.token)), false);
});
