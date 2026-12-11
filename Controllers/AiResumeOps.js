// Operator view and settings for per-client resume optimization
// (Schema_Models/AiResumeConfig.js): which engine writes a client's resumes
// and the client's own prompt. All routes are behind requireOpsKey.
//
//   GET /ops/ai-resume/overview         every client, their engine and queue counts
//   GET /ops/ai-resume/config/:email    one client's config and last 20 optimizations
//   PUT /ops/ai-resume/config/:email    save engine and/or prompt

import { JobModel } from "../Schema_Models/JobModel.js";
import {
  AiResumeConfig,
  ENGINES,
  MAX_PROMPT_CHARS,
  resetAgentModeEmailsCache,
} from "../Schema_Models/AiResumeConfig.js";
import { getAllClients } from "../Schema_Models/ClientPaymentLookup.js";
import { startOfCalendarDayIST } from "../Utils/istWindow.js";

const TAG = "[AiResumeOps]";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_UPDATED_BY = 100;
const RECENT_JOBS = 20;

const normEmail = (e) => String(e || "").toLowerCase().trim();
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const emptyQueue = () => ({ pending: 0, processing: 0, completedToday: 0, failed: 0 });

function configView(email, doc) {
  return {
    email,
    prompt: doc?.prompt || "",
    engine: doc?.engine || "gemini",
    updatedAt: doc?.updatedAt || null,
    updatedBy: doc?.updatedBy || "",
  };
}

/**
 * One pass over jobdbs: per client, how many jobs sit in each queue state,
 * plus how many finished since 00:00 IST today. Keys are lowercased userIDs.
 */
export function queueCountsPipeline(todayStart) {
  const status = "$autoOptimization.status";
  const isStatus = (s) => ({ $cond: [{ $eq: [status, s] }, 1, 0] });
  return [
    {
      $match: {
        $or: [
          { "autoOptimization.status": { $in: ["pending", "processing", "failed"] } },
          { "autoOptimization.status": "completed", "autoOptimization.completedAt": { $gte: todayStart } },
        ],
      },
    },
    {
      $group: {
        _id: { $toLower: { $ifNull: ["$userID", ""] } },
        pending: { $sum: isStatus("pending") },
        processing: { $sum: isStatus("processing") },
        failed: { $sum: isStatus("failed") },
        completedToday: { $sum: isStatus("completed") },
      },
    },
  ];
}

/** Live clients first, then by name (email when unnamed). */
export function sortOverviewRows(rows) {
  return rows.sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1;
    const an = (a.name || a.email).toLowerCase();
    const bn = (b.name || b.email).toLowerCase();
    return an.localeCompare(bn);
  });
}

