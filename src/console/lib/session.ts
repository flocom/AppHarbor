import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Console sessions (pure helpers; storage in routes/middleware).
 *
 * Opaque random token (32 bytes) in the cookie `__Host-console_session` (Secure, HttpOnly,
 * SameSite=Strict, Path=/, no Domain). Only sha256(token) is stored (admin_sessions.token_hash),
 * so a database leak does not yield usable sessions.
 */
export const SESSION_COOKIE = '__Host-console_session';
export const SESSION_ABSOLUTE_MS = 12 * 3600_000;
export const SESSION_IDLE_MS = 30 * 60_000;
/** last_seen_at is refreshed at most this often (fewer writes). */
export const SESSION_TOUCH_MS = 60_000;
export const MAX_SESSIONS_PER_USER = 10;
/** Step-up: sensitive actions need a passkey assertion within this window. */
export const STEP_UP_WINDOW_MS = 5 * 60_000;

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Opaque public id of a session (for listing / revoking), derived from the stored hash. */
export function publicSessionId(tokenHash: string): string {
  return createHash('sha256').update(`sid:${tokenHash}`).digest('base64url').slice(0, 22);
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Cookie tokens are 43 base64url chars; anything else is rejected before touching the DB. */
export function isWellFormedToken(t: string | undefined): t is string {
  return typeof t === 'string' && /^[A-Za-z0-9_-]{43}$/.test(t);
}

export function sessionCookie(token: string, maxAgeMs = SESSION_ABSOLUTE_MS): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}

export interface SessionRowLike {
  created_at: Date;
  expires_at: Date;
  last_seen_at: Date;
}
export interface SessionUserLike {
  email: string;
  disabled_at: Date | null;
}

export type SessionVerdict = 'ok' | 'expired' | 'idle' | 'disabled' | 'email_mismatch';

/**
 * Is a stored session still usable for this request?
 * Absolute lifetime (expires_at, 12h from creation), idle timeout (30 min since last_seen_at),
 * user still active, and bound to the Cloudflare Access identity that created it.
 */
export function evaluateSession(
  row: SessionRowLike,
  user: SessionUserLike,
  accessEmail: string,
  now: Date,
): SessionVerdict {
  const t = now.getTime();
  if (t >= row.expires_at.getTime() || t >= row.created_at.getTime() + SESSION_ABSOLUTE_MS) return 'expired';
  if (t - row.last_seen_at.getTime() >= SESSION_IDLE_MS) return 'idle';
  if (user.disabled_at) return 'disabled';
  if (!safeEqual(user.email.toLowerCase(), accessEmail.toLowerCase())) return 'email_mismatch';
  return 'ok';
}

export function needsTouch(lastSeen: Date, now: Date): boolean {
  return now.getTime() - lastSeen.getTime() >= SESSION_TOUCH_MS;
}

/** Step-up freshness: a passkey assertion at `at` (epoch ms) still valid at `now`? */
export function isStepUpFresh(at: number | null | undefined, now: number): boolean {
  return typeof at === 'number' && Number.isFinite(at) && at <= now + 1000 && now - at < STEP_UP_WINDOW_MS;
}
