// SpeedyApply profile sync — save + load a client's autofill data, keyed by the
// client identified in the JWT that /extension/speedyapply/login issued.
//
// Auth: Middlewares/SpeedyApplyAuth.js runs first on both routes. It verifies the
// Bearer token and the access code it was signed with, and sets
// req.speedyApplyEmail. That email is the owner — a client can only ever
// read/write their own SpeedyApply data, regardless of any email in the body.
//
// Synced payloads: profile, settings, resume, tracker, learned, savedAnswers,
// apiKey, portalCreds. Every one of them is optional on write; only the keys actually present
// in the body are touched, so a settings-only save never wipes the stored profile.

import dotenv from "dotenv";
import { SpeedyApplyProfile } from "../../Schema_Models/SpeedyApplyProfile.js";
import { ProfileModel } from "../../Schema_Models/ProfileModel.js";
import { UserModel } from "../../Schema_Models/UserModel.js";
import { uploadFile } from "../../Utils/storageService.js";
import { getPresignedUrl } from "../../Utils/r2Storage.js";
import { encrypt, decrypt } from "../../Utils/CryptoHelper.js";
import { buildSeedProfile, mergeSeed } from "../../Utils/speedyApplySeed.js";
import { SpeedyApplyOperatorCode } from "../../Schema_Models/SpeedyApplyOperatorCode.js";
import { SpeedyApplyApplication } from "../../Schema_Models/SpeedyApplyApplication.js";
import { applicationsFromTracker } from "../../Utils/speedyApplyOperator.js";
import { cleanPortalCreds, encryptPortalCreds, decryptPortalCreds } from "../../Utils/speedyApplyPortalCreds.js";

dotenv.config();

// Hard cap on the stored tracker so one client can never grow the document
// toward Mongo's 16 MB ceiling. Entries arrive newest-first from the extension.
const TRACKER_MAX = 2000;
// Same idea for learned aliases — the extension caps at 250, this is the backstop.
const LEARNED_MAX = 1000;
// Saved answers: the extension caps at 300 (content/saved-answers.js).
const SAVED_ANSWERS_MAX = 500;
const SAVED_ANSWER_KINDS = new Set(["text", "select", "radio", "checkbox", "listbox"]);

const sanitize = (s) => String(s || "").replace(/[^a-z0-9._-]/gi, "_");

// ---- Gemini key at rest -----------------------------------------------------
// The key is a real credential, so it is AES-encrypted before it touches the DB.
// If the crypto env is misconfigured we fall back to plaintext rather than
// losing the client's key — the failure is logged loudly instead.

function encryptApiKey(plain) {
  const key = String(plain || "");
  if (!key) return { apiKeyEnc: "", apiKey: "" };
  try {
    return { apiKeyEnc: encrypt(key), apiKey: "" };
  } catch (e) {
    console.error("[speedyapply] apiKey encryption failed, storing plaintext:", e?.message || e);
    return { apiKeyEnc: "", apiKey: key };
  }
}

function decryptApiKey(doc) {
  if (doc?.apiKeyEnc) {
    try {
      return decrypt(doc.apiKeyEnc);
    } catch (e) {
      console.error("[speedyapply] apiKey decryption failed:", e?.message || e);
      return "";
    }
  }
  return doc?.apiKey || ""; // legacy plaintext row
}

// ---- Job-site logins at rest ----------------------------------------------
// The client's passwords for Workday, iCIMS... Unlike the Gemini key there is no
// plaintext fallback: if encryption fails the save is refused.

function readPortalCreds(doc) {
  try {
    return decryptPortalCreds(doc?.portalCredsEnc, decrypt);
  } catch (e) {
    console.error("[speedyapply] portalCreds decryption failed:", e?.message || e);
    return null;
  }
}

