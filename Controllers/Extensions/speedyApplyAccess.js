// SpeedyApply sign-in, and the older per-client access code.
//
//   POST /extension/speedyapply/login            { email, password } -> { step: "operator_code", ticket, userDetails }
//   POST /extension/speedyapply/login/operator   { ticket, code }    -> { token, userDetails, operator }
//        Two steps: the client's dashboard password, then the operator's own
//        6-digit code (made on the admin panel, no expiry). See
//        Utils/speedyApplyOperator.js.
//
// Extensions older than 1.19 use the client's access code instead:
//
//   GET  /speedyapply/access-code           (LocalTokenValidator) current code, issued on first view
//   POST /speedyapply/access-code/rotate    (LocalTokenValidator) new code now, ends every extension session
//        Both are operator-only: the token must be a client session opened from
//        Operations (via: "operations"). A client's own login gets 403.
//   POST /extension/speedyapply/login       { email, password, code } -> { token, userDetails, codeExpiresAt }
//
// The rules (alphabet, 30-day life, compare, limiter) are in Utils/speedyApplyAccess.js.

import { SpeedyApplyAccessCode } from "../../Schema_Models/SpeedyApplyAccessCode.js";
import { UserModel } from "../../Schema_Models/UserModel.js";
import { encrypt, decrypt } from "../../Utils/CryptoHelper.js";
import { signAuthToken, verifyAuthToken, normalizeEmail, isOperatorView } from "../../Utils/AuthToken.js";
import {
  SPEEDYAPPLY_AUDIENCE,
  ACCESS_CODE_TTL_MS,
  generateAccessCode,
  accessCodesMatch,
  secretsMatch,
  sessionSeconds,
  createLoginLimiter,
  accessCodeLoginEnabled,
} from "../../Utils/speedyApplyAccess.js";
import { SpeedyApplyOperatorCode } from "../../Schema_Models/SpeedyApplyOperatorCode.js";
import {
  OPERATOR_TICKET_AUDIENCE,
  OPERATOR_TICKET_TTL,
  OPERATOR_SESSION_TTL,
  normalizeOperatorCode,
} from "../../Utils/speedyApplyOperator.js";

// 8 wrong tries per email (any IP) or 30 per IP (any email) in 15 minutes.
const LIMIT_WINDOW_MS = 15 * 60 * 1000;
const byEmail = createLoginLimiter({ max: 8, windowMs: LIMIT_WINDOW_MS });
const byIp = createLoginLimiter({ max: 30, windowMs: LIMIT_WINDOW_MS });
// The operator step counts on its own, so passing the password step again does
// not hand out more guesses at the 6 digits.
const operatorByEmail = createLoginLimiter({ max: 8, windowMs: LIMIT_WINDOW_MS });
const operatorByIp = createLoginLimiter({ max: 30, windowMs: LIMIT_WINDOW_MS });

const WRONG_PASSWORD = "Wrong email or password. Use the client's FlashFire dashboard login.";
const WRONG = "Wrong email, password or access code. The access code is on the client's FlashFire dashboard.";

const clientIp = (req) => String(req.ip || req.socket?.remoteAddress || "unknown");

function tooMany(res, wait) {
  res.set("Retry-After", String(wait));
  return res.status(429).json({ error: "rate_limited", retryAfter: wait, message: `Too many wrong tries. Try again in ${Math.ceil(wait / 60)} min.` });
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The client's current code doc, issuing a new one when there is none, it has
// expired, or `forceNew` is set. Two dashboard tabs racing on an expired code
// both end up with the same new code: the update only applies to the version
// that was read, and the loser re-reads the winner's.
export async function currentAccessCode(email, { forceNew = false } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = new Date();
    const doc = await SpeedyApplyAccessCode.findOne({ email }).lean();
    if (doc && !forceNew && doc.expiresAt > now) return doc;

    const fields = {
      codeEnc: encrypt(generateAccessCode()),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + ACCESS_CODE_TTL_MS),
    };
    try {
      const next = doc
        ? await SpeedyApplyAccessCode.findOneAndUpdate(
            { email, version: doc.version },
            { $set: fields, $inc: { version: 1 } },
            { new: true, lean: true }
          )
        : (await SpeedyApplyAccessCode.create({ email, version: 1, ...fields })).toObject();
      if (next) return next;
    } catch (err) {
      if (err?.code !== 11000) throw err; // a parallel first issue won the insert
    }
    forceNew = false; // someone else just issued one; use theirs
  }
  throw new Error("access_code_contention");
}

function publicCode(doc) {
  return { code: decrypt(doc.codeEnc), issuedAt: doc.issuedAt, expiresAt: doc.expiresAt, version: doc.version };
}

// The client email when an operator is looking at that client, else sends the
// refusal and returns null.
function operatorClientEmail(req, res) {
  const email = normalizeEmail(req.authEmail);
  if (!email) {
    res.status(401).json({ error: "unauthorized" });
    return null;
  }
  if (!isOperatorView(req.user)) {
    res.status(403).json({ error: "operators_only" });
    return null;
  }
  return email;
}

// GET /speedyapply/access-code
export async function getSpeedyApplyAccessCode(req, res) {
  const email = operatorClientEmail(req, res);
  if (!email) return;
  try {
    const doc = await currentAccessCode(email);
    res.set("Cache-Control", "no-store");
    return res.status(200).json({ ok: true, ...publicCode(doc) });
  } catch (err) {
    console.error("[speedyapply-access] load failed:", err?.message || err);
    return res.status(500).json({ error: "access_code_failed" });
  }
}

