import { verifyAuthToken, extractToken, normalizeEmail } from "../Utils/AuthToken.js";
import { SpeedyApplyAccessCode } from "../Schema_Models/SpeedyApplyAccessCode.js";
import { SpeedyApplyOperatorCode } from "../Schema_Models/SpeedyApplyOperatorCode.js";
import { SPEEDYAPPLY_AUDIENCE, accessCodeLoginEnabled } from "../Utils/speedyApplyAccess.js";

// Guards every /extension/speedyapply/* route except login. Accepts only tokens
// minted by /extension/speedyapply/login* (audience "speedyapply"). Dashboard and
// scraper-extension tokens are refused.
//
// - Operator session (`op` = the operator code's id): good until an admin
//   deletes that code. Sets req.speedyApplyOperator = { email }.
// - Access-code session (`cv` = access code version), from extensions older than
//   1.19: good while that access code is still the client's current one.
//
// Sets req.user = { email } and req.speedyApplyEmail (lowercased): the client.
export default async function SpeedyApplyAuth(req, res, next) {
  const decoded = verifyAuthToken(extractToken(req), { audience: SPEEDYAPPLY_AUDIENCE });
  const email = normalizeEmail(decoded?.email);
  const byOperator = typeof decoded?.op === "string" && /^[a-f0-9]{24}$/.test(decoded.op);
  const byAccessCode = !byOperator && Number.isInteger(decoded?.cv) && accessCodeLoginEnabled();
  if (!email || (!byOperator && !byAccessCode)) {
    return res.status(401).json({ error: "unauthorized", message: "Sign in to FlashFire Auto Apply again." });
  }
  try {
    if (byOperator) {
      const operator = await SpeedyApplyOperatorCode.findOne({ _id: decoded.op, isActive: true }).select("email").lean();
      if (!operator) {
        return res.status(401).json({ error: "operator_code_removed", message: "Your operator code was deleted. Ask your admin for a new one." });
      }
      req.speedyApplyOperator = { email: operator.email };
    } else {
      const code = await SpeedyApplyAccessCode.findOne({ email }).select("version expiresAt").lean();
      if (!code || code.version !== decoded.cv || code.expiresAt <= new Date()) {
        return res.status(401).json({ error: "access_code_changed", message: "The access code changed. Sign in with the new code from the dashboard." });
      }
    }
  } catch (err) {
    console.error("[speedyapply-auth] code lookup failed:", err?.message || err);
    return res.status(503).json({ error: "auth_unavailable" });
  }
  req.user = { email };
  req.speedyApplyEmail = email;
  next();
}
