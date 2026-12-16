/**
 * Signing in, and staying signed in.
 *
 * Replaces Supabase Auth with the two things this site actually used it for:
 * check a password, remember the person.
 *
 * PASSWORDS
 *
 * The hashes came across from auth.users exactly as they were — twenty of
 * them, every one `$2a$` and sixty characters. bcrypt is bcrypt, so an
 * existing password verifies here without anybody being asked to set a new
 * one. That was the single thing in this migration that could not have been
 * recovered later, and it is why the export ran before anything else.
 *
 * SESSIONS
 *
 * A signed cookie, not a session table. The payload is the user id and an
 * expiry; the signature is HMAC-SHA256 over both with SIGNING_SECRET. Nothing
 * to store, nothing to clean up, and no round trip to the database to find out
 * who is asking.
 *
 * What that costs, said plainly: a token cannot be revoked one at a time. A
 * leaked cookie is good until it expires, and the way to end every session at
 * once is to change SIGNING_SECRET. For a panel with twenty accounts behind
 * one company's login, that is the right trade; for a bank it would not be.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";

/** Fourteen days. Long enough not to annoy, short enough to matter. */
const LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

const base64url = (input) => Buffer.from(input).toString("base64url");

function sign(payload, secret) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/**
 * A token for this user.
 *
 * `<base64url(json)>.<signature>` — the payload is readable by anyone holding
 * the cookie, which is fine: it says a uuid and a timestamp, both of which
 * that person already is. What it is not is forgeable.
 */
export function issue(userId, secret, now = Date.now()) {
  const payload = base64url(JSON.stringify({ u: userId, e: now + LIFETIME_MS }));
  return `${payload}.${sign(payload, secret)}`;
}

/**
 * The user id inside a token, or null.
 *
 * Null for every kind of wrong — missing, malformed, badly signed, expired.
 * The caller gets "not signed in" and no hint about which, because the
 * difference is only useful to somebody trying tokens.
 */
export function read(token, secret, now = Date.now()) {
  if (typeof token !== "string") return null;

  const dot = token.lastIndexOf(".");
  if (dot < 1) return null;

  const payload = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const expected = sign(payload, secret);

  /* Constant time: a plain === leaks where two signatures first differ, and a
     few thousand tries turns that into a valid one. Lengths are compared
     first because timingSafeEqual throws on a mismatch rather than returning
     false, and a thrown error is itself a signal. */
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (typeof claims?.u !== "string" || typeof claims?.e !== "number") return null;
  if (claims.e <= now) return null;
  return claims.u;
}

/**
 * Does this password match this hash?
 *
 * Always runs a comparison, even when there is no hash to compare against. An
 * unknown email that returns instantly while a known one takes eighty
 * milliseconds tells somebody which addresses are real, and the admin
 * addresses here are the company's own staff.
 */
const NOBODY = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export async function verifyPassword(password, hash) {
  const against = hash || NOBODY;
  const ok = await bcrypt.compare(String(password ?? ""), against);
  return Boolean(hash) && ok;
}

/** A new hash, for a password somebody sets or resets. */
export const hashPassword = (password) => bcrypt.hash(String(password), 10);

/** A one-off token for a password reset link or an invite. */
export const randomToken = () => randomBytes(32).toString("base64url");

/**
 * What goes in the database instead of the token.
 *
 * Plain SHA-256, no salt and no work factor, and that is correct here rather
 * than lazy: a 32-byte random token has nothing to guess, so the slowness that
 * protects a PASSWORD protects nothing at all. What this buys is that the
 * stored row cannot be used -- a copy of the table, or a backup on somebody's
 * laptop, holds hashes of links rather than working links.
 *
 * Hex, not base64url, because the column is CHAR(64) and a fixed width is the
 * thing an index likes.
 */
export const hashToken = (token) =>
  createHash("sha256").update(String(token)).digest("hex");

/**
 * How long a reset link is good for.
 *
 * One hour, which is what Supabase's links were, and what the reset page has
 * been telling people for months: "reset links are good for one hour". The
 * number is here and the sentence is there, so this is the one that has to
 * move if it ever changes.
 */
export const RESET_MINUTES = 60;

/**
 * And how long before the same address may ask again.
 *
 * Nothing authenticates the forgot-password form -- it cannot, the person has
 * lost their way in -- so it is the one endpoint on this API that sends mail
 * for a stranger. Supabase capped it per project, 30 an hour across every
 * address, which is why approving a new admin could exhaust the reset mail for
 * everybody else. Per address is the fairer shape: whoever is pressing the
 * button is the only person it slows down.
 *
 * A minute, not an hour. The person pressing it twice is usually pressing it
 * because nothing arrived, and punishing that for an hour is how a reset turns
 * into a phone call.
 */
export const RESET_COOLDOWN_SECONDS = 60;

/**
 * The cookie, with the flags that make it worth having.
 *
 * HttpOnly so a script on the page cannot read it, Secure so it never travels
 * in the clear, SameSite=Lax so another site cannot cause a request that
 * carries it — which is the whole of CSRF for a cookie-authenticated API.
 */
export const COOKIE = "buildon_session";

export function cookieHeader(token, { secure = true } = {}) {
  const parts = [
    `${COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(LIFETIME_MS / 1000)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookieHeader({ secure = true } = {}) {
  const parts = [`${COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** The session cookie out of a Cookie header, or null. */
export function cookieFrom(header) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at === -1) continue;
    if (part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim();
  }
  return null;
}
