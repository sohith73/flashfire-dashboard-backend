import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
dotenv.config();

// Historically two different secrets were in play: password login signed with
// JWT_SECRET_KEY while LocalTokenValidator verified with JWT_SECRET, so
// password-issued tokens never passed validation. Everything now signs with
// JWT_SECRET, and verification still accepts JWT_SECRET_KEY so sessions that
// were issued before this change keep working until they expire.
const PRIMARY_SECRET = process.env.JWT_SECRET || 'flashfire-secret-key-2024';
const LEGACY_SECRET = process.env.JWT_SECRET_KEY || 'FLASHFIRE';

export const normalizeEmail = (email) => String(email || "").trim().toLowerCase();

/**
 * How long a CLIENT stays signed in on the portal.
 *
 * Clients open portal.flashfirejobs.com every week or two to look at their
 * applications, not every day, so a 7-day token logged most of them out between
 * visits. The browser keeps the session in localStorage indefinitely; the JWT
 * expiry is the thing that actually ends it, so this is the number that matters.
 *
 * It is a sliding window, not a hard 30 days. The portal refreshes the token on
 * load and every five minutes (UserContext), so anyone who visits inside the
 * window rolls forward and only 30 days of genuine absence signs them out.
 */
export const CLIENT_SESSION_EXPIRY = '30d';

/**
 * Operators are deliberately NOT on CLIENT_SESSION_EXPIRY. Their session reaches
 * every client's data from a shared office machine, so it keeps the shorter
 * default. Operator-minted client tokens (Controllers/operations/GetUserDetails)
 * pass an even shorter explicit 24h and are unaffected by either.
 */
export const OPERATOR_VIEW = 'operations';
export const OPERATOR_VIEW_EXPIRY = '24h';

/** True when the token is a client session an operator opened from Operations
 *  (Controllers/operations/GetUserDetails), not the client's own login. */
export const isOperatorView = (decoded) => decoded?.via === OPERATOR_VIEW;

/**
 * An operator's own dashboard session. The audience keeps it apart from client
 * sessions: verifyAuthToken refuses it unless this audience is asked for, so it
 * never works as a client login, and a client token never works as this one, even
 * if a client account were registered with an operator's address.
 */
export const OPERATOR_AUDIENCE = 'dashboard-operator';
export const signOperatorToken = (operator) =>
     signAuthToken({ email: operator.email, id: String(operator._id), aud: OPERATOR_AUDIENCE });

export function signAuthToken(payload, options = {}) {
     return jwt.sign(payload, PRIMARY_SECRET, { expiresIn: '7d', ...options });
}

// Returns the decoded payload, or null when the token is missing/invalid/expired
// under both secrets.
//
// A token made for one purpose (it carries `aud`, like the Auto Apply
// extension's) is refused unless the caller asks for that audience. Without this
// an extension token could be traded for a dashboard session at /refresh-token
// and outlive the operator code it was opened with.
export function verifyAuthToken(token, options = {}) {
     if (!token || typeof token !== 'string') return null;

     for (const secret of [PRIMARY_SECRET, LEGACY_SECRET]) {
          try {
               const decoded = jwt.verify(token, secret, options);
               return decoded?.aud && !options.audience ? null : decoded;
          } catch (err) {
               // An expired token is expired under either secret - stop early so
               // the caller gets a truthful "expired" rather than "malformed".
               if (err?.name === 'TokenExpiredError') return null;
          }
     }
     return null;
}

// Pulls the bearer token from the Authorization header, falling back to the
// body field the older frontend calls still send.
export function extractToken(req) {
     const authHeader = req?.headers?.authorization;
     if (authHeader && authHeader.startsWith('Bearer ')) {
          return authHeader.substring(7).trim();
     }
     return typeof req?.body?.token === 'string' ? req.body.token.trim() : null;
}
