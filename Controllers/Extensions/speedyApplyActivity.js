import { cleanFillReport, recordActivity } from "../../Utils/autofillActivity.js";

// POST /extension/speedyapply/activity   (SpeedyApplyAuth)
// Body: { url, board, jobTitle, company, version, filled, error, missed: [{ label, required, inProfile, file }] }
// One autofill run. Field names only, never what was filled in. The client and the
// operator come from the session.
export async function logSpeedyApplyActivity(req, res) {
  if (!req.speedyApplyEmail) return res.status(401).json({ error: "unauthorized" });
  const row = cleanFillReport(req.body);
  if (!row) return res.status(400).json({ error: "invalid_report" });
  try {
    await recordActivity(req.speedyApplyEmail, { ...row, by: req.speedyApplyOperator?.email || "" });
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error("[autofill-activity] could not log a run:", err?.message || err);
    return res.status(500).json({ error: "log_failed" });
  }
}
