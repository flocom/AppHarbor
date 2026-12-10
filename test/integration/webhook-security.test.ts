import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupIntegration, settle, SHOP } from './setup.js';

/**
 * The webhook HMAC covers the body only: topic, shop, event id and triggered-at headers can be
 * rewritten by anyone replaying a captured signed body. Destructive handlers must not be
 * reachable that way.
 */
describe('webhook replay / header tampering', () => {
  let t: Awaited<ReturnType<typeof setupIntegration>>;
  beforeAll(async () => {
    t = await setupIntegration();
    const r = await t.http.request('/demo-timer/auth/session', {
      method: 'POST',
      headers: { authorization: `Bearer ${t.sessionToken()}` },
    });
    expect(r.status).toBe(200);
  });
  afterAll(async () => t.close());

  async function installed() {
    const row = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('app_slug', '=', 'demo-timer')
      .where('shop_domain', '=', SHOP)
      .executeTakeFirst();
    return !!row?.installed && row.access_token_enc !== null;
  }

  it('refuses a delivery without X-Shopify-Triggered-At (would bypass the age/ordering checks)', async () => {
    const r = await t.webhook('app/uninstalled', { id: 1, myshopify_domain: SHOP }, { triggeredAt: null });
    expect(r.status).toBe(400);
    await settle(t.ctx);
    expect(await installed()).toBe(true);
  });

  it('refuses a delivery triggered in the future', async () => {
    const r = await t.webhook(
      'app/uninstalled',
      { id: 1, myshopify_domain: SHOP },
      { triggeredAt: '2026-12-09T10:00:00Z' },
    );
    expect(r.status).toBe(400);
    await settle(t.ctx);
    expect(await installed()).toBe(true);
  });

  it('refuses an app/uninstalled body replayed under the shop/redact topic', async () => {
    const r = await t.webhook('shop/redact', { id: 1, myshopify_domain: SHOP, domain: 'x.example' });
    expect(r.status).toBe(400);
    await settle(t.ctx);
    expect(await installed()).toBe(true);
  });

  it('refuses a customers/redact body replayed under the shop/redact topic', async () => {
    const r = await t.webhook('shop/redact', {
      shop_id: 1,
      shop_domain: SHOP,
      customer: { id: 9 },
      orders_to_redact: [],
    });
    expect(r.status).toBe(400);
    await settle(t.ctx);
    expect(await installed()).toBe(true);
  });

  it('refuses a shop/redact body replayed under app/uninstalled', async () => {
    const r = await t.webhook('app/uninstalled', { shop_id: 1, shop_domain: SHOP });
    expect(r.status).toBe(400);
    await settle(t.ctx);
    expect(await installed()).toBe(true);
  });

  it('refuses a data_request body replayed under customers/redact', async () => {
    const r = await t.webhook('customers/redact', {
      shop_id: 1,
      shop_domain: SHOP,
      customer: { id: 9 },
      orders_requested: [],
      data_request: { id: 5 },
    });
    expect(r.status).toBe(400);
  });

  it('still accepts genuine deliveries of each handled topic', async () => {
    const ok = [
      [
        'customers/data_request',
        { shop_id: 1, shop_domain: SHOP, customer: { id: 9 }, data_request: { id: 5 } },
      ],
      ['customers/redact', { shop_id: 1, shop_domain: SHOP, customer: { id: 9 }, orders_to_redact: [] }],
      ['orders/create', { id: 1 }],
    ] as const;
    for (const [topic, body] of ok) expect((await t.webhook(topic, body)).status).toBe(200);
    await settle(t.ctx);
  });
});
