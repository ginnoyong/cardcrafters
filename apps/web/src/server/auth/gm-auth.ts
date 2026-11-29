/**
 * GM password login — token minting/verification for the `cc_gm_auth` cookie.
 *
 * Design:
 *  - the password comes from GM_PASSWORD; unset/empty ⇒ auth is FULLY
 *    disabled (every gate in api.ts / server.ts / ws is inert).
 *  - the cookie value is `<random-token>.<hmac-sha256(token)>` — the server
 *    never stores session state, so a restart keeps live cookies valid.
 *  - the HMAC key is SESSION_SECRET when set, else sha256(GM_PASSWORD). With
 *    SESSION_SECRET set, rotating the password no longer invalidates live
 *    cookies (rotation does not log anyone out) — deliberate trade-off.
 *  - ALL env reads happen at call time (never cached at module load) so tests
 *    can flip GM_PASSWORD/SESSION_SECRET freely and the running server picks
 *    changes up on the next request.
 *  - every secret comparison is timing-safe (crypto.timingSafeEqual on sha256
 *    digests, which normalizes lengths — digest sizes never leak the secret).
 *
 * Cookie format: HttpOnly; SameSite=Lax; Path=/; Max-Age=604800 (7 days).
 */

import crypto from "node:crypto";

/** Cookie name holding the GM auth token ("<token>.<hmac>"). */
export const GM_COOKIE_NAME = "cc_gm_auth";

/** Cookie lifetime in seconds (7 days). */
export const GM_COOKIE_MAX_AGE_SECONDS = 604800;

/** True iff GM_PASSWORD is set and non-empty (auth enabled). */
export function isGmAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const pw = env.GM_PASSWORD;
  return typeof pw === "string" && pw.length > 0;
}

/** sha256 digest (fixed 32-byte length — lets timingSafeEqual compare secrets). */
function sha256(input: string): Buffer {
  return crypto.createHash("sha256").update(input, "utf8").digest();
}

/** HMAC key for cookie tokens: SESSION_SECRET when set, else sha256(GM_PASSWORD). */
function gmHmacKey(env: NodeJS.ProcessEnv): Buffer {
  const secret = env.SESSION_SECRET;
  if (typeof secret === "string" && secret.length > 0) {
    return sha256(secret);
  }
  return sha256(env.GM_PASSWORD ?? "");
}

/**
 * Timing-safe password check (sha256 both sides, then timingSafeEqual).
 * Always false when auth is disabled — callers normally check
 * isGmAuthEnabled first, but this keeps the helper safe on its own.
 */
export function gmPasswordMatches(pw: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof pw !== "string" || !isGmAuthEnabled(env)) return false;
  const expected = env.GM_PASSWORD ?? "";
  return crypto.timingSafeEqual(sha256(pw), sha256(expected));
}

/** Mint a fresh cookie value: `<random-token>.<hmac-sha256(token)>`. */
export function issueGmCookieValue(env: NodeJS.ProcessEnv = process.env): string {
  const token = crypto.randomBytes(32).toString("hex");
  const mac = crypto.createHmac("sha256", gmHmacKey(env)).update(token, "utf8").digest("hex");
  return `${token}.${mac}`;
}

/**
 * Verify a cookie value by recomputing the HMAC of its token part and
 * comparing in constant time. Rejects missing separators, malformed macs and
 * anything signed with a different key (length mismatch short-circuits to
 * false BEFORE timingSafeEqual, which would throw on unequal lengths —
 * comparing against a freshly computed 64-char hex mac leaks nothing).
 */
export function isValidGmCookieValue(
  value: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  const dot = value.indexOf(".");
  if (dot <= 0 || dot === value.length - 1) return false;
  const token = value.slice(0, dot);
  const mac = value.slice(dot + 1);
  const expected = crypto.createHmac("sha256", gmHmacKey(env)).update(token, "utf8").digest("hex");
  const a = Buffer.from(mac, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Raw Set-Cookie header string for a minted (or otherwise valid) value.
 *  `secure` appends `; Secure` — set it when the request is https (behind a
 *  TLS-terminating proxy or a native https server) so the cookie is never
 *  sent over plain http. */
export function gmCookieHeader(value: string, secure = false): string {
  const secureAttr = secure ? "; Secure" : "";
  return `${GM_COOKIE_NAME}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${GM_COOKIE_MAX_AGE_SECONDS}${secureAttr}`;
}

/** Raw Set-Cookie header string that expires/clears the cookie. */
export function gmCookieClearHeader(): string {
  return `${GM_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}
