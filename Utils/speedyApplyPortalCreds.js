// Job-site logins the SpeedyApply / FlashFire Auto Apply extension fills into
// Workday, iCIMS, Taleo... sign-in and Create Account pages. They are the
// client's real passwords, so they are only ever stored AES-encrypted
// (portalCredsEnc), never as plaintext, and never logged.
//
// Shape (same as the extension's shared/storage.js cleanPortalLogins):
//   { default: { username, password }, sites: { workday: { username, password }, ... }, updatedAt }

const FIELD_MAX = 200;
const SITE_KEY_RE = /^[a-z0-9-]{1,40}$/;
const SITES_MAX = 40;

function cleanEntry(entry) {
  if (!entry || typeof entry !== "object") return { username: "", password: "" };
  return {
    username: String(entry.username ?? "").trim().slice(0, FIELD_MAX),
    password: String(entry.password ?? "").slice(0, FIELD_MAX),
  };
}

// Returns the cleaned object, or null when the input is not an object at all
// (the caller answers 400). Unknown keys are dropped; empty site rows too.
export function cleanPortalCreds(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = { default: cleanEntry(raw.default), sites: {} };
  const sites = raw.sites && typeof raw.sites === "object" && !Array.isArray(raw.sites) ? raw.sites : {};
  for (const [key, entry] of Object.entries(sites)) {
    if (Object.keys(out.sites).length >= SITES_MAX) break;
    if (!SITE_KEY_RE.test(key)) continue;
    const e = cleanEntry(entry);
    if (e.username || e.password) out.sites[key] = e;
  }
  const at = Date.parse(raw.updatedAt || "");
  out.updatedAt = Number.isFinite(at) ? new Date(at).toISOString() : null;
  return out;
}

export function encryptPortalCreds(creds, encrypt) {
  return encrypt(JSON.stringify(creds));
}

// null when nothing is stored or the ciphertext cannot be read (logged by the
// caller without the value).
export function decryptPortalCreds(enc, decrypt) {
  if (!enc) return null;
  const parsed = JSON.parse(decrypt(enc));
  return cleanPortalCreds(parsed);
}