// storeResume: given the resume payload the extension sends, upload its bytes to
// R2 and return the LIGHT metadata to persist (name, size, mimeType, r2Key) —
// never the base64. If R2 fails, fall back to keeping the base64 inline so the
// client never loses their resume. A metadata-only payload (already has r2Key,
// no base64) is stored unchanged.
async function storeResume(resume, email) {
  if (!resume || typeof resume !== "object") return resume;
  const base64 = typeof resume.base64 === "string" ? resume.base64 : "";
  if (!base64) return resume; // nothing new to upload (metadata-only re-save)

  try {
    const buffer = Buffer.from(base64, "base64");
    const result = await uploadFile(buffer, {
      folder: "speedyapply/resumes",
      filename: resume.name || "resume.pdf",
      contentType: resume.mimeType || "application/pdf",
      clientName: sanitize(email),
      fileType: "resume"
    });
    if (result?.key) {
      return { name: resume.name || "resume.pdf", size: resume.size || buffer.length, mimeType: resume.mimeType || "application/pdf", r2Key: result.key };
    }
    console.warn("[speedyapply] R2 upload returned no key; keeping base64 inline");
    return resume;
  } catch (e) {
    console.error("[speedyapply] R2 resume upload failed, keeping base64 inline:", e?.message || e);
    return resume; // resilient fallback
  }
}

// withResumeUrl: attach a fresh presigned download URL when the resume lives in
// R2. getPresignedUrl returns { success, url } (not a bare string), so extract
// the string; tolerate a plain string too in case that ever changes.
async function withResumeUrl(resume) {
  if (!resume || !resume.r2Key) return resume || null;
  try {
    const result = await getPresignedUrl(resume.r2Key, 3600);
    const url = typeof result === "string" ? result : result?.url;
    return url ? { ...resume, url } : resume;
  } catch (e) {
    console.warn("[speedyapply] presign failed:", e?.message || e);
    return resume;
  }
}

// clientEmailFromReq: the lowercased email SpeedyApplyAuth verified, or null
// when the route was mounted without it.
function clientEmailFromReq(req) {
  return req.speedyApplyEmail || null;
}

// Trim the learned-alias map to the most recently seen LEARNED_MAX entries.
// shared/learning.js writes `lastSeen` as a numeric epoch-ms timestamp; the ISO
// fallbacks are only there in case that shape ever changes.
function capLearned(learned) {
  if (!learned || typeof learned !== "object") return learned;
  const keys = Object.keys(learned);
  if (keys.length <= LEARNED_MAX) return learned;
  const stamp = (v) => {
    const raw = v?.lastSeen ?? v?.lastUsed ?? v?.updatedAt;
    if (typeof raw === "number") return raw;
    return Date.parse(raw || 0) || 0;
  };
  const ranked = keys.sort((a, b) => stamp(learned[b]) - stamp(learned[a]));
  const out = {};
  for (const k of ranked.slice(0, LEARNED_MAX)) out[k] = learned[k];
  return out;
}

// The answers a client typed into questions autofill left empty, so the next
// form with the same question fills itself. Stored oldest first, like the
// extension keeps them, so the cap drops the oldest. Malformed entries are
// dropped rather than stored: the extension fills real applications from them.
// `deleted: true` is a tombstone: the client removed that answer, and the
// tombstone stops another device from bringing it back.
function cleanSavedAnswers(list) {
  if (!Array.isArray(list)) return [];
  const str = (v, max) => String(v ?? "").slice(0, max);
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const questionNormalized = str(e.questionNormalized, 250).trim();
    if (questionNormalized.length < 3 || !SAVED_ANSWER_KINDS.has(e.kind)) continue;
    const savedAt = str(e.savedAt, 40);
    if (!Date.parse(savedAt)) continue;
    const base = { questionNormalized, questionText: str(e.questionText, 250), kind: e.kind, savedAt };
    if (e.deleted === true) {
      out.push({ ...base, answer: "", deleted: true });
      continue;
    }
    let answer;
    if (Array.isArray(e.answer)) {
      answer = e.answer.slice(0, 20).map((a) => str(a, 300)).filter((a) => a.trim());
      if (!answer.length) continue;
    } else {
      answer = str(e.answer, 300);
      if (!answer.trim()) continue;
    }
    out.push({ ...base, answer, portal: str(e.portal, 40), host: str(e.host, 200) });
  }
  return out;
}

