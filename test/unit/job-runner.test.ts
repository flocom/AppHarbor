import { afterAll, describe, expect, it } from 'vitest';
import { Cron } from 'croner';
import { createRedis } from '../../src/lib/redis.js';
import { createJobRunner } from '../../src/jobs/runner.js';

describe('job runner', () => {
  // Nothing listens on port 1: lock commands fail after one reconnect attempt.
  const dead = createRedis('redis://127.0.0.1:1/0', { maxRetriesPerRequest: 1 });
  afterAll(() => dead.disconnect());

  it('never rejects when Redis is unreachable (croner would surface an unhandled rejection)', async () => {
    const runner = createJobRunner(dead);
    let ran = false;
    await expect(
      runner.runLocked('t', 1000, async () => {
        ran = true;
      }),
    ).resolves.toBeUndefined();
    expect(ran).toBe(false);
    expect(runner.running.size).toBe(0);
  });

  it('a cron firing while Redis is down does not raise an unhandled rejection', async () => {
    const runner = createJobRunner(dead);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      let fired = 0;
      const job = new Cron('* * * * * *', { protect: true }, async () => {
        fired++;
        await runner.runLocked('cron', 1000, async () => undefined);
      });
      const until = Date.now() + 8000;
      while (fired < 1 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      // let the failing lock attempt settle
      await new Promise((r) => setTimeout(r, 1500));
      job.stop();
      expect(fired).toBeGreaterThan(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 15_000);

  it('runs the job and swallows its error', async () => {
    const redis = createRedis(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/3', {
      maxRetriesPerRequest: 1,
    });
    try {
      await redis.ping();
    } catch {
      redis.disconnect();
      return; // no local Redis: covered by the integration suite
    }
    const runner = createJobRunner(redis);
    let ran = false;
    await runner.runLocked(`t-${Date.now()}`, 1000, async () => {
      ran = true;
      throw new Error('boom');
    });
    expect(ran).toBe(true);
    redis.disconnect();
  });
});
