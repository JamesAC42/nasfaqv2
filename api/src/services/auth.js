const crypto = require("node:crypto");
const { promisify } = require("node:util");

const scryptAsync = promisify(crypto.scrypt);
const SESSION_COOKIE_NAME = process.env.AUTH_SESSION_COOKIE_NAME || "nasfaq_session";
const SESSION_TTL_DAYS = Number(process.env.AUTH_SESSION_TTL_DAYS || 30);
const EMAIL_VERIFICATION_TTL_HOURS = Number(process.env.EMAIL_VERIFICATION_TTL_HOURS || 24);
const PASSWORD_KEYLEN = 64;
const { profilePictureUrlSql } = require("../profilePictures");
const { appUrl, sendEmail } = require("./email");
const { passwordResetEmail, verificationEmail } = require("./emailTemplates");
const { canonicalEmail, isDisposableEmail } = require("./emailRules");
const { requestIpHash } = require("./ipHash");
const { requestDeviceHash } = require("./deviceId");
const { maskEmail } = require("./adminConsole");
const { inTransaction, logAction, suspensionOf } = require("./moderation");
const { assertUsernameAllowed } = require("./nameRules");
const { FIRST_DAYS } = require("./firstDays");


function normalizeUsername(username) {
  return String(username || "").trim().toLowerCase();
}

function validateUsername(username) {
  const trimmed = String(username || "").trim();
  if (trimmed.length < 3 || trimmed.length > 32 || !/^[A-Za-z0-9_]+(?: [A-Za-z0-9_]+)*$/.test(trimmed)) {
    const error = new Error("invalid_username");
    error.code = "invalid_username";
    throw error;
  }
  return trimmed;
}

function validatePassword(password) {
  const value = String(password || "");
  if (value.length < 8 || value.length > 200) {
    const error = new Error("invalid_password");
    error.code = "invalid_password";
    throw error;
  }
  return value;
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function emailError(code) {
  return Object.assign(new Error(code), { code });
}

function validateEmail(email) {
  const normalized = normalizeEmail(email);
  // Length first, and a pattern with no overlapping repeats: the old one backtracked quadratically,
  // so a long crafted address froze the process.
  if (normalized.length > 320 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(normalized)) {
    const error = new Error("invalid_email");
    error.code = "invalid_email";
    throw error;
  }
  return normalized;
}

function publicUser(user) {
  return {
    // market.users.id is a BIGINT, which pg returns as a string. The client's ids are all numbers.
    id: Number(user.id),
    username: user.username,
    email: user.email || null,
    email_verified: Boolean(user.email_verified),
    profile_picture_url: user.profile_picture_url || null,
    profile_color: user.profile_color || null,
    is_admin: Boolean(user.is_admin),
    can_manage_assets: Boolean(user.can_manage_assets),
    can_create_prediction_markets: Boolean(user.can_create_prediction_markets),
    can_approve_prediction_markets: Boolean(user.can_approve_prediction_markets),
    can_resolve_prediction_markets: Boolean(user.can_resolve_prediction_markets),
    can_void_prediction_markets: Boolean(user.can_void_prediction_markets),
    // Runs prediction pools (docs/design/predictions-pools.md); admins count as bookies too.
    is_bookie: Boolean(user.is_bookie),
    created_at: user.created_at,
    // Set on accounts made since the first-days guide shipped, which shows until then (services/firstDays.js).
    first_days_until: user.first_days_until || null,
    // Set while an admin has suspended the account: signed in, but read-only (see moderation.js).
    suspension: suspensionOf(user),
  };
}

// scrypt at OWASP's current minimum (N=2^17, r=8, p=1): 128 MiB and a few hundred ms per hash.
// Each account keeps the parameters its hash was made with (password_params_json); one made with
// older ones is rehashed with these the next time its owner signs in.
const PASSWORD_PARAMS = { N: 131072, r: 8, p: 1 };
const LEGACY_PASSWORD_PARAMS = { N: 16384, r: 8, p: 1 };
// A hash holds 128 * N * r bytes for its whole run, so only a couple run at once per process: a
// burst of sign-ins queues here instead of taking the pod's memory (and every libuv thread).
const PASSWORD_HASH_CONCURRENCY = Math.max(1, Number(process.env.PASSWORD_HASH_CONCURRENCY) || 2);
let hashesRunning = 0;
const hashQueue = [];

async function scrypt(password, salt, params) {
  if (hashesRunning < PASSWORD_HASH_CONCURRENCY) hashesRunning += 1;
  else await new Promise((resolve) => hashQueue.push(resolve)); // the finishing hash hands its slot over
  try {
    const { N, r, p } = params;
    // Node refuses more than 32 MiB unless told; allow twice what these parameters need.
    return await scryptAsync(password, salt, PASSWORD_KEYLEN, { N, r, p, maxmem: 2 * 128 * N * r });
  } finally {
    const next = hashQueue.shift();
    if (next) next();
    else hashesRunning -= 1;
  }
}

function passwordParamsOf(user) {
  const stored = user?.password_params_json;
  return stored && Number(stored.N) > 0 ? { N: Number(stored.N), r: Number(stored.r) || 8, p: Number(stored.p) || 1 } : LEGACY_PASSWORD_PARAMS;
}

/** True when the account's hash was made with weaker parameters than new hashes get. */
function needsRehash(user) {
  const params = passwordParamsOf(user);
  return params.N !== PASSWORD_PARAMS.N || params.r !== PASSWORD_PARAMS.r || params.p !== PASSWORD_PARAMS.p;
}

async function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const params = { ...PASSWORD_PARAMS };
  const derived = await scrypt(password, salt, params);
  return {
    hash: Buffer.from(derived).toString("hex"),
    salt,
    params,
  };
}

