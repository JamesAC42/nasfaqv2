// A device id for linking alt accounts (the Alt watch admin page, services/altWatch.js): a random
// value we make once per browser and keep in the nasfaq_device cookie (HttpOnly, two years). It is
// not a fingerprint: nothing about the browser or the computer goes into it, and a private window or
// another browser gets a new one. VPNs and mobile data don't change it, which is what IP linking
// (ipHash.js) can't see past.
//
// Only signed-in browsers get one, and only from /api/auth routes, which are never cached: sign-up,
// sign-in and GET /api/auth/me (every page load) set it when it's missing. A password reset neither
// sets nor records one: its new session picks the id up at its first last-seen write, as any open
// session does. A failed sign-in sets nothing, and signed-out visitors never get a cookie (the visit
// counter promises that). The database keeps a hash of it: market.users.signup_device_hash, and each
// session's last_device_hash (written with last_seen_at), next to last_ip_hash. It survives signing
// out, which is how it links accounts used one after another in the same browser.
//
// Off unless DEVICE_COOKIE is on (or true, 1, yes): until then nothing here sets a cookie or records a
// hash, and Alt watch doesn't read the hashes already stored. Turning it on waits for a retention
// rule, a notice on the site and the privacy page text, then DEVICE_COOKIE=on on the API.

const crypto = require("node:crypto");

const DEVICE_COOKIE_NAME = "nasfaq_device";
const MAX_AGE_SECONDS = 2 * 365 * 86_400;
const ID_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

function deviceRecordingEnabled(env = process.env) {
  return ["on", "true", "1", "yes"].includes(String(env.DEVICE_COOKIE ?? "").trim().toLowerCase());
}

function cookieValue(req, name = DEVICE_COOKIE_NAME) {
  for (const part of String(req?.headers?.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/** The device id the browser sent, or null when it sent none or one we didn't make. */
function readDeviceId(req) {
  const value = cookieValue(req);
  return value && ID_PATTERN.test(value) ? value : null;
}

const newDeviceId = () => crypto.randomBytes(16).toString("base64url");

/** What the database keeps: a hash, so a copy of the table can't be turned back into cookies. */
function hashDevice(id) {
  return id && ID_PATTERN.test(id) ? crypto.createHash("sha256").update(`nasfaq-device:${id}`).digest("hex").slice(0, 32) : null;
}

function deviceCookie(id) {
  // Secure as the session cookie is: always in production unless turned off, opt-in elsewhere.
  const setting = (process.env.AUTH_COOKIE_SECURE || "").toLowerCase();
  const secure = process.env.NODE_ENV === "production" ? setting !== "false" : setting === "true";
  return [`${DEVICE_COOKIE_NAME}=${id}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${MAX_AGE_SECONDS}`, secure ? "Secure" : null].filter(Boolean).join("; ");
}

/**
 * Makes sure this browser has a device id: the one it sent, or a new one set on the response
 * (appended, so a session cookie on the same response survives). Returns the id, or null when
 * recording is off. Remembered on the request, so a sign-in can record it before the browser has it.
 */
function ensureDevice(req, res) {
  if (!deviceRecordingEnabled()) return null;
  if (req.deviceId) return req.deviceId;
  let id = readDeviceId(req);
  if (!id) {
    id = newDeviceId();
    res.append("Set-Cookie", deviceCookie(id));
  }
  req.deviceId = id;
  return id;
}

/**
 * For sign-up and sign-in, which may succeed or fail: the device hash to record with the new session
 * and, when the browser has no id yet, the cookie to set once it worked ({ hash, cookie }). A failed
 * attempt sets nothing, so a signed-out visitor never gets the cookie.
 */
function pendingDevice(req) {
  if (!deviceRecordingEnabled()) return { hash: null, cookie: null };
  const existing = req.deviceId || readDeviceId(req);
  const id = existing || newDeviceId();
  return { hash: hashDevice(id), cookie: existing ? null : deviceCookie(id) };
}

/** The hash to record for this request's device, or null (none, or recording off). */
function requestDeviceHash(req) {
  if (!deviceRecordingEnabled()) return null;
  return hashDevice(req?.deviceId || readDeviceId(req));
}

module.exports = { DEVICE_COOKIE_NAME, deviceCookie, deviceRecordingEnabled, ensureDevice, hashDevice, pendingDevice, readDeviceId, requestDeviceHash };
