import type { Redis } from 'ioredis';
import { logger } from './logger.js';
import { REQUEST_REDIS_TIMEOUT_MS, withTimeout } from './redis.js';

/** Fixed-window counter in Redis (shared by all processes). */
export async function hitRateLimit(
  redis: Redis,
  scope: string,
  id: string,
  limitPerMinute: number,
  now = Date.now(),
): Promise<{ allowed: boolean; count: number; retryAfter: number }> {
  const window = Math.floor(now / 60_000);
  const key = `rl:${scope}:${id}:${window}`;
  const res = await redis.multi().incr(key).expire(key, 70).exec();
  const count = Number(res?.[0]?.[1] ?? 0);
  return { allowed: count <= limitPerMinute, count, retryAfter: 60 - Math.floor((now % 60_000) / 1000) };
}

let lastDegradedLog = 0;

/**
 * hitRateLimit for the app-host request paths, failing OPEN: when Redis is unreachable or slow
 * (outage, Sentinel failover) the request is allowed after at most `timeoutMs`, so a Redis problem
 * never turns into an outage for merchants or storefronts (ioredis would otherwise keep each
 * command queued for ~15-20 s). `degraded` tells the caller the limit was not enforced.
 * Security-sensitive limits (console login) must keep using hitRateLimit (fails closed).
 */
export async function hitRateLimitFailOpen(
  redis: Redis,
  scope: string,
  id: string,
  limitPerMinute: number,
  now = Date.now(),
  timeoutMs = REQUEST_REDIS_TIMEOUT_MS,
): Promise<{ allowed: boolean; count: number; retryAfter: number; degraded?: boolean }> {
  try {
    return await withTimeout(hitRateLimit(redis, scope, id, limitPerMinute, now), timeoutMs);
  } catch (e) {
    if (Date.now() - lastDegradedLog > 10_000) {
      lastDegradedLog = Date.now();
      logger.warn({ scope, err: (e as Error).message }, 'rate limit not enforced: redis unavailable');
    }
    return { allowed: true, count: 0, retryAfter: 60 - Math.floor((now % 60_000) / 1000), degraded: true };
  }
}
