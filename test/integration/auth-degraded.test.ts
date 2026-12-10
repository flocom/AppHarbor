import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupIntegration } from './setup.js';

describe('admin auth when the Admin API is failing', () => {
  let t: Awaited<ReturnType<typeof setupIntegration>>;
  beforeAll(async () => {
    t = await setupIntegration();
  });
  afterAll(async () => t.close());

  it('a successful token exchange is not turned into a 502 by a failed plan refresh', async () => {
    const shop = 'degraded-admin.myshopify.com';
    t.mock.state.graphqlStatus = 403;
    try {
      const r = await t.http.request('/demo-timer/auth/session', {
        method: 'POST',
        headers: { authorization: `Bearer ${t.sessionToken(shop)}` },
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, shop, plan: { key: 'free' } });
      const row = await t.ctx.db
        .selectFrom('shops')
        .selectAll()
        .where('shop_domain', '=', shop)
        .executeTakeFirstOrThrow();
      expect(row.installed).toBe(true);
    } finally {
      t.mock.state.graphqlStatus = undefined;
    }
  });
});
