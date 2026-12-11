import mongoose from "mongoose";

// Per-client resume optimization settings: the client's own instructions and
// which engine writes their optimized resumes.
//
//   gemini         the background worker (src/services/autoOptimizationWorker.js)
//   claude, codex  an external agent session claims jobs through
//                  /ai-resume/agent/* (Controllers/AiResumeAgent.js) and uploads
//                  the result. The worker skips these clients entirely.
//
// A client with no document here is on gemini with no extra prompt, which is
// how every client behaved before this collection existed.

export const ENGINES = Object.freeze(["gemini", "claude", "codex"]);
export const AGENT_ENGINES = Object.freeze(["claude", "codex"]);
export const MAX_PROMPT_CHARS = 6000;

const aiResumeConfigSchema = new mongoose.Schema(
  {
    email: { type: String, lowercase: true, trim: true, unique: true, required: true },
    prompt: { type: String, default: "", maxlength: MAX_PROMPT_CHARS },
    engine: { type: String, enum: ENGINES, default: "gemini" },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true, collection: "airesumeconfigs" }
);

export const AiResumeConfig =
  mongoose.models.AiResumeConfig || mongoose.model("AiResumeConfig", aiResumeConfigSchema);

const normEmail = (e) => String(e || "").toLowerCase().trim();

/**
 * The client's config, or null when they never got one (gemini, no prompt).
 * Throws on a DB error so the caller decides; a silent null would drop the
 * client's instructions without anyone noticing.
 */
export async function getAiResumeConfig(email) {
  const key = normEmail(email);
  if (!key) return null;
  return AiResumeConfig.findOne({ email: key }).lean();
}

// The worker asks on every poll (every few seconds), so the set is cached.
// A config change waits at most this long, or not at all when the change goes
// through PUT /ops/ai-resume/config/:email, which resets the cache.
const AGENT_EMAILS_TTL_MS = 60 * 1000;
let agentEmailsCache = { at: 0, set: null };

/**
 * Emails of clients whose resumes are written by an agent (claude or codex).
 * Throws on a DB error: the worker must skip the tick rather than claim an
 * agent client's job because the lookup failed.
 * @returns {Promise<Set<string>>}
 */
export async function agentModeEmails({ now = Date.now() } = {}) {
  if (agentEmailsCache.set && now - agentEmailsCache.at < AGENT_EMAILS_TTL_MS) {
    return agentEmailsCache.set;
  }
  const docs = await AiResumeConfig.find({ engine: { $in: AGENT_ENGINES } }).select("email").lean();
  const set = new Set((docs || []).map((d) => normEmail(d.email)).filter(Boolean));
  agentEmailsCache = { at: now, set };
  return set;
}

export function resetAgentModeEmailsCache() {
  agentEmailsCache = { at: 0, set: null };
}
