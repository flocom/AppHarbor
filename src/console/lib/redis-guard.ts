import type { Redis } from 'ioredis';

/**
 * Bounded Redis calls for the console.
 *
 * The shared client (src/lib/redis.ts) queues commands while Redis is unreachable and retries each
 * one for ~20 s: right for background workers, wrong for an interactive console where every poll
 * would hang that long and then fail. Console calls go through guardRedis():
 *   - the client is (re)connecting after a loss or closed: fail at once;
 *   - otherwise the command gets REDIS_OP_TIMEOUT_MS to answer.
 * Failures surface as RedisUnavailableError, answered with a clear 503 (app.onError) or, where the
 * call is only a defence in depth (the per-IP rate limit), ignored (fail open).
 */
export const REDIS_OP_TIMEOUT_MS = 2_000;

export class RedisUnavailableError extends Error {
  constructor(reason: string) {
    super(`redis unavailable: ${reason}`);
    this.name = 'RedisUnavailableError';
  }
}

/** Initial connection states in which a command is still worth a (bounded) wait. */
const STARTING = new Set(['wait', 'connecting', 'connect', 'ready']);

export function redisUsable(redis: Pick<Redis, 'status'>): boolean {
  return STARTING.has(redis.status);
}

export async function guardRedis<T>(
  redis: Pick<Redis, 'status'>,
  op: () => Promise<T>,
  timeoutMs = REDIS_OP_TIMEOUT_MS,
): Promise<T> {
  if (!redisUsable(redis)) throw new RedisUnavailableError(redis.status);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RedisUnavailableError('timeout')), timeoutMs);
  });
  try {
    return await Promise.race([op(), timeout]);
  } catch (e) {
    if (e instanceof RedisUnavailableError) throw e;
    // Connection-level errors (MaxRetriesPerRequestError, "Connection is closed", ...).
    if (e instanceof Error && /connection|max retries|stream isn't writeable|ECONN/i.test(e.message))
      throw new RedisUnavailableError(e.message);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