// Two devices signed in as the same client each push their whole list, so a
// plain overwrite would drop whatever the other device learned. Merge per
// question instead: the newer savedAt wins, and a tie goes to the incoming copy.
// Same rule as mergeSavedAnswerLists in the extension's shared/storage.js.
function mergeSavedAnswers(stored, incoming) {
  const byQuestion = new Map();
  for (const e of [...cleanSavedAnswers(stored), ...cleanSavedAnswers(incoming)]) {
    const prev = byQuestion.get(e.questionNormalized);
    if (!prev || Date.parse(e.savedAt) >= Date.parse(prev.savedAt)) byQuestion.set(e.questionNormalized, e);
  }
  const merged = [...byQuestion.values()].sort((a, b) => Date.parse(a.savedAt) - Date.parse(b.savedAt));
  return merged.slice(-SAVED_ANSWERS_MAX);
}

// seedFromDashboard: fill the gaps in the client's stored extension profile
// from their FlashFire dashboard profile.
//
// Without this, a client who has already given FlashFire their address, phone,
// visa status and degrees signs into the extension and is asked to type all of
// it again — and autofill leaves required fields like "Address Line 1" and
// "School" blank on real applications because the extension has no value for
// them. Only keys the stored extension profile leaves EMPTY are filled, so a
// client's own edits are never overwritten. See Utils/speedyApplySeed.js.
//
// Never throws: a seeding failure must not take down profile loading.
async function seedFromDashboard(email, storedProfile) {
  try {
    const [dash, user] = await Promise.all([
      ProfileModel.findOne({ email }).lean(),
      UserModel.findOne({ email }).select("name email").lean(),
    ]);
    if (!dash) return { profile: storedProfile || null, seededFields: [] };
    const seed = buildSeedProfile(dash, user);
    return mergeSeed(storedProfile, seed);
  } catch (e) {
    console.warn("[speedyapply] dashboard seed skipped:", e?.message || e);
    return { profile: storedProfile || null, seededFields: [] };
  }
}

// Credit newly logged applications to the operator (admin panel: who applied to
// what). Never throws: the profile save already succeeded, and the extension
// sends the whole tracker each time, so a failed write is made up on the next one.
async function recordApplications(clientEmail, tracker, operator) {
  if (!operator?.email || !Array.isArray(tracker) || !tracker.length) return;
  try {
    const stamped = tracker.filter((e) => e?.loggedBy && typeof e.id === "string");
    if (!stamped.length) return;
    const logged = await SpeedyApplyApplication.find({ clientEmail, entryId: { $in: stamped.map((e) => e.id) } }).select("entryId").lean();
    const have = new Set(logged.map((a) => a.entryId));
    const fresh = stamped.filter((e) => !have.has(e.id));
    if (!fresh.length) return;

    const others = [...new Set(fresh.map((e) => String(e.loggedBy).trim().toLowerCase()))].filter((e) => e !== operator.email);
    const knownOperators = new Set(others.length ? await SpeedyApplyOperatorCode.distinct("email", { email: { $in: others } }) : []);
    const docs = applicationsFromTracker(fresh, { clientEmail, operator, knownOperators });
    if (!docs.length) return;
    // Oldest first, so the newest application gets the newest _id (the list's sort key).
    await SpeedyApplyApplication.bulkWrite(
      docs.reverse().map((doc) => ({
        updateOne: { filter: { clientEmail: doc.clientEmail, entryId: doc.entryId }, update: { $setOnInsert: doc }, upsert: true },
      })),
      { ordered: false }
    );
  } catch (err) {
    console.error("[speedyapply] could not record who applied:", err?.message || err);
  }
}