async function verifyPassword(password, user) {
  const derived = await scrypt(password, user.password_salt, passwordParamsOf(user));
  const incoming = Buffer.from(derived).toString("hex");
  const expected = String(user.password_hash || "");

  const incomingBuffer = Buffer.from(incoming, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  if (incomingBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(incomingBuffer, expectedBuffer);
}

/**
 * Stores a fresh hash of the (just verified) password with today's parameters. Only replaces the
 * hash it was verified against, so a password changed meanwhile is never overwritten.
 */
async function rehashPassword(pool, user, password) {
  const hashed = await hashPassword(password);
  await pool.query(
    `UPDATE market.users SET password_hash = $2, password_salt = $3, password_params_json = $4::jsonb
     WHERE id = $1 AND password_hash = $5`,
    [user.id, hashed.hash, hashed.salt, JSON.stringify(hashed.params), user.password_hash]
  );
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function generateVerificationToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function hashVerificationToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function getSessionTtlSeconds() {
  const days = Number.isFinite(SESSION_TTL_DAYS) && SESSION_TTL_DAYS > 0 ? SESSION_TTL_DAYS : 30;
  return Math.floor(days * 24 * 60 * 60);
}

function buildSessionCookie(token) {
  const maxAge = getSessionTtlSeconds();
  // Secure unless explicitly turned off, and always in production (the site is HTTPS-only there).
  const setting = (process.env.AUTH_COOKIE_SECURE || "").toLowerCase();
  const secure = process.env.NODE_ENV === "production" ? setting !== "false" : setting === "true";
  return [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    secure ? "Secure" : null,
  ]
    .filter(Boolean)
    .join("; ");
}

function buildExpiredSessionCookie() {
  // Secure unless explicitly turned off, and always in production (the site is HTTPS-only there).
  const setting = (process.env.AUTH_COOKIE_SECURE || "").toLowerCase();
  const secure = process.env.NODE_ENV === "production" ? setting !== "false" : setting === "true";
  return [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    secure ? "Secure" : null,
  ]
    .filter(Boolean)
    .join("; ");
}

function parseCookies(headerValue) {
  const cookies = {};
  for (const part of String(headerValue || "").split(";")) {
    const [rawKey, ...rest] = part.split("=");
    const key = String(rawKey || "").trim();
    if (!key) continue;
    cookies[key] = decodeURIComponent(rest.join("=").trim());
  }
  return cookies;
}

function getSessionTokenFromRequest(req) {
  const cookies = parseCookies(req.headers?.cookie || "");
  return cookies[SESSION_COOKIE_NAME] || null;
}

/**
 * Signs up a player. One inbox, one account: the address is also stored as its inbox sees it
 * (email_normalized, unique; emailRules.js), so Gmail dot and +tag variants are email_taken, and
 * throwaway domains are refused. The name must pass nameRules.js. `ipHash` is the sign-up
 * address's salted hash (ipHash.js) and `deviceHash` the browser's device id hash (deviceId.js),
 * both kept to link alts.
 */
async function createUser(pool, { username, email, password, ipHash = null, deviceHash = null }) {
  const safeUsername = validateUsername(username);
  const safeEmail = validateEmail(email);
  const safePassword = validatePassword(password);
  if (isDisposableEmail(safeEmail)) {
    const error = new Error("disposable_email");
    error.code = "disposable_email";
    throw error;
  }
  await assertUsernameAllowed(pool, safeUsername);
  const normalized = normalizeUsername(safeUsername);
  const hashed = await hashPassword(safePassword);

  try {
    const { rows } = await pool.query(
      `
      INSERT INTO market.users (
        username,
        username_normalized,
        email,
        email_normalized,
        signup_ip_hash,
        signup_device_hash,
        password_hash,
        password_salt,
        password_params_json,
        email_verified,
        is_admin,
        can_manage_assets,
        first_days_until,
        updated_at
      ) VALUES ($1,$2,$3,$4,$5,$10,$6,$7,$8::jsonb,false,false,false,now() + make_interval(days => $9::int),now())
      RETURNING
        id,
        username,
        email,
        email_verified,
        NULL::TEXT AS profile_picture_url,
        profile_color,
        is_admin,
        can_manage_assets,
        can_create_prediction_markets,
        can_approve_prediction_markets,
        can_resolve_prediction_markets,
        can_void_prediction_markets,
        is_bookie,
        created_at,
        first_days_until
    `,
      [safeUsername, normalized, safeEmail, canonicalEmail(safeEmail), ipHash, hashed.hash, hashed.salt, JSON.stringify(hashed.params), FIRST_DAYS, deviceHash]
    );
    await sendVerificationEmail(pool, rows[0]);
    return publicUser(rows[0]);
  } catch (error) {
    if (error?.code === "23505") {
      const constraint = String(error.constraint || "");
      const e = new Error(constraint.includes("email") ? "email_taken" : "username_taken");
      e.code = constraint.includes("email") ? "email_taken" : "username_taken";
      throw e;
    }
    throw error;
  }
}

async function createEmailVerificationToken(pool, userId, email) {
  const token = generateVerificationToken();
  const tokenHash = hashVerificationToken(token);
  const ttlHours = Number.isFinite(EMAIL_VERIFICATION_TTL_HOURS) && EMAIL_VERIFICATION_TTL_HOURS > 0
    ? EMAIL_VERIFICATION_TTL_HOURS
    : 24;
  await pool.query(
    `
    INSERT INTO market.user_email_verification_tokens (
      user_id,
      email,
      token_hash,
      expires_at
    ) VALUES ($1,$2,$3,now() + ($4 || ' hours')::interval)
  `,
    [userId, email, tokenHash, String(ttlHours)]
  );
  return token;
}

/** Emails a verification link. Returns "sent", "not_configured" or "failed", or "skipped" when it doesn't apply. */
async function sendVerificationEmail(pool, user, { send = sendEmail } = {}) {
  if (!user?.id || !user?.email || user.email_verified) return "skipped";
  const token = await createEmailVerificationToken(pool, user.id, user.email);
  const verificationUrl = appUrl(`${process.env.EMAIL_VERIFICATION_PATH || "/verify-email"}?token=${encodeURIComponent(token)}`);
  const status = verificationUrl
    ? await send({ to: user.email, ...verificationEmail({ username: user.username, url: verificationUrl }) })
    : "not_configured";
  if (status === "not_configured") {
    // eslint-disable-next-line no-console
    console.warn(`Email verification link for ${user.email}: ${verificationUrl || token}`);
  }
  return status;
}

/**
 * Moves an account to a new address inside the caller's transaction, with its row locked: it goes back
 * to unverified, and the links already out stop working. A verification link would "succeed" without
 * verifying anything, and a reset link in the wrong inbox hands over the account. Throws email_taken
 * when another account has that inbox.
 */
async function setAccountEmail(client, userId, email) {
  try {
    await client.query(
      `UPDATE market.users
       SET email = $2, email_normalized = $3, email_verified = false, email_verified_at = NULL, updated_at = now()
       WHERE id = $1`,
      [userId, email, canonicalEmail(email)]
    );
  } catch (error) {
    if (error?.code === "23505") throw emailError("email_taken");
    throw error;
  }
  await client.query(`UPDATE market.user_email_verification_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [userId]);
  await client.query(`UPDATE market.user_password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [userId]);
}

/**
 * A player fixing the address on their own unverified account, since a typo at sign-up sends the
 * link, and any password reset, to the wrong inbox. The new address passes the sign-up rules, and a
 * new link goes to it. A verified address is what proves an account, so those stay with admins
 * (adminUsers.changeUserEmail), and so does any admin's. The log has both addresses masked.
 * Returns { email, verification_email }: "sent", "failed" or "not_configured".
 */
async function changeUnverifiedEmail(pool, userId, email, { send = sendEmail } = {}) {
  const safeEmail = validateEmail(email);
  if (isDisposableEmail(safeEmail)) throw emailError("disposable_email");

  const user = await inTransaction(pool, async (client) => {
    const { rows } = await client.query(`SELECT id, username, email, email_verified, is_admin FROM market.users WHERE id = $1 FOR UPDATE`, [userId]);
    const row = rows[0];
    if (!row) throw emailError("user_not_found");
    if (row.email_verified) throw emailError("email_already_verified");
    if (row.is_admin) throw emailError("cannot_change_admin_email");
    if (row.email && row.email.toLowerCase() === safeEmail) throw emailError("email_unchanged");
    await setAccountEmail(client, row.id, safeEmail);
    await logAction(client, {
      actor: { id: row.id },
      action: "user.email_change",
      targetType: "user",
      targetId: row.id,
      targetLabel: row.username,
      reason: "Fixed their own unverified address",
      details: { before: maskEmail(row.email), after: maskEmail(safeEmail), was_verified: false },
    });
    return row;
  });

  // After the commit: nothing holds the row while Resend answers, and a failed send can be redone.
  const verification = await sendVerificationEmail(pool, { id: user.id, username: user.username, email: safeEmail, email_verified: false }, { send });
  return { email: safeEmail, verification_email: verification };
}

async function verifyEmailToken(pool, token) {
  const tokenHash = hashVerificationToken(String(token || ""));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `
      SELECT id, user_id, email
      FROM market.user_email_verification_tokens
      WHERE token_hash = $1
        AND used_at IS NULL
        AND expires_at > now()
      FOR UPDATE
      LIMIT 1
    `,
      [tokenHash]
    );
    const tokenRow = rows[0] || null;
    if (!tokenRow) {
      const error = new Error("invalid_verification_token");
      error.code = "invalid_verification_token";
      throw error;
    }

    await client.query(
      `
      UPDATE market.users
      SET email_verified = true,
          email_verified_at = COALESCE(email_verified_at, now()),
          updated_at = now()
      WHERE id = $1
        AND email = $2
    `,
      [tokenRow.user_id, tokenRow.email]
    );
    await client.query(
      `
      UPDATE market.user_email_verification_tokens
      SET used_at = now()
      WHERE id = $1
    `,
      [tokenRow.id]
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function findUserByLogin(pool, login) {
  const value = String(login || "").trim();
  const normalizedUsername = normalizeUsername(value);
  const normalizedEmail = normalizeEmail(value);
  const { rows } = await pool.query(
    `
    SELECT
      u.id,
      u.username,
      u.username_normalized,
      u.email,
      u.email_verified,
      u.password_hash,
      u.password_salt,
      u.password_params_json,
      ${profilePictureUrlSql("small")} AS profile_picture_url,
      u.profile_color,
      u.is_admin,
      u.can_manage_assets,
      u.can_create_prediction_markets,
      u.can_approve_prediction_markets,
      u.can_resolve_prediction_markets,
      u.can_void_prediction_markets,
      u.is_bookie,
      u.created_at,
      u.first_days_until,
      u.suspended_at,
      u.suspended_until,
      u.suspension_reason
    FROM market.users u
    LEFT JOIN market.profile_pictures pp
      ON pp.id = u.profile_picture_id
    WHERE u.username_normalized = $1
       OR lower(u.email) = $2
    LIMIT 1
  `,
    [normalizedUsername, normalizedEmail]
  );
  return rows[0] || null;
}

/**
 * A new signed-in session. `ipHash`: the salted hash of the address it starts from (ipHash.js);
 * `deviceHash`: the hash of the browser's device id (deviceId.js).
 */
async function createSession(pool, userId, { ipHash = null, deviceHash = null } = {}) {
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const ttlSeconds = getSessionTtlSeconds();

  await pool.query(
    `
    INSERT INTO market.user_sessions (
      user_id,
      session_token_hash,
      expires_at,
      last_seen_at,
      last_ip_hash,
      last_device_hash
    ) VALUES ($1,$2,now() + ($3 || ' seconds')::interval, now(), $4, $5)
  `,
    [userId, tokenHash, String(ttlSeconds), ipHash, deviceHash]
  );

  return {
    token,
    cookie: buildSessionCookie(token),
  };
}

async function revokeSession(pool, token) {
  if (!token) return;
  await pool.query(
    `
    UPDATE market.user_sessions
    SET revoked_at = now()
    WHERE session_token_hash = $1
      AND revoked_at IS NULL
  `,
    [hashSessionToken(token)]
  );
}

const LAST_SEEN_EVERY_MS = 5 * 60_000;
const lastSeenWrites = new Map(); // session id -> when this pod last wrote last_seen_at

async function getAuthenticatedUser(pool, req) {
  const token = getSessionTokenFromRequest(req);
  if (!token) return null;

  const tokenHash = hashSessionToken(token);
  const { rows } = await pool.query(
    `
    SELECT
      u.id,
      u.username,
      u.email,
      u.email_verified,
      ${profilePictureUrlSql("small")} AS profile_picture_url,
      u.profile_color,
      u.is_admin,
      u.can_manage_assets,
      u.can_create_prediction_markets,
      u.can_approve_prediction_markets,
      u.can_resolve_prediction_markets,
      u.can_void_prediction_markets,
      u.is_bookie,
      u.created_at,
      u.first_days_until,
      u.suspended_at,
      u.suspended_until,
      u.suspension_reason,
      s.id AS session_id,
      s.expires_at
    FROM market.user_sessions s
    JOIN market.users u ON u.id = s.user_id
    LEFT JOIN market.profile_pictures pp
      ON pp.id = u.profile_picture_id
    WHERE s.session_token_hash = $1
      AND s.revoked_at IS NULL
      AND s.expires_at > now()
    LIMIT 1
  `,
    [tokenHash]
  );

  const user = rows[0] || null;
  if (!user) return null;
  // Read-only while suspended: userContext.blockSuspendedWrites turns their writes away.
  user.suspension = suspensionOf(user);

  // "Last seen" (the admin console shows it) moves at most every few minutes per session and pod,
  // not on every request: that write was a Postgres UPDATE per authenticated API call. The session's
  // last address (as its salted hash) and device id (as its hash), for linking alts, go with it.
  const sessionKey = String(user.session_id);
  const now = Date.now();
  if ((lastSeenWrites.get(sessionKey) ?? 0) + LAST_SEEN_EVERY_MS <= now) {
    lastSeenWrites.set(sessionKey, now);
    if (lastSeenWrites.size > 50_000) lastSeenWrites.clear();
    await pool.query(
      `
      UPDATE market.user_sessions
      SET last_seen_at = now(),
          last_ip_hash = COALESCE($2, last_ip_hash),
          last_device_hash = COALESCE($3, last_device_hash)
      WHERE id = $1
    `,
      [user.session_id, requestIpHash(req), requestDeviceHash(req)]
    );
    // Today (New York) counts as a day this player was on the site: daily and weekly actives and
    // retention on /admin/analytics (services/playerAnalytics.js). A schema without the table (an
    // older test database) just skips it.
    await pool
      .query(
        `INSERT INTO market.user_active_days (user_id, day) VALUES ($1, (now() AT TIME ZONE 'America/New_York')::date) ON CONFLICT DO NOTHING`,
        [user.id]
      )
      .catch((error) => {
        if (error?.code === "42P01") return;
        // eslint-disable-next-line no-console
        console.error("active day write failed:", error?.message || error);
      });
  }

  return user;
}

async function loginWithPassword(pool, { username, password, ipHash = null, deviceHash = null }) {
  const safeUsername = String(username || "").trim();
  if (!safeUsername) {
    const error = new Error("invalid_username");
    error.code = "invalid_username";
    throw error;
  }
  const safePassword = validatePassword(password);
  const user = await findUserByLogin(pool, safeUsername);
  if (!user || !user.password_hash || !user.password_salt) {
    // Same work as a real check, so the response time doesn't say whether the account exists.
    await hashPassword(safePassword, "0000000000000000").catch(() => {});
    const error = new Error("invalid_credentials");
    error.code = "invalid_credentials";
    throw error;
  }
  if (!user.password_hash || !user.password_salt) {
    const error = new Error("invalid_credentials");
    error.code = "invalid_credentials";
    throw error;
  }

  const ok = await verifyPassword(safePassword, user);
  if (!ok) {
    const error = new Error("invalid_credentials");
    error.code = "invalid_credentials";
    throw error;
  }
  if (needsRehash(user)) {
    await rehashPassword(pool, user, safePassword).catch((error) => {
      // eslint-disable-next-line no-console
      console.error("password rehash failed:", error?.message || error);
    });
  }

  const session = await createSession(pool, user.id, { ipHash, deviceHash });
  return {
    user: publicUser(user),
    session,
  };
}

// ── Forgotten passwords ──────────────────────────────────────────────────────
// A reset link is good for an hour and once. Using it sets the new password, signs every other
// session out, and verifies the email (the link went to it).
const PASSWORD_RESET_TTL_MINUTES = 60;

const passwordResetSchema = `
  CREATE TABLE IF NOT EXISTS market.user_password_reset_tokens (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS market_user_password_reset_tokens_user_idx
    ON market.user_password_reset_tokens (user_id, created_at DESC);
`;

/**
 * Emails a reset link to the account `login` (a username or an email) names. Returns what
 * happened ("sent", "not_configured", "failed", or "no_account" / "too_soon" when nothing was
 * sent); the route tells the caller the same thing whatever it is, so this can't find accounts.
 */
async function requestPasswordReset(pool, login, { send = sendEmail } = {}) {
  const user = await findUserByLogin(pool, login);
  if (!user?.email) return "no_account";
  // One link a minute per account, whoever asks.
  const { rows: recent } = await pool.query(
    `SELECT 1 FROM market.user_password_reset_tokens WHERE user_id = $1 AND created_at > now() - interval '1 minute' LIMIT 1`,
    [user.id]
  );
  if (recent.length) return "too_soon";

  const token = generateVerificationToken();
  await pool.query(
    `INSERT INTO market.user_password_reset_tokens (user_id, email, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + ($4 || ' minutes')::interval)`,
    [user.id, user.email, hashVerificationToken(token), String(PASSWORD_RESET_TTL_MINUTES)]
  );
  const resetUrl = appUrl(`/reset-password?token=${encodeURIComponent(token)}`);
  const status = resetUrl
    ? await send({ to: user.email, ...passwordResetEmail({ username: user.username, url: resetUrl }) })
    : "not_configured";
  if (status === "not_configured") {
    // eslint-disable-next-line no-console
    console.warn(`Password reset link for ${user.username}: ${resetUrl || token}`);
  }
  return status;
}

async function resetPassword(pool, { token, password, ipHash = null, deviceHash = null }) {
  const safePassword = validatePassword(password);
  const hashed = await hashPassword(safePassword);
  const client = await pool.connect();
  let userId;
  try {
    await client.query("BEGIN");
    // The link is only good while the account still has the address it was sent to.
    const { rows } = await client.query(
      `SELECT t.id, t.user_id
       FROM market.user_password_reset_tokens t
       JOIN market.users u ON u.id = t.user_id AND lower(u.email) = lower(t.email)
       WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > now()
       FOR UPDATE OF t`,
      [hashVerificationToken(String(token || ""))]
    );
    if (!rows[0]) {
      const error = new Error("invalid_reset_token");
      error.code = "invalid_reset_token";
      throw error;
    }
    userId = rows[0].user_id;
    await client.query(
      `UPDATE market.users
       SET password_hash = $2, password_salt = $3, password_params_json = $4::jsonb,
           email_verified = true, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now()
       WHERE id = $1`,
      [userId, hashed.hash, hashed.salt, JSON.stringify(hashed.params)]
    );
    // This link and any others still out are spent; every signed-in session ends.
    await client.query(`UPDATE market.user_password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [userId]);
    await client.query(`UPDATE market.user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const session = await createSession(pool, userId, { ipHash, deviceHash });
  const { rows } = await pool.query(
    `SELECT u.id, u.username, u.email, u.email_verified, ${profilePictureUrlSql("small")} AS profile_picture_url, u.profile_color,
            u.is_admin, u.can_manage_assets, u.can_create_prediction_markets, u.can_approve_prediction_markets,
            u.can_resolve_prediction_markets, u.can_void_prediction_markets, u.is_bookie, u.created_at, u.first_days_until,
            u.suspended_at, u.suspended_until, u.suspension_reason
     FROM market.users u LEFT JOIN market.profile_pictures pp ON pp.id = u.profile_picture_id
     WHERE u.id = $1`,
    [userId]
  );
  return { user: publicUser(rows[0]), session };
}

// ── Account security (profile settings) ──────────────────────────────────────

const REVOKE_ALL_SESSIONS_SQL = `UPDATE market.user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`;

/**
 * Ends every session the player has, on every device, and starts a fresh one for the device that
 * asked: whoever else held a session (a stolen cookie, a shared computer) is out, this browser
 * stays in.
 */
async function signOutEverywhere(pool, userId, { ipHash = null, deviceHash = null } = {}) {
  await pool.query(REVOKE_ALL_SESSIONS_SQL, [userId]);
  return createSession(pool, userId, { ipHash, deviceHash });
}

/**
 * A signed-in player's new password, given the current one. As with a reset, every session ends
 * (the device that asked gets a fresh one) and any reset link still out stops working. Throws
 * wrong_password, or invalid_password when the new one isn't 8 to 200 characters.
 */
async function changePassword(pool, userId, { currentPassword, newPassword, ipHash = null, deviceHash = null }) {
  const safeNew = validatePassword(newPassword);
  const current = String(currentPassword || "");
  const wrong = () => Object.assign(new Error("wrong_password"), { code: "wrong_password" });
  const { rows } = await pool.query(`SELECT id, password_hash, password_salt, password_params_json FROM market.users WHERE id = $1`, [userId]);
  const user = rows[0];
  if (!user?.password_hash || !user.password_salt || !current || current.length > 200) throw wrong();
  if (!(await verifyPassword(current, user))) throw wrong();

  const hashed = await hashPassword(safeNew);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Against the hash just checked: a password changed meanwhile (another tab, a reset) wins.
    const { rowCount } = await client.query(
      `UPDATE market.users SET password_hash = $2, password_salt = $3, password_params_json = $4::jsonb, updated_at = now()
       WHERE id = $1 AND password_hash = $5`,
      [userId, hashed.hash, hashed.salt, JSON.stringify(hashed.params), user.password_hash]
    );
    if (!rowCount) throw wrong();
    await client.query(`UPDATE market.user_password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`, [userId]);
    await client.query(REVOKE_ALL_SESSIONS_SQL, [userId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return createSession(pool, userId, { ipHash, deviceHash });
}

// Sockets are signed in once, when they connect. After signOutEverywhere or changePassword every
// API process closes that player's sockets (server.js), and they reconnect as whoever the browser
// now is: still signed in on the device that asked, signed out everywhere else.
const SESSIONS_REVOKED_CHANNEL = "nasfaq_auth:sessions_revoked";

async function announceSessionsRevoked(redis, userId) {
  if (!redis) return;
  await redis.publish(SESSIONS_REVOKED_CHANNEL, JSON.stringify({ user_id: Number(userId) })).catch((error) => {
    // eslint-disable-next-line no-console
    console.error("sessions revoked announcement failed:", error?.message || error);
  });
}

module.exports = {
  PASSWORD_PARAMS,
  SESSIONS_REVOKED_CHANNEL,
  announceSessionsRevoked,
  buildExpiredSessionCookie,
  changePassword,
  createSession,
  createUser,
  getAuthenticatedUser,
  getSessionTokenFromRequest,
  loginWithPassword,
  needsRehash,
  passwordResetSchema,
  publicUser,
  requestPasswordReset,
  resetPassword,
  revokeSession,
  changeUnverifiedEmail,
  sendVerificationEmail,
  setAccountEmail,
  signOutEverywhere,
  validateEmail,
  verifyEmailToken,
};
