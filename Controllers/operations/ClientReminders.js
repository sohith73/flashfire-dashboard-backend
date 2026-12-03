// Operator-facing HTTP surface for the "Client Reminders" tab.
//
// Everything here is read/write of ONE ClientReminderConfig document plus a
// couple of read-only lookups (payment email, activity counters). The actual
// delivery logic lives in src/services/clientReminderWorker.js and is shared
// verbatim between the cron and the operator's "Send now" button, so a preview
// or a manual send can never diverge from what the schedule will produce.
//
// Every route in this file sits behind Middlewares/RequireOpsKey.js.

import {
  ClientReminderConfig,
  mergeWithDefaults,
  sanitizeItemsInput,
  getCurrentISTTime
} from "../../Schema_Models/ClientReminderConfig.js";
import {
  REMINDER_ITEMS,
  isReminderItemKey,
  reminderItemMeta
} from "../../Utils/reminderItems.js";
import { ClientPaymentLookup, resolvePaymentEmail } from "../../Schema_Models/ClientPaymentLookup.js";
import { isSmtpConfigured } from "../../Utils/smtpSender.js";
import { CLIENT_MAIL_HOLD_REASON } from "../../Utils/clientMailDays.js";
import {
  runJevBackfill,
  isBackfillRunning,
  countBackfillMails,
  backfillLimit
} from "../../src/services/mailJevBackfill.js";
import { renderReminderEmail } from "../../Utils/reminderTemplates.js";
import { ReminderDelivery } from "../../Schema_Models/ReminderDelivery.js";
import { parseDeliveryQuery, DELIVERY_STATUSES, EFFECTIVE_STATUS } from "../../Utils/reminderDeliveryQuery.js";
import {
  getClientActivityStats,
  getClientLifetimeStats,
  daysSinceLastActivity,
  startOfCalendarDayIST,
  endOfCalendarDayIST
} from "../../Utils/clientActivityStats.js";

const LOG_PREFIX = "[clientReminders]";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY_RETURN = 50;

/**
 * The worker module is imported LAZILY, inside each handler that needs it.
 *
 * Two reasons, both real:
 *   1. Circular import safety. The worker imports the model and the templates;
 *      if it ever grows an import of this controller (a shared helper, a
 *      status endpoint) a top-level import here would produce a half-populated
 *      module object at load time. A dynamic import inside the handler resolves
 *      after both modules have finished evaluating.
 *   2. Load independence. Routes.js pulls this controller in at boot. If the
 *      worker file is mid-edit, missing, or throws on evaluation, the whole
 *      backend must still start — the reminder routes degrade to a 503 rather
 *      than taking the process down.
 */
async function loadWorker() {
  try {
    return await import("../../src/services/clientReminderWorker.js");
  } catch (err) {
    console.error(`${LOG_PREFIX} reminder worker module failed to load:`, err?.message || err);
    return null;
  }
}

/**
 * Mirrors the worker's own ENABLED gate so the UI can tell the operator
 * whether the cron will actually fire, without importing the worker just to
 * read a boolean. Keep the two in step: '1' forces on, '0' forces off,
 * otherwise it follows Render (production) like every other worker here.
 */
function reminderWorkerEnabled() {
  const raw = String(process.env.CLIENT_REMINDERS_ENABLED ?? "").trim();
  if (raw === "1") return true;
  if (raw === "0") return false;
  return Boolean(process.env.RENDER);
}

/**
 * Fire-and-forget catch-up after an operator switches mail auto-reject ON.
 * Rejections that arrived while the client was off were left unclaimed; this
 * applies them through the live path (same gate, claim and conditional update).
 * Imported lazily for the same load-independence reason as the worker above.
 * Never throws into the request: every failure ends in a log line.
 */
function startAutoRejectBackfill(clientEmail) {
  import("../../src/services/mailAutoReject.js")
    .then(({ backfillClientAutoReject }) => backfillClientAutoReject(clientEmail))
    .then((r) => {
      const c = r.counts || {};
      console.log(
        `${LOG_PREFIX} auto-reject backfill for ${clientEmail}: ${r.ok ? "done" : `stopped (${r.reason})`}; ` +
          `considered ${c.considered || 0}, applied ${c.applied || 0}, ambiguous ${c.ambiguous || 0}, ` +
          `no_match ${c.no_match || 0}, skipped ${c.skipped || 0}, already_handled ${c.already_handled || 0}, error ${c.error || 0}`
      );
    })
    .catch((err) => console.error(`${LOG_PREFIX} auto-reject backfill crashed:`, err?.stack || err));
}