// GET /extension/speedyapply/profile
// Returns the saved blobs (or nulls when the client has never saved).
export async function getSpeedyApplyProfile(req, res) {
  const email = clientEmailFromReq(req);
  if (!email) return res.status(401).json({ error: "unauthorized" });

  try {
    const doc = await SpeedyApplyProfile.findOne({ clientEmail: email }).lean();
    const { profile, seededFields } = await seedFromDashboard(email, doc?.profile || null);
    return res.status(200).json({
      ok: true,
      email,
      exists: !!doc,
      profile: profile || null,
      // Which keys came from the dashboard profile rather than from the
      // client's own extension edits. The extension merges these locally
      // instead of treating the response as authoritative.
      seededFields,
      settings: doc?.settings || null,
      resume: await withResumeUrl(doc?.resume || null),
      tracker: Array.isArray(doc?.tracker) ? doc.tracker : null,
      learned: doc?.learned || null,
      savedAnswers: Array.isArray(doc?.savedAnswers) ? doc.savedAnswers : null,
      apiKey: decryptApiKey(doc),
      portalCreds: readPortalCreds(doc),
      updatedAt: doc?.updatedAt || null
    });
  } catch (err) {
    console.error("[speedyapply] load error:", err?.message || err);
    return res.status(500).json({ error: "load_failed" });
  }
}

// POST /extension/speedyapply/profile
// Body: { profile?, settings?, resume?, tracker?, learned?, savedAnswers?, apiKey?, portalCreds? } — any
// subset. Only the provided keys are written, so a settings-only save never
// wipes the stored profile/resume.
export async function saveSpeedyApplyProfile(req, res) {
  const email = clientEmailFromReq(req);
  if (!email) return res.status(401).json({ error: "unauthorized" });

  const { profile, settings, resume, tracker, learned, savedAnswers, apiKey, portalCreds } = req.body || {};
  const provided = [profile, settings, resume, tracker, learned, savedAnswers, apiKey, portalCreds].some((v) => v !== undefined);
  if (!provided) return res.status(400).json({ error: "nothing_to_save" });

  let portalCredsEnc;
  if (portalCreds !== undefined) {
    if (portalCreds === null) {
      portalCredsEnc = "";
    } else {
      const clean = cleanPortalCreds(portalCreds);
      if (!clean) return res.status(400).json({ error: "invalid_portal_creds" });
      try {
        portalCredsEnc = encryptPortalCreds(clean, encrypt);
      } catch (e) {
        console.error("[speedyapply] portalCreds encryption failed:", e?.message || e);
        return res.status(500).json({ error: "encryption_failed" });
      }
    }
  }

  const set = { clientEmail: email, updatedAt: new Date() };
  if (profile !== undefined) set.profile = profile;
  if (settings !== undefined) set.settings = settings;
  if (resume !== undefined) set.resume = resume === null ? null : await storeResume(resume, email);
  if (tracker !== undefined) set.tracker = Array.isArray(tracker) ? tracker.slice(0, TRACKER_MAX) : [];
  if (learned !== undefined) set.learned = capLearned(learned);
  if (apiKey !== undefined) Object.assign(set, encryptApiKey(apiKey));
  if (portalCredsEnc !== undefined) set.portalCredsEnc = portalCredsEnc;

  try {
    if (savedAnswers !== undefined) {
      // Read-merge-write. Two saves from the same client landing in the same
      // instant can still race; the losing device sends its answers again the next
      // time it syncs.
      const stored = await SpeedyApplyProfile.findOne({ clientEmail: email }).select("savedAnswers").lean();
      set.savedAnswers = mergeSavedAnswers(stored?.savedAnswers, savedAnswers);
    }
    const doc = await SpeedyApplyProfile.findOneAndUpdate(
      { clientEmail: email },
      { $set: set },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    await recordApplications(email, set.tracker, req.speedyApplyOperator);
    return res.status(200).json({ ok: true, email, updatedAt: doc?.updatedAt || null });
  } catch (err) {
    console.error("[speedyapply] save error:", err?.message || err);
    return res.status(500).json({ error: "save_failed" });
  }
}
