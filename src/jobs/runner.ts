import type { Redis } from 'ioredis';
import { logger } from '../lib/logger.js';
import { acquireLock } from '../lib/redis.js';

/**
 * Runs cron jobs under a cluster-wide Redis lock so two workers never run one concurrently.
 *
 * `runLocked` NEVER rejects: croner awaits the callback without catching, so a rejection (Redis
 * unreachable while taking or releasing the lock, a job throwing) would be an unhandled promise
 * rejection, which terminates the worker process (Node default) and crash-loops it for the whole
 * duration of a Redis outage.
 */
export function createJobRunner(redis: Redis) {
  const running = new Set<Promise<void>>();
  let stopping = false;

  async function inner(name: string, ttlMs: number, fn: () => Promise<unknown>): Promise<void> {
    let release: (() => Promise<void>) | null;
    try {
      release = await acquireLock(redis, `lock:job:${name}`, ttlMs);
    } catch (e) {
      logger.error({ job: name, err: (e as Error).message }, 'job skipped: could not take its lock');
      return;
    }
    if (!release) {
      logger.info({ job: name }, 'job already running elsewhere; skipped');
      return;
    }
    const start = Date.now();
    try {
      const result = await fn();
      logger.info({ job: name, ms: Date.now() - start, result }, 'job finished');
    } catch (e) {
      logger.error({ job: name, err: (e as Error).message }, 'job failed');
    } finally {
      // If the release fails the lock simply expires after ttlMs.
      await release().catch((e: unknown) =>
        logger.warn({ job: name, err: (e as Error).message }, 'job lock release failed'),
      );
    }
  }

  return {
    running,
    stop() {
      stopping = true;
    },
    async runLocked(name: string, ttlMs: number, fn: () => Promise<unknown>): Promise<void> {
      if (stopping) return;
      const p = inner(name, ttlMs, fn).catch((e: unknown) =>
        logger.error({ job: name, err: (e as Error).message }, 'job runner error'),
      );
      running.add(p);
      try {
        await p;
      } finally {
        running.delete(p);
      }
    },
  };
}