/** Pull + validate clientEmail. Returns "" and answers 400 when unusable. */
function readClientEmail(req, res) {
  const raw = String(req?.body?.clientEmail || "").trim().toLowerCase();
  if (!raw) {
    res.status(400).json({ success: false, message: "clientEmail is required" });
    return "";
  }
  if (!EMAIL_RE.test(raw)) {
    res.status(400).json({ success: false, message: "clientEmail is not a valid email address" });
    return "";
  }
  return raw;
}

function fail(res, err, where, message) {
  // Log the whole thing server-side, hand the caller a sentence. Stack traces
  // in an API response are a gift to anyone probing the endpoint.
  console.error(`${LOG_PREFIX} ${where} failed:`, err?.stack || err?.message || err);
  return res.status(500).json({ success: false, message });
}

/**
 * Where a client's reminder email actually goes.
 *
 * dashboardtrackings wins whenever it has an answer — it is owned by the
 * applications-monitor backend and is what finance already maintains. The
 * per-config override exists only for clients that have no tracking doc at all.
 */
async function resolveDestinationEmail(clientEmail, config) {
  let tracking = { paymentEmail: "", matched: false, clientName: "" };
  try {
    tracking = await resolvePaymentEmail(clientEmail);
  } catch (err) {
    console.error(`${LOG_PREFIX} resolvePaymentEmail failed for ${clientEmail}:`, err?.message || err);
  }

  if (tracking.paymentEmail) {
    return {
      resolvedPaymentEmail: tracking.paymentEmail,
      paymentEmailSource: "tracking",
      trackingMatched: tracking.matched === true,
      clientName: tracking.clientName || ""
    };
  }

  const override = String(config?.paymentEmailOverride || "").trim().toLowerCase();
  if (EMAIL_RE.test(override)) {
    return {
      resolvedPaymentEmail: override,
      paymentEmailSource: "override",
      trackingMatched: tracking.matched === true,
      clientName: tracking.clientName || ""
    };
  }

  return {
    resolvedPaymentEmail: "",
    paymentEmailSource: "none",
    trackingMatched: tracking.matched === true,
    clientName: tracking.clientName || ""
  };
}

/** Read a config without creating one. Returns merged defaults for a new client. */
async function readConfig(clientEmail) {
  const doc = await ClientReminderConfig.findOne({ clientEmail }).lean();
  const merged = mergeWithDefaults(doc);
  merged.clientEmail = clientEmail;
  return { doc, merged };
}

/**
 * Read a config, creating it with catalogue defaults when it does not exist.
 * Only the write paths use this — send-now and test both need a document to
 * append history to, whereas the GET route must stay side-effect free.
 */