// POST /speedyapply/access-code/rotate
export async function rotateSpeedyApplyAccessCode(req, res) {
  const email = operatorClientEmail(req, res);
  if (!email) return;
  try {
    const doc = await currentAccessCode(email, { forceNew: true });
    res.set("Cache-Control", "no-store");
    return res.status(200).json({ ok: true, ...publicCode(doc) });
  } catch (err) {
    console.error("[speedyapply-access] rotate failed:", err?.message || err);
    return res.status(500).json({ error: "access_code_failed" });
  }
}

// POST /extension/speedyapply/login
// Step 1. Every wrong combination gets the same 401 and message, so the endpoint
// does not reveal which emails have accounts. A body with `code` is the older
// access-code sign-in, answered with a session straight away.
export async function speedyApplyLogin(req, res) {
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const code = typeof req.body?.code === "string" ? req.body.code : "";
  if (!email || !password) {
    return res.status(400).json({ error: "missing_fields", message: "Email and password are required." });
  }
  if (code && !accessCodeLoginEnabled()) {
    // 400, not 426: extensions before 1.19 only show the message on 400, 401 and 429.
    return res.status(400).json({ error: "extension_outdated", message: "Update the FlashFire Auto Apply extension. Sign-in now uses your operator code." });
  }

  const ip = clientIp(req);
  const wait = Math.max(byEmail.check(email), byIp.check(ip));
  if (wait) return tooMany(res, wait);
  const refuse = () => {
    byEmail.fail(email);
    byIp.fail(ip);
    return res.status(401).json({ error: "invalid_credentials", message: code ? WRONG : WRONG_PASSWORD });
  };

  try {
    const user = await UserModel.findOne({ email }).lean() ||
      await UserModel.findOne({ email: { $regex: new RegExp(`^${escapeRegex(email)}$`, "i") } }).lean();
    if (!user?.passwordHashed) return refuse();

    let stored;
    try {
      stored = decrypt(user.passwordHashed);
    } catch (err) {
      console.warn("[speedyapply-access] password decrypt failed for a login:", err?.message || err);
      return refuse();
    }
    if (!secretsMatch(password, stored)) return refuse();

    if (!code) {
      byEmail.reset(email);
      return res.status(200).json({
        ok: true,
        step: "operator_code",
        ticket: signAuthToken({ email, name: user.name || "", aud: OPERATOR_TICKET_AUDIENCE }, { expiresIn: OPERATOR_TICKET_TTL }),
        userDetails: { name: user.name || "", email },
      });
    }

    // Never issue a code here: only the dashboard hands codes out.
    const codeDoc = await SpeedyApplyAccessCode.findOne({ email }).lean();
    if (!codeDoc || codeDoc.expiresAt <= new Date()) return refuse();
    let current;
    try {
      current = decrypt(codeDoc.codeEnc);
    } catch (err) {
      console.error("[speedyapply-access] code decrypt failed:", err?.message || err);
      return res.status(500).json({ error: "login_failed", message: "Login failed on the server." });
    }
    if (!accessCodesMatch(code, current)) return refuse();

    byEmail.reset(email);
    const token = signAuthToken(
      { email, aud: SPEEDYAPPLY_AUDIENCE, cv: codeDoc.version },
      { expiresIn: sessionSeconds(codeDoc.expiresAt) }
    );
    return res.status(200).json({
      ok: true,
      token,
      userDetails: { name: user.name || "", email },
      codeExpiresAt: codeDoc.expiresAt,
    });
  } catch (err) {
    console.error("[speedyapply-access] login error:", err?.message || err);
    return res.status(500).json({ error: "login_failed", message: "Login failed on the server." });
  }
}

// POST /extension/speedyapply/login/operator
// Step 2: the 6-digit operator code. The ticket proves step 1 passed in the last
// 10 minutes. The session it opens lasts until an admin deletes the code.
export async function speedyApplyOperatorLogin(req, res) {
  const ticket = verifyAuthToken(req.body?.ticket, { audience: OPERATOR_TICKET_AUDIENCE });
  const email = normalizeEmail(ticket?.email);
  if (!email) {
    return res.status(401).json({ error: "ticket_expired", message: "That took too long. Enter the email and password again." });
  }
  const code = normalizeOperatorCode(req.body?.code);
  if (!code) return res.status(400).json({ error: "bad_code_format", message: "The operator code is 6 digits." });

  const ip = clientIp(req);
  const wait = Math.max(operatorByEmail.check(email), operatorByIp.check(ip));
  if (wait) return tooMany(res, wait);

  try {
    const operator = await SpeedyApplyOperatorCode.findOneAndUpdate(
      { code, isActive: true },
      { $set: { lastUsedAt: new Date() } },
      { new: true, lean: true }
    );
    if (!operator) {
      operatorByEmail.fail(email);
      operatorByIp.fail(ip);
      return res.status(401).json({ error: "wrong_operator_code", message: "Wrong operator code. Ask your admin if you do not have one." });
    }
    operatorByEmail.reset(email);
    return res.status(200).json({
      ok: true,
      token: signAuthToken({ email, aud: SPEEDYAPPLY_AUDIENCE, op: String(operator._id) }, { expiresIn: OPERATOR_SESSION_TTL }),
      userDetails: { name: ticket.name || "", email },
      operator: { email: operator.email },
    });
  } catch (err) {
    console.error("[speedyapply-access] operator login error:", err?.message || err);
    return res.status(500).json({ error: "login_failed", message: "Login failed on the server." });
  }
}
