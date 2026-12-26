// Operator codes for the FlashFire Auto Apply (SpeedyApply) extension, and the
// log of who applied to what. Admin panel only: every route runs behind
// Middlewares/RequireOptimizerAdmin.js.
//
//   GET    /api/autofill-operator-codes                 { codes: [...] } with application counts
//   POST   /api/autofill-operator-codes                 { email } -> 201 { code }
//   DELETE /api/autofill-operator-codes/:id             ends every session opened with the code
//   GET    /api/autofill-operator-codes/applications    ?operator=&before=&limit= -> { applications, operators, nextBefore }

import mongoose from "mongoose";
import { SpeedyApplyOperatorCode } from "../../Schema_Models/SpeedyApplyOperatorCode.js";
import { SpeedyApplyApplication } from "../../Schema_Models/SpeedyApplyApplication.js";
import { generateOperatorCode, normalizeOperatorEmail } from "../../Utils/speedyApplyOperator.js";

const CODE_TRIES = 10;
const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;

const publicCode = (doc, stats) => ({
  id: String(doc._id),
  code: doc.code,
  email: doc.email,
  createdAt: doc.createdAt,
  createdBy: doc.createdBy || "",
  lastUsedAt: doc.lastUsedAt || null,
  applications: stats?.total || 0,
  applicationsToday: stats?.today || 0,
  lastAppliedAt: stats?.last || null,
});

// Midnight in India, where the team works.
function startOfIstDay(now = new Date()) {
  const IST_MS = 5.5 * 60 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  return new Date(Math.floor((now.getTime() + IST_MS) / DAY_MS) * DAY_MS - IST_MS);
}

export async function listOperatorCodes(_req, res) {
  try {
    const codes = await SpeedyApplyOperatorCode.find({ isActive: true }).sort({ createdAt: -1 }).lean();
    const today = startOfIstDay();
    const stats = await SpeedyApplyApplication.aggregate([
      { $match: { operatorEmail: { $in: codes.map((c) => c.email) } } },
      {
        $group: {
          _id: "$operatorEmail",
          total: { $sum: 1 },
          today: { $sum: { $cond: [{ $gte: ["$appliedAt", today] }, 1, 0] } },
          last: { $max: "$appliedAt" },
        },
      },
    ]);
    const byEmail = new Map(stats.map((s) => [s._id, s]));
    res.set("Cache-Control", "no-store");
    return res.status(200).json({ codes: codes.map((c) => publicCode(c, byEmail.get(c.email))) });
  } catch (err) {
    console.error("[autofill-operators] list failed:", err?.message || err);
    return res.status(500).json({ error: "Could not load the operator codes." });
  }
}

export async function createOperatorCode(req, res) {
  const email = normalizeOperatorEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: "Enter the operator's email." });

  try {
    if (await SpeedyApplyOperatorCode.exists({ email, isActive: true })) {
      return res.status(409).json({ error: `${email} already has a code. Delete it first to make a new one.` });
    }
    for (let i = 0; i < CODE_TRIES; i++) {
      try {
        const doc = await SpeedyApplyOperatorCode.create({
          code: generateOperatorCode(),
          email,
          createdBy: String(req.adminUser?.username || "").slice(0, 200),
        });
        res.set("Cache-Control", "no-store");
        return res.status(201).json({ code: publicCode(doc) });
      } catch (err) {
        if (err?.code !== 11000) throw err;
        // Two admins made one for the same person at once: theirs won.
        if (err.keyPattern?.email) {
          return res.status(409).json({ error: `${email} already has a code. Delete it first to make a new one.` });
        }
        // The number is taken (deleted codes stay reserved): draw another.
      }
    }
    return res.status(503).json({ error: "Could not find a free code. Try again." });
  } catch (err) {
    console.error("[autofill-operators] create failed:", err?.message || err);
    return res.status(500).json({ error: "Could not make a code." });
  }
}

export async function deleteOperatorCode(req, res) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error: "Unknown code." });
  try {
    const r = await SpeedyApplyOperatorCode.updateOne(
      { _id: id, isActive: true },
      { $set: { isActive: false, deactivatedAt: new Date() } }
    );
    if (!r.matchedCount) return res.status(404).json({ error: "That code is already deleted." });
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("[autofill-operators] delete failed:", err?.message || err);
    return res.status(500).json({ error: "Could not delete the code." });
  }
}

export async function listOperatorApplications(req, res) {
  const limit = Math.min(PAGE_MAX, Math.max(1, parseInt(req.query.limit, 10) || PAGE_DEFAULT));
  const filter = {};
  if (req.query.operator) {
    const operator = normalizeOperatorEmail(req.query.operator);
    if (!operator) return res.status(400).json({ error: "Unknown operator." });
    filter.operatorEmail = operator;
  }
  if (req.query.before) {
    if (!mongoose.isValidObjectId(req.query.before)) return res.status(400).json({ error: "Bad page marker." });
    filter._id = { $lt: new mongoose.Types.ObjectId(String(req.query.before)) };
  }
  try {
    const [rows, operators] = await Promise.all([
      SpeedyApplyApplication.find(filter).sort({ _id: -1 }).limit(limit + 1).lean(),
      SpeedyApplyApplication.distinct("operatorEmail"), // includes people whose code was deleted
    ]);
    const page = rows.slice(0, limit);
    return res.status(200).json({
      applications: page.map((a) => ({
        id: String(a._id),
        operatorEmail: a.operatorEmail,
        clientEmail: a.clientEmail,
        company: a.company,
        jobTitle: a.jobTitle,
        url: a.url,
        portal: a.portal,
        source: a.source,
        appliedAt: a.appliedAt,
      })),
      operators: operators.sort(),
      nextBefore: rows.length > limit ? String(page[page.length - 1]._id) : null,
    });
  } catch (err) {
    console.error("[autofill-operators] applications failed:", err?.message || err);
    return res.status(500).json({ error: "Could not load the applications." });
  }
}