async function readOrCreateConfig(clientEmail, updatedBy = "") {
  const now = getCurrentISTTime();
  const doc = await ClientReminderConfig.findOneAndUpdate(
    { clientEmail },
    {
      $setOnInsert: {
        clientEmail,
        clientName: "",
        // Every client receives inbox milestone alerts; creating a config row
        // to set a schedule must not silence them. Only an explicit opt-out
        // does that.
        inboxAlertsEnabled: true,
        inboxAlertsOptOut: false,
        paymentEmailOverride: "",
        items: mergeWithDefaults(null).items,
        history: [],
        updatedBy: String(updatedBy || ""),
        createdAt: now,
        updatedAt: now
      }
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  const merged = mergeWithDefaults(doc);
  merged.clientEmail = clientEmail;
  return { doc, merged };
}

/** Today and the trailing seven IST days, as the tab's at-a-glance numbers. */
async function activityPreview(clientEmail) {
  const now = new Date();
  const todayFrom = startOfCalendarDayIST(now);
  const todayTo = endOfCalendarDayIST(now);
  const weekFrom = startOfCalendarDayIST(new Date(todayFrom.getTime() - 6 * DAY_MS));

  const [today, week] = await Promise.all([
    getClientActivityStats(clientEmail, { from: todayFrom, to: todayTo }),
    getClientActivityStats(clientEmail, { from: weekFrom, to: todayTo })
  ]);

  return {
    today: { added: today.addedCount, applied: today.appliedCount },
    week: { added: week.addedCount, applied: week.appliedCount }
  };
}

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/get                                      */
/* ------------------------------------------------------------------ */

export const getClientReminderConfig = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;

  try {
    const { merged } = await readConfig(clientEmail);
    const destination = await resolveDestinationEmail(clientEmail, merged);

    // Show the operator the tracked client name when the config has not been
    // saved with one yet, so the tab is not blank for an unconfigured client.
    if (!merged.clientName && destination.clientName) merged.clientName = destination.clientName;

    const [preview, backfillMails] = await Promise.all([
      activityPreview(clientEmail),
      countBackfillMails(clientEmail)
    ]);

    return res.status(200).json({
      success: true,
      data: {
        config: merged,
        catalogue: REMINDER_ITEMS,
        resolvedPaymentEmail: destination.resolvedPaymentEmail,
        paymentEmailSource: destination.paymentEmailSource,
        trackingMatched: destination.trackingMatched,
        smtpConfigured: isSmtpConfigured(),
        workerEnabled: reminderWorkerEnabled(),
        preview,
        // What "Run Jev on previous mails" would read for this client.
        jevBackfill: {
          mails: Math.min(backfillMails, backfillLimit()),
          totalMails: backfillMails,
          running: isBackfillRunning(clientEmail)
        }
      }
    });
  } catch (err) {
    return fail(res, err, "getClientReminderConfig", "Failed to load reminder settings");
  }
};

/* ------------------------------------------------------------------ */
/* PUT /operations/reminders                                           */
/* ------------------------------------------------------------------ */

export const updateClientReminderConfig = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;

  try {
    const { items, updatedBy, clientName, inboxAlertsEnabled, mailAutoRejectEnabled, jevWatchEnabled } = req.body || {};

    const existing = await ClientReminderConfig.findOne({ clientEmail }).lean();
    const sanitized = sanitizeItemsInput(items, existing?.items || []);

    const now = getCurrentISTTime();
    const set = {
      items: sanitized,
      updatedBy: String(updatedBy || "").slice(0, 120),
      updatedAt: now
    };
    if (clientName !== undefined) set.clientName = String(clientName || "").slice(0, 200);
    // The toggle is now an opt-OUT switch: alerts are on for everyone, and
    // turning this off is what records the client as opted out. Both fields
    // are written together so the stored row never contradicts itself.
    // Strict === true: a stray string must not read as "switch this client on".
    if (inboxAlertsEnabled !== undefined) {
      set.inboxAlertsEnabled = inboxAlertsEnabled === true;
      set.inboxAlertsOptOut = inboxAlertsEnabled !== true;
    }
    // Auto-reject from mail. Off by default; strict === true, same reason.
    if (mailAutoRejectEnabled !== undefined) {
      set.mailAutoRejectEnabled = mailAutoRejectEnabled === true;
    }
    // Jev watch Discord card. Off by default; strict === true, same reason.
    if (jevWatchEnabled !== undefined) {
      set.jevWatchEnabled = jevWatchEnabled === true;
    }

    const saved = await ClientReminderConfig.findOneAndUpdate(
      { clientEmail },
      { $set: set, $setOnInsert: { clientEmail, createdAt: now, history: [] } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    const merged = mergeWithDefaults(saved);
    merged.clientEmail = clientEmail;

    // Switched from off (or never set) to on: catch up on the rejections that
    // arrived meanwhile. Not awaited; the save has already succeeded.
    const autoRejectTurnedOn = set.mailAutoRejectEnabled === true && existing?.mailAutoRejectEnabled !== true;
    if (autoRejectTurnedOn) startAutoRejectBackfill(clientEmail);

    return res.status(200).json({
      success: true,
      data: { config: merged, autoRejectBackfill: autoRejectTurnedOn ? "started" : null }
    });
  } catch (err) {
    return fail(res, err, "updateClientReminderConfig", "Failed to save reminder settings");
  }
};

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/auto-reject                              */
/* ------------------------------------------------------------------ */

/**
 * Switch mail auto-reject on or off for one client, and nothing else.
 *
 * The clients-tracking "Client Mails" tab calls this server to server. It is
 * narrower than PUT /operations/reminders on purpose: that one rewrites the
 * reminder items too, and a one-field switch has no business touching them.
 *
 * The off-to-on flip is read from the update's own pre-image (new: false), so
 * two clicks racing each other start the catch-up once, not twice. A client
 * with no config yet is created with the catalogue defaults, same as the PUT.
 *
 * Body: { clientEmail, enabled: boolean, updatedBy? }
 * 200 { success, data: { clientEmail, mailAutoRejectEnabled, autoRejectBackfill: "started" | null } }
 * 400 bad email or `enabled` not a boolean. 500 on a DB failure.
 */
export const setClientMailAutoReject = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;
  const { enabled, updatedBy } = req.body || {};
  if (enabled !== true && enabled !== false) {
    return res.status(400).json({ success: false, message: "enabled must be true or false" });
  }

  try {
    const now = getCurrentISTTime();
    const before = await ClientReminderConfig.findOneAndUpdate(
      { clientEmail },
      {
        $set: { mailAutoRejectEnabled: enabled, updatedBy: String(updatedBy || "").slice(0, 120), updatedAt: now },
        $setOnInsert: { clientEmail, createdAt: now, history: [], items: sanitizeItemsInput([], []) }
      },
      { upsert: true, new: false, setDefaultsOnInsert: true }
    ).lean();

    const turnedOn = enabled === true && before?.mailAutoRejectEnabled !== true;
    if (turnedOn) startAutoRejectBackfill(clientEmail);

    return res.status(200).json({
      success: true,
      data: { clientEmail, mailAutoRejectEnabled: enabled, autoRejectBackfill: turnedOn ? "started" : null }
    });
  } catch (err) {
    return fail(res, err, "setClientMailAutoReject", "Failed to save the auto-reject setting");
  }
};

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/jev-backfill                             */
/* ------------------------------------------------------------------ */

/**
 * Run Jev over this client's previously scanned mails and post the result to
 * the Jev watch Discord channel. The switch only covers new mail; this is the
 * one-off look back. Read-only (mailJevBackfill.js): no client email, no card
 * moved. Answers 202 straight away; Discord gets the result in a minute or two.
 */
export const runClientJevBackfill = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;

  try {
    if (isBackfillRunning(clientEmail)) {
      return res.status(409).json({ success: false, message: "Jev is already reading this client's previous mails" });
    }
    const total = await countBackfillMails(clientEmail);
    if (!total) {
      return res.status(404).json({ success: false, message: "No scanned mail for this client yet" });
    }
    const limit = backfillLimit(req.body?.limit);
    const { merged } = await readConfig(clientEmail);
    const requestedBy = String(req.body?.updatedBy || "").slice(0, 120);

    // Not awaited: 500 mails take a minute or two. runJevBackfill never
    // throws and takes the per-client lock synchronously, so a second click
    // in the meantime gets the 409 above.
    runJevBackfill({ clientEmail, client: { name: merged.clientName }, limit, requestedBy }).catch((err) =>
      console.error(`${LOG_PREFIX} jev backfill crashed:`, err?.stack || err)
    );

    return res.status(202).json({
      success: true,
      data: { mails: Math.min(total, limit), totalMails: total }
    });
  } catch (err) {
    return fail(res, err, "runClientJevBackfill", "Could not start the Jev run");
  }
};

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/payment-email                            */
/* ------------------------------------------------------------------ */

