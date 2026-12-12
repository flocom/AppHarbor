import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { guardRedis } from './redis-guard.js';
import { STEP_UP_WINDOW_MS } from './session.js';

/**
 * Short-lived security state kept in Redis (shared by every console process):
 *   console:chal:<purpose>:<email>   WebAuthn challenge, 5 min, single use (GETDEL); purpose
 *                                    'confirm' is keyed <email>#<object> (one approval / consent)
 *   console:enroll:<sha256(code)>    one-time enrollment code -> {email, by}, 15 min, single use
 *   console:stepup:<token_hash>      time of the last passkey assertion of a session, 5 min
 *   console:fail:<id> / lock:<id>    failed-attempt counter and lockout
 */
export const CHALLENGE_TTL_S = 300;
export const ENROLL_TTL_S = 15 * 60;

export type ChallengePurpose = 'login' | 'enroll' | 'stepup' | 'add-passkey' | 'confirm';

const chalKey = (purpose: ChallengePurpose, email: string) => `console:chal:${purpose}:${email}`;

export async function saveChallenge(
  redis: Redis,
  purpose: ChallengePurpose,
  email: string,
  challenge: string,
) {
  await guardRedis(redis, () => redis.set(chalKey(purpose, email), challenge, 'EX', CHALLENGE_TTL_S));
}

/** Returns the challenge and deletes it (a challenge can be answered once). */
export async function takeChallenge(
  redis: Redis,
  purpose: ChallengePurpose,
  email: string,
): Promise<string | null> {
  return guardRedis(redis, () => redis.getdel(chalKey(purpose, email)));
}

// ---- one-time enrollment codes ----

export interface Enrollment {
  email: string;
  by: string;
  createdAt: string;
}

export function hashCode(code: string): string {
  return createHash('sha256').update(`enroll:${code}`).digest('hex');
}

export function isWellFormedCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(code);
}

/** Creates a 32-byte random code; only its hash is stored. Returns the clear code (shown once). */
export async function createEnrollment(
  redis: Redis,
  email: string,
  by: string,
  now = new Date(),
): Promise<string> {
  const code = randomBytes(32).toString('base64url');
  const value: Enrollment = { email, by, createdAt: now.toISOString() };
  await guardRedis(redis, () =>
    redis.set(`console:enroll:${hashCode(code)}`, JSON.stringify(value), 'EX', ENROLL_TTL_S),
  );
  return code;
}

export async function peekEnrollment(redis: Redis, code: string): Promise<Enrollment | null> {
  if (!isWellFormedCode(code)) return null;
  const raw = await guardRedis(redis, () => redis.get(`console:enroll:${hashCode(code)}`));
  return raw ? (JSON.parse(raw) as Enrollment) : null;
}

/** Atomically consume the code (single use). */
export async function consumeEnrollment(redis: Redis, code: string): Promise<Enrollment | null> {
  if (!isWellFormedCode(code)) return null;
  const raw = await guardRedis(redis, () => redis.getdel(`console:enroll:${hashCode(code)}`));
  return raw ? (JSON.parse(raw) as Enrollment) : null;
}

// ---- step-up ----

export async function markStepUp(redis: Redis, tokenHash: string, now = Date.now()) {
  await guardRedis(redis, () =>
    redis.set(`console:stepup:${tokenHash}`, String(now), 'PX', STEP_UP_WINDOW_MS),
  );
}

export async function stepUpAt(redis: Redis, tokenHash: string): Promise<number | null> {
  const v = await guardRedis(redis, () => redis.get(`console:stepup:${tokenHash}`));
  return v ? Number(v) : null;
}

export async function clearStepUp(redis: Redis, tokenHash: string) {
  await guardRedis(redis, () => redis.del(`console:stepup:${tokenHash}`));
}

// ---- failed attempts / lockout (exponential backoff) ----

export const FAIL_WINDOW_S = 15 * 60;
export const FREE_FAILURES = 5;
export const MAX_LOCK_S = 3600;

/** Lock duration after `failures` consecutive failures (0 = not locked). */
export function lockSeconds(failures: number): number {
  if (failures < FREE_FAILURES) return 0;
  return Math.min(MAX_LOCK_S, 30 * 2 ** (failures - FREE_FAILURES));
}

export async function isLocked(redis: Redis, id: string): Promise<number> {
  const ttl = await guardRedis(redis, () => redis.pttl(`console:lock:${id}`));
  return ttl > 0 ? Math.ceil(ttl / 1000) : 0;
}

export async function recordFailure(redis: Redis, id: string): Promise<number> {
  const key = `console:fail:${id}`;
  const res = await guardRedis(redis, () => redis.multi().incr(key).expire(key, FAIL_WINDOW_S).exec());
  const n = Number(res?.[0]?.[1] ?? 0);
  const lock = lockSeconds(n);
  if (lock > 0) await guardRedis(redis, () => redis.set(`console:lock:${id}`, '1', 'EX', lock));
  return n;
}

export async function clearFailures(redis: Redis, id: string) {
  await guardRedis(redis, () => redis.del(`console:fail:${id}`, `console:lock:${id}`));
}
