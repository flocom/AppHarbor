import type { Redis } from 'ioredis';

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