export const setClientReminderPaymentEmail = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;

  try {
    const raw = String(req.body?.paymentEmail ?? "").trim().toLowerCase();
    // "" is an explicit clear, not an error. Anything else must look like an
    // address before we let it become a delivery destination.
    if (raw && !EMAIL_RE.test(raw)) {
      return res.status(400).json({ success: false, message: "paymentEmail is not a valid email address" });
    }

    const updatedBy = String(req.body?.updatedBy || "").slice(0, 120);

    // Match a tracking doc exactly the way resolvePaymentEmail does, so the
    // write lands on the same document the read will later find.
    const anyOf = [new RegExp(`^${clientEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")];
    const tracking = await ClientPaymentLookup.findOne({
      $or: [{ email: { $in: anyOf } }, { "gmailCredentials.email": { $in: anyOf } }]
    })
      .select("_id email name")
      .lean();

    if (tracking?._id) {
      await ClientPaymentLookup.updateOne({ _id: tracking._id }, { $set: { paymentEmail: raw } });
      // Clear any stale override so the two sources cannot disagree later.
      await ClientReminderConfig.updateOne(
        { clientEmail },
        { $set: { paymentEmailOverride: "", updatedBy, updatedAt: getCurrentISTTime() } }
      );
      return res.status(200).json({ success: true, paymentEmail: raw, source: "tracking" });
    }

    const now = getCurrentISTTime();
    await ClientReminderConfig.findOneAndUpdate(
      { clientEmail },
      {
        $set: { paymentEmailOverride: raw, updatedBy, updatedAt: now },
        $setOnInsert: {
          clientEmail,
          items: mergeWithDefaults(null).items,
          history: [],
          createdAt: now
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    return res.status(200).json({ success: true, paymentEmail: raw, source: "override" });
  } catch (err) {
    return fail(res, err, "setClientReminderPaymentEmail", "Failed to save the payment email");
  }
};

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/send-now                                 */
/* ------------------------------------------------------------------ */

export const sendClientReminderNow = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;

  try {
    const itemKey = String(req.body?.itemKey || "").trim();
    if (!isReminderItemKey(itemKey)) {
      return res.status(400).json({ success: false, message: "itemKey is not a known reminder item" });
    }

    const worker = await loadWorker();
    if (!worker?.deliverReminder) {
      return res.status(503).json({ success: false, message: "Reminder delivery is temporarily unavailable" });
    }

    const updatedBy = String(req.body?.updatedBy || "").slice(0, 120);
    const { merged } = await readOrCreateConfig(clientEmail, updatedBy);

    // A channel override narrows what the operator sees on screen. Absent
    // means "use the item's saved channels". Email is the only channel.
    const rawChannels = req.body?.channels;
    const channelsOverride =
      rawChannels && typeof rawChannels === "object" ? { email: rawChannels.email === true } : null;

    const result = await worker.deliverReminder({
      config: merged,
      itemKey,
      trigger: updatedBy ? `manual:${updatedBy}` : "manual",
      force: req.body?.force === true,
      channelsOverride,
      now: new Date()
    });

    // Sunday: client mail is held (Utils/clientMailDays.js). Say so plainly
    // instead of reporting a successful "skipped".
    if (result?.reason === CLIENT_MAIL_HOLD_REASON) {
      return res.status(409).json({
        success: false,
        code: CLIENT_MAIL_HOLD_REASON,
        message: "No client emails go out on Sundays (IST). This one sends on Monday."
      });
    }

    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "sendClientReminderNow", "Failed to send the reminder");
  }
};

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/preview                                  */
/* ------------------------------------------------------------------ */

export const previewClientReminder = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;

  try {
    const itemKey = String(req.body?.itemKey || "").trim();
    const meta = reminderItemMeta(itemKey);
    if (!meta) {
      return res.status(400).json({ success: false, message: "itemKey is not a known reminder item" });
    }

    // reportWindowFor comes from the worker on purpose. If the preview computed
    // its own window it would drift from the scheduled send the first time
    // anyone touched either definition, and the operator would be approving
    // copy the client never receives.
    const worker = await loadWorker();
    if (!worker?.reportWindowFor) {
      return res.status(503).json({ success: false, message: "Reminder preview is temporarily unavailable" });
    }

    const now = new Date();
    const windowSpec = worker.reportWindowFor(itemKey, now);
    const from = windowSpec?.from instanceof Date ? windowSpec.from : startOfCalendarDayIST(now);
    const to = windowSpec?.to instanceof Date ? windowSpec.to : endOfCalendarDayIST(now);
    const label = String(windowSpec?.label || "");

    const { merged } = await readConfig(clientEmail);
    const destination = await resolveDestinationEmail(clientEmail, merged);
    const clientName = merged.clientName || destination.clientName || "";

    const [stats, lifetime] = await Promise.all([
      getClientActivityStats(clientEmail, { from, to }),
      getClientLifetimeStats(clientEmail)
    ]);

    const extra = {};
    if (itemKey === "inactivity_alert") {
      const item = merged.items.find((i) => i.key === "inactivity_alert");
      const days = await daysSinceLastActivity(clientEmail, Math.max(item?.inactivityDays || 3, 30));
      extra.days = days;
    }

    const payload = {
      kind: itemKey,
      client: { name: clientName, email: clientEmail },
      stats,
      lifetime,
      period: { label, from, to },
      extra
    };

    const email = renderReminderEmail(payload);
    if (!email) {
      return res.status(400).json({ success: false, message: "No template is registered for that item" });
    }

    return res.status(200).json({
      success: true,
      subject: email?.subject || "",
      html: email?.html || "",
      text: email?.text || "",
      isEmpty: stats.isEmpty === true,
      window: { from, to, label }
    });
  } catch (err) {
    return fail(res, err, "previewClientReminder", "Failed to build the reminder preview");
  }
};

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/history                                  */
/* ------------------------------------------------------------------ */

export const getClientReminderHistory = async (req, res) => {
  const clientEmail = readClientEmail(req, res);
  if (!clientEmail) return undefined;

  try {
    const rawLimit = Number(req.body?.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(MAX_HISTORY_RETURN, Math.max(1, Math.floor(rawLimit)))
      : MAX_HISTORY_RETURN;

    const doc = await ClientReminderConfig.findOne({ clientEmail }).select("history").lean();
    const history = mergeWithDefaults({ history: doc?.history || [] }).history.slice(0, limit);

    return res.status(200).json({ success: true, history });
  } catch (err) {
    return fail(res, err, "getClientReminderHistory", "Failed to load reminder history");
  }
};

/* ------------------------------------------------------------------ */
/* POST /operations/reminders/deliveries                               */
/* ------------------------------------------------------------------ */

/**
 * One client's reminder history, newest first and paginated, from the
 * ReminderDelivery log, plus when each enabled item is next scheduled.
 *
 * Body: { clientEmail, status?, itemKey?, from?, to?, page?, pageSize? }
 *   status  all | sent | failed | skipped ("delivered" is read as "sent")
 *   from/to IST calendar days, "YYYY-MM-DD", both inclusive
 *
 * Always answers the same shape:
 *   { success, rows, page, pageSize, total, totalPages,
 *     counts: { sent, failed, skipped },  same filters, any status
 *     scheduled: [{ itemKey, at, dueNow, activityGated, autoOnThreshold }] }
 */
export const listReminderDeliveries = async (req, res) => {
  const q = parseDeliveryQuery(req.body || {}, isReminderItemKey);
  if (!q.ok) return res.status(400).json({ success: false, message: q.message });

  try {
    const [rows, total, grouped, config, worker] = await Promise.all([
      ReminderDelivery.find(q.filter)
        .sort({ at: -1, _id: -1 })
        .skip((q.page - 1) * q.pageSize)
        .limit(q.pageSize)
        .lean(),
      ReminderDelivery.countDocuments(q.filter),
      ReminderDelivery.aggregate([{ $match: q.countsFilter }, { $group: { _id: EFFECTIVE_STATUS, n: { $sum: 1 } } }]),
      ClientReminderConfig.findOne({ clientEmail: q.filter.clientEmail }).select("clientEmail items").lean(),
      loadWorker()
    ]);

    const counts = Object.fromEntries(DELIVERY_STATUSES.map((s) => [s, 0]));
    for (const g of grouped) if (g._id in counts) counts[g._id] = g.n;

    // No config row means the worker has not picked this client up yet, so
    // nothing is scheduled. Never show the catalogue defaults as a promise.
    const now = new Date();
    const scheduled = [];
    if (config && worker?.nextScheduledSend) {
      for (const item of mergeWithDefaults(config).items) {
        const meta = reminderItemMeta(item.key);
        const next = worker.nextScheduledSend(item, meta, now);
        if (next) {
          scheduled.push({
            ...next,
            activityGated: meta.activityGated === true,
            autoOnThreshold: item.autoOnThreshold === true
          });
        }
      }
    }

    return res.status(200).json({
      success: true,
      rows: rows.map(({ _id, ...row }) => ({ id: String(_id), ...row })),
      page: q.page,
      pageSize: q.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / q.pageSize)),
      counts,
      scheduled
    });
  } catch (err) {
    return fail(res, err, "listReminderDeliveries", "Failed to load reminder history");
  }
};

export default {
  getClientReminderConfig,
  listReminderDeliveries,
  updateClientReminderConfig,
  setClientReminderPaymentEmail,
  sendClientReminderNow,
  previewClientReminder,
  getClientReminderHistory
};
