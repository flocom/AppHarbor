import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupIntegration, SHOP } from './setup.js';
import { buildHttpApp } from '../../src/http/app.js';
import { createRedis } from '../../src/lib/redis.js';
import type { Ctx } from '../../src/context.js';

/**
 * Redis unreachable (outage, failover in progress): request paths must answer fast instead of
 * waiting for ioredis' reconnect budget (~20 s per command), and must never block storefronts.
 */
describe('Redis unavailable on request paths', () => {
  let t: Awaited<ReturnType<typeof setupIntegration>>;
  let dead: ReturnType<typeof createRedis>;
  let http: ReturnType<typeof buildHttpApp>;
  beforeAll(async () => {
    t = await setupIntegration();
    const r = await t.http.request('/demo-timer/auth/session', {
      method: 'POST',
      headers: { authorization: `Bearer ${t.sessionToken()}` },
    });
    expect(r.status).toBe(200);
    // Nothing listens on port 1: every command waits in the offline queue.
    dead = createRedis('redis://127.0.0.1:1/0');
    const deadCtx: Ctx = { ...t.ctx, redis: dead };
    http = buildHttpApp(deadCtx);
  });
  afterAll(async () => {
    dead.disconnect();
    await t.close();
  });

  async function timed(p: Response | Promise<Response>) {
    const start = Date.now();
    const res = await p;
    return { res, ms: Date.now() - start };
  }

  it('storefront quota check fails open quickly', async () => {
    const { res, ms } = await timed(http.request(t.proxyUrl('/quota')));
    expect(ms).toBeLessThan(3000);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ blocked: false });
  });

  it('storefront usage beacon answers 503 quickly', async () => {
    const { res, ms } = await timed(
      http.request(t.proxyUrl('/usage'), {
        method: 'POST',
        body: JSON.stringify({ events: [{ metric: 'views', count: 1 }] }),
      }),
    );
    expect(ms).toBeLessThan(6000);
    expect(res.status).toBe(503);
  });

  it('admin auth (global rate limit + subscription throttle) still works', async () => {
    const { res, ms } = await timed(
      http.request('/demo-timer/auth/session', {
        method: 'POST',
        headers: { authorization: `Bearer ${t.sessionToken()}` },
      }),
    );
    expect(ms).toBeLessThan(4000);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, shop: SHOP });
  });

  it('admin status falls back to consolidated usage quickly', async () => {
    const { res, ms } = await timed(
      http.request('/demo-timer/api/status', { headers: { authorization: `Bearer ${t.sessionToken()}` } }),
    );
    expect(ms).toBeLessThan(4000);
    expect(res.status).toBe(200);
  });

  it('static front is served (global rate limit fails open)', async () => {
    const { res, ms } = await timed(http.request('/demo-timer/'));
    expect(ms).toBeLessThan(3000);
    expect(res.status).not.toBe(500);
  });
});