export function createAiResumeOpsHandlers(deps = {}) {
  const Job = deps.Job || JobModel;
  const Config = deps.Config || AiResumeConfig;
  const listClients = deps.getAllClients || getAllClients;
  const resetCache = deps.resetAgentModeEmailsCache || resetAgentModeEmailsCache;
  const now = deps.now || (() => new Date());

  async function overview(req, res) {
    try {
      const [clients, configs, counts] = await Promise.all([
        listClients(),
        Config.find({}).select("email prompt engine updatedAt updatedBy").lean(),
        Job.aggregate(queueCountsPipeline(startOfCalendarDayIST(now()))),
      ]);
      const configByEmail = new Map((configs || []).map((c) => [normEmail(c.email), c]));
      const countsByEmail = new Map((counts || []).map((c) => [String(c._id || ""), c]));

      const rows = (clients || []).map((client) => {
        const email = normEmail(client.email);
        const cfg = configByEmail.get(email);
        const q = countsByEmail.get(email);
        const prompt = cfg?.prompt || "";
        return {
          email,
          name: client.name || "",
          live: Boolean(client.live),
          engine: cfg?.engine || "gemini",
          hasPrompt: prompt.trim().length > 0,
          promptChars: prompt.length,
          updatedAt: cfg?.updatedAt || null,
          updatedBy: cfg?.updatedBy || "",
          queue: q
            ? { pending: q.pending || 0, processing: q.processing || 0, completedToday: q.completedToday || 0, failed: q.failed || 0 }
            : emptyQueue(),
        };
      });
      sortOverviewRows(rows);

      const totals = { clients: rows.length, gemini: 0, claude: 0, codex: 0, pending: 0 };
      for (const row of rows) {
        totals[row.engine] += 1;
        totals.pending += row.queue.pending;
      }
      return res.status(200).json({ success: true, rows, totals });
    } catch (err) {
      console.error(`${TAG} overview failed:`, err?.message || err);
      return res.status(500).json({ success: false, error: "overview_failed" });
    }
  }

  async function getConfig(req, res) {
    const email = normEmail(req.params?.email);
    if (!EMAIL_RE.test(email)) return res.status(400).json({ success: false, error: "invalid_email" });
    try {
      const [doc, jobs] = await Promise.all([
        Config.findOne({ email }).lean(),
        Job.find({
          userID: new RegExp(`^${escapeRegex(email)}$`, "i"),
          "autoOptimization.status": { $ne: null },
        })
          .select("jobTitle companyName autoOptimization.status autoOptimization.engine autoOptimization.completedAt autoOptimization.error")
          .sort({ _id: -1 })
          .limit(RECENT_JOBS)
          .lean(),
      ]);
      const recentJobs = (jobs || []).map((j) => ({
        _id: String(j._id),
        jobTitle: j.jobTitle || "",
        companyName: j.companyName || "",
        status: j.autoOptimization?.status || null,
        engine: j.autoOptimization?.engine || "",
        completedAt: j.autoOptimization?.completedAt || null,
        error: j.autoOptimization?.error || null,
      }));
      return res.status(200).json({ success: true, config: configView(email, doc), recentJobs });
    } catch (err) {
      console.error(`${TAG} config read failed for ${email}:`, err?.message || err);
      return res.status(500).json({ success: false, error: "config_read_failed" });
    }
  }

  async function putConfig(req, res) {
    const email = normEmail(req.params?.email);
    if (!EMAIL_RE.test(email)) return res.status(400).json({ success: false, error: "invalid_email" });
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

    const set = {};
    if (body.engine !== undefined) {
      const engine = typeof body.engine === "string" ? body.engine.trim().toLowerCase() : "";
      if (!ENGINES.includes(engine)) return res.status(400).json({ success: false, error: "invalid_engine" });
      set.engine = engine;
    }
    if (body.prompt !== undefined) {
      if (typeof body.prompt !== "string") return res.status(400).json({ success: false, error: "invalid_prompt" });
      const prompt = body.prompt.trim();
      if (prompt.length > MAX_PROMPT_CHARS) {
        return res.status(422).json({ success: false, error: "prompt_too_long", maxChars: MAX_PROMPT_CHARS });
      }
      set.prompt = prompt;
    }
    if (typeof body.updatedBy === "string") set.updatedBy = body.updatedBy.trim().slice(0, MAX_UPDATED_BY);

    try {
      const doc = await Config.findOneAndUpdate(
        { email },
        { $set: set, $setOnInsert: { email } },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
      ).lean();
      // The worker must stop (or start) claiming this client's jobs now, not
      // when its 60 second cache runs out.
      resetCache();
      console.log(`${TAG} ${email} saved by ${set.updatedBy || "unknown"}: engine=${doc?.engine}, prompt ${doc?.prompt?.length || 0} chars`);
      return res.status(200).json({ success: true, config: configView(email, doc) });
    } catch (err) {
      console.error(`${TAG} config save failed for ${email}:`, err?.message || err);
      return res.status(500).json({ success: false, error: "config_save_failed" });
    }
  }

  return { overview, getConfig, putConfig };
}

const handlers = createAiResumeOpsHandlers();
export const getAiResumeOverview = handlers.overview;
export const getAiResumeConfigForOps = handlers.getConfig;
export const putAiResumeConfigForOps = handlers.putConfig;
