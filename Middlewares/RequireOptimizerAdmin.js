import crypto from "crypto";
import { extractToken } from "../Utils/AuthToken.js";

// Admin gate for calls from the admin panel (Admin Control Center). Its token is
// issued by the optimizer service (gemini-resume), which can use a different
// JWT_SECRET than this backend, so the token is checked by asking that service.
// The answer carries the user's role as it is now, not as it was at sign-in.
//
// A good answer is kept for a minute so one page load is one lookup.
//
// Sets req.adminUser = { username, email, role }.

const CACHE_MS = 60 * 1000;
const CACHE_MAX = 200;
const TIMEOUT_MS = 20 * 1000; // the optimizer can be waking up
const cache = new Map();

const keyOf = (token) => crypto.createHash("sha256").update(token).digest("hex");

export default async function RequireOptimizerAdmin(req, res, next) {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ error: "Sign in to the admin panel first." });

  const key = keyOf(token);
  const hit = cache.get(key);
  let user = hit && hit.until > Date.now() ? hit.user : null;

  if (!user) {
    cache.delete(key);
    const base = String(process.env.RESUME_API_URL || "").trim().replace(/\/+$/, "");
    if (!base) {
      console.error("[optimizer-admin] RESUME_API_URL is not set, admin calls cannot be checked");
      return res.status(503).json({ error: "The admin check is not configured on the server (RESUME_API_URL)." });
    }
    let answer;
    try {
      answer = await fetch(`${base}/api/validate-session`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (answer.ok) user = (await answer.json())?.user || null;
    } catch (err) {
      console.error("[optimizer-admin] check failed:", err?.message || err);
      return res.status(503).json({ error: "Could not check your admin session. Try again in a moment." });
    }
    if (answer.status >= 500 || answer.status === 404 || answer.status === 429) {
      console.error("[optimizer-admin] check answered HTTP", answer.status);
      return res.status(503).json({ error: "Could not check your admin session. Try again in a moment." });
    }
    if (!user) return res.status(401).json({ error: "Your admin session ended. Sign in again." });
  }

  if (user.role !== "admin") return res.status(403).json({ error: "Admin access required." });
  if (!cache.has(key)) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { user, until: Date.now() + CACHE_MS });
  }
  req.adminUser = { username: user.username || "", email: user.email || "", role: user.role };
  next();
}
