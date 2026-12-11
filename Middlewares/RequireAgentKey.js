// Shared-secret gate for the /ai-resume/agent/* routes, the ones an external
// Claude Code or Codex session calls to claim a job and upload its resume.
//
// Separate from the ops key on purpose: the agent key gets pasted into an
// agent session, so it must not also open the operator routes (client
// reminders, autopilot credentials). There is no default either; with
// AI_RESUME_AGENT_KEY unset the routes answer 503 rather than run open.

import crypto from "crypto";

const sha256 = (value) => crypto.createHash("sha256").update(String(value), "utf8").digest();

// Hashing both sides first gives equal-length buffers, so timingSafeEqual
// never throws and the comparison leaks nothing, not even the key length.
export function agentKeyMatches(presented, expected) {
  if (typeof presented !== "string" || !presented || !expected) return false;
  return crypto.timingSafeEqual(sha256(presented), sha256(expected));
}

/**
 * Express middleware. Reads the key from `x-agent-key`. Never logs it.
 */
export default function requireAgentKey(req, res, next) {
  const expected = process.env.AI_RESUME_AGENT_KEY || "";
  if (!expected) {
    console.error(`[requireAgentKey] AI_RESUME_AGENT_KEY is not set; refused ${req?.method || "?"} ${req?.originalUrl || req?.url || "?"}`);
    return res.status(503).json({ success: false, error: "agent_key_not_configured" });
  }
  if (!agentKeyMatches(req?.headers?.["x-agent-key"], expected)) {
    console.warn(`[requireAgentKey] rejected ${req?.method || "?"} ${req?.originalUrl || req?.url || "?"}`);
    return res.status(401).json({ success: false, error: "unauthorized" });
  }
  return next();
}

export { requireAgentKey };
