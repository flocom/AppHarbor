import { Redis, type RedisOptions } from 'ioredis';

/**
 * The app talks to `redis:6379`, an HAProxy that only routes to the node reporting
 * `role:master` (Sentinel-managed). During a failover the connection is cut (or the old master
 * answers READONLY for a moment); the options below make that transparent:
 *  - reconnect forever with capped exponential backoff + jitter;
 *  - commands issued while disconnected wait in the offline queue, and commands that were in
 *    flight when the socket died are re-sent after reconnect;
 *  - a READONLY reply (we still reach a demoted master) forces a reconnect and re-sends the
 *    command (reconnectOnError → 2), HAProxy then routes the new connection to the new master;
 *  - maxRetriesPerRequest bounds how many reconnect attempts a single command survives
 *    (~20 attempts ≈ 15–20 s, comfortably above a Sentinel failover of ~4–6 s).
 */
export interface CreateRedisOptions {
  onReconnect?: (info: { attempt: number; delayMs: number }) => void;
  maxRetriesPerRequest?: number;
}

export const REDIS_RECONNECT_MAX_DELAY_MS = 1_000;

export function redisRetryDelay(times: number, rand = Math.random): number {
  const d = Math.min(REDIS_RECONNECT_MAX_DELAY_MS, 50 * 2 ** Math.max(0, times - 1));
  return Math.round(d * (0.75 + rand() * 0.5));
}

/** Errors that mean "you are talking to a replica": reconnect and re-send the command. */
export function isRedisFailoverError(err: Pick<Error, 'message'>): boolean {
  return /^(READONLY|MASTERDOWN|LOADING|NOREPLICAS)\b/.test(err.message);
}

export function redisOptions(opts: CreateRedisOptions = {}): RedisOptions {
  return {
    maxRetriesPerRequest: opts.maxRetriesPerRequest ?? 20,
    enableReadyCheck: true,
    enableOfflineQueue: true,
    autoResendUnfulfilledCommands: true,
    lazyConnect: false,
    connectTimeout: 3_000,
    keepAlive: 10_000,
    connectionName: process.env.SERVICE_NAME ?? 'app-host',
    retryStrategy: (times) => {
      const delayMs = redisRetryDelay(times);
      opts.onReconnect?.({ attempt: times, delayMs });
      return delayMs;
    },
    reconnectOnError: (err) => (isRedisFailoverError(err) ? 2 : false),
  };
}

export function createRedis(url: string, opts: CreateRedisOptions = {}): Redis {
  const redis = new Redis(url, redisOptions(opts));
  // Connection errors are handled by the retry strategy; an unhandled 'error' event would
  // only spam stderr ("Unhandled error event").
  redis.on('error', () => {});
  return redis;
}

/** Distributed lock (SET NX PX). Returns a release function or null if not acquired. */
export async function acquireLock(
  redis: Redis,
  key: string,
  ttlMs: number,
): Promise<(() => Promise<void>) | null> {
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const ok = await redis.set(key, token, 'PX', ttlMs, 'NX');
  if (ok !== 'OK') return null;
  return async () => {
    // Release only if we still own it.
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      key,
      token,
    );
  };
}

export class RedisTimeoutError extends Error {
  constructor(ms: number) {
    super(`redis command timed out after ${ms} ms`);
  }
}

/**
 * Bound how long a request path waits for Redis. ioredis keeps a command queued across
 * reconnects for up to maxRetriesPerRequest attempts (~15-20 s): fine for jobs, far too long for
 * an HTTP request. The underlying command is left to settle on its own (its rejection is
 * swallowed here so it can never surface as an unhandled rejection).
 */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  p.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RedisTimeoutError(ms)), ms);
    timer.unref();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Request-path budget for a Redis round trip (normally < 1 ms). */
export const REQUEST_REDIS_TIMEOUT_MS = 1_000;

export type { Redis };
