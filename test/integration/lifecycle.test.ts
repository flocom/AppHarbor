import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupIntegration, settle, SHOP } from './setup.js';
import { maintenanceJob } from '../../src/jobs/index.js';
import { DRAIN_PROBE_HEADER, resetLifecycleForTests, startDraining } from '../../src/lib/lifecycle.js';

/** Simulated install -> uninstall webhook -> shop/redact purge. */
describe('install / uninstall / GDPR purge', () => {
  let t: Awaited<ReturnType<typeof setupIntegration>>;
  beforeAll(async () => {
    t = await setupIntegration();
  });
  afterAll(async () => t.close());

  it('health endpoints', async () => {
    expect((await t.http.request('/healthz')).status).toBe(200);
    const r = await t.http.request('/readyz');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, checks: { postgres: 'ok', redis: 'ok' } });
  });

  it('reports draining on SIGTERM so the proxy takes the instance out of rotation', async () => {
    startDraining();
    try {
      const probe = { headers: { [DRAIN_PROBE_HEADER]: '1' } };
      const h = await t.http.request('/healthz', probe);
      expect(h.status).toBe(503);
      expect(h.headers.get('connection')).toBe('close');
      expect((await t.http.request('/readyz', probe)).status).toBe(503);
      // Everyone else still sees a working instance while the proxy takes it out of rotation.
      const pub = await t.http.request('/healthz');
      expect(pub.status).toBe(200);
      expect(pub.headers.get('connection')).toBe('close');
      expect((await t.http.request('/readyz')).status).toBe(200);
    } finally {
      resetLifecycleForTests();
    }
    expect((await t.http.request('/healthz')).status).toBe(200);
  });

  it('serves the embedded front with frame-ancestors CSP', async () => {
    const r = await t.http.request('/demo-timer/?shop=evil.myshopify.com');
    expect(r.status).toBe(200);
    // Unsigned shop param is not trusted.
    expect(r.headers.get('content-security-policy')).toBe('frame-ancestors https://admin.shopify.com;');
    const html = await r.text();
    expect(html).toContain('content="client-id-demo-123"');
    expect(html).toContain('data-base="/demo-timer"');
    expect((await t.http.request('/demo-timer/app.js')).status).toBe(200);
    expect((await t.http.request('/demo-timer/..%2F..%2Fdemo-timer.json')).status).toBe(404);
    expect((await t.http.request('/unknown-app/')).status).toBe(404);
  });

  it('rejects admin API calls without a valid session token', async () => {
    const r = await t.http.request('/demo-timer/api/status');
    expect(r.status).toBe(401);
    expect(r.headers.get('x-shopify-retry-invalid-session-request')).toBe('1');
    const r2 = await t.http.request('/demo-timer/auth/session', {
      method: 'POST',
      headers: { authorization: 'Bearer a.b.c' },
    });
    expect(r2.status).toBe(401);
  });

  it('installs via token exchange (expiring offline token), idempotently, with encrypted storage', async () => {
    const r = await t.http.request('/demo-timer/auth/session', {
      method: 'POST',
      headers: { authorization: `Bearer ${t.sessionToken()}` },
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, shop: SHOP, plan: { key: 'free' } });
    const exchange = t.mock.state.calls.find((c) => c.path === '/admin/oauth/access_token')!;
    const form = new URLSearchParams(exchange.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:token-exchange');
    expect(form.get('requested_token_type')).toBe('urn:shopify:params:oauth:token-type:offline-access-token');
    expect(form.get('expiring')).toBe('1');

    const row = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', SHOP)
      .executeTakeFirstOrThrow();
    expect(row.installed).toBe(true);
    expect(row.access_token_enc).not.toContain('shpat_');
    expect(row.shop_gid).toMatch(/^gid:\/\/shopify\/Shop\//);

    // Second call: no new exchange.
    const before = t.mock.state.calls.filter((c) => c.path === '/admin/oauth/access_token').length;
    const r2 = await t.http.request('/demo-timer/auth/session', {
      method: 'POST',
      headers: { authorization: `Bearer ${t.sessionToken()}` },
    });
    expect(r2.status).toBe(200);
    expect(t.mock.state.calls.filter((c) => c.path === '/admin/oauth/access_token').length).toBe(before);
  });

  it('returns status for the admin front', async () => {
    const r = await t.http.request('/demo-timer/api/status', {
      headers: { authorization: `Bearer ${t.sessionToken()}` },
    });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({
      shop: SHOP,
      plan: { key: 'free', label: 'Free' },
      limits: { views: 10, timers: 1 },
      usage: { views: { used: 0, limit: 10, period: '2026-12' } },
      quota: { blocked: false },
      banner: null,
      pricingUrl: 'https://admin.shopify.com/store/merchant-one/charges/demo-timer/pricing_plans',
    });
  });

  it('refreshes an expiring token with rotation', async () => {
    const { getAccessToken } = await import('../../src/services/shops.js');
    const app = t.ctx.registry.get('demo-timer')!;
    t.setNow(new Date('2026-12-08T10:58:00Z')); // token expires at 11:00 (1h), inside the 5 min margin
    const token = await getAccessToken(t.ctx, app, SHOP);
    const refresh = t.mock.state.calls.filter(
      (c) => new URLSearchParams(c.body).get('grant_type') === 'refresh_token',
    );
    expect(refresh).toHaveLength(1);
    expect(new URLSearchParams(refresh[0]!.body).get('refresh_token')).toBe('shprt_1');
    expect(token).toBe('shpat_2');
    t.setNow(new Date('2026-12-08T10:00:00Z'));
  });

  it('webhooks: rejects bad HMAC, deduplicates on event id', async () => {
    expect((await t.webhook('app/uninstalled', { id: 1 }, { secret: 'wrong-secret-xxxxxxxx' })).status).toBe(
      401,
    );
    const r = await t.webhook('app/uninstalled', { id: 1, myshopify_domain: 'other.myshopify.com' });
    expect(r.status).toBe(400); // header/body shop mismatch
  });

  it('ignores an app/uninstalled triggered before the current install (late retry)', async () => {
    const r = await t.webhook(
      'app/uninstalled',
      { id: 1, myshopify_domain: SHOP },
      { triggeredAt: '2026-12-07T00:00:00Z' },
    );
    expect(r.status).toBe(200);
    await settle(t.ctx);
    const row = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', SHOP)
      .executeTakeFirstOrThrow();
    expect(row.installed).toBe(true);
    expect(row.access_token_enc).not.toBeNull();
  });

  it('readyz does not leak infrastructure error messages', async () => {
    const body = (await (await t.http.request('/readyz')).json()) as { checks: Record<string, string> };
    expect(Object.values(body.checks).every((v) => v === 'ok' || v === 'error')).toBe(true);
  });

  it('app/uninstalled deletes tokens immediately; shop/redact purges data', async () => {
    // some usage first
    await t.http.request(t.proxyUrl('/usage'), {
      method: 'POST',
      body: JSON.stringify({ events: [{ metric: 'views', count: 3 }] }),
    });

    const ev = 'evt-uninstall-1';
    const r = await t.webhook('app/uninstalled', { id: 1, myshopify_domain: SHOP }, { eventId: ev });
    expect(r.status).toBe(200);
    const dup = await t.webhook('app/uninstalled', { id: 1, myshopify_domain: SHOP }, { eventId: ev });
    expect(await dup.json()).toMatchObject({ duplicate: true });
    await settle(t.ctx);

    let row = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', SHOP)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ installed: false, access_token_enc: null, refresh_token_enc: null });

    // Proxy usage is refused once uninstalled (cache may hold for 60s; use another check)
    const status = await t.http.request('/demo-timer/api/status', {
      headers: { authorization: `Bearer ${t.sessionToken()}` },
    });
    expect(status.status).toBe(409);

    // Compliance webhooks
    expect(
      (
        await t.webhook('customers/data_request', {
          shop_id: 1,
          shop_domain: SHOP,
          customer: { id: 9, email: 'a@b.c' },
          orders_requested: [1],
          data_request: { id: 5 },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await t.webhook('customers/redact', {
          shop_id: 1,
          shop_domain: SHOP,
          customer: { id: 9, email: 'a@b.c', phone: '+1' },
          orders_to_redact: [1, 2],
        })
      ).status,
    ).toBe(200);
    expect((await t.webhook('shop/redact', { shop_id: 1, shop_domain: SHOP })).status).toBe(200);
    await settle(t.ctx);

    row = (await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', SHOP)
      .executeTakeFirst())!;
    expect(row).toBeUndefined();
    const keys = await t.ctx.redis.keys(`u?:demo-timer:${SHOP}:*`);
    expect(keys).toEqual([]);

    const gdpr = await t.ctx.db.selectFrom('gdpr_requests').selectAll().orderBy('id').execute();
    expect(gdpr.map((g) => [g.topic, g.status])).toEqual([
      ['customers/data_request', 'done'],
      ['customers/redact', 'done'],
      ['shop/redact', 'done'],
    ]);
    // PII minimised after completion
    expect(JSON.stringify(gdpr.map((g) => g.payload))).not.toContain('a@b.c');
    const audit = await t.ctx.db
      .selectFrom('audit_log')
      .select('action')
      .where('shop_domain', '=', SHOP)
      .execute();
    const actions = audit.map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'shop.installed',
        'shop.uninstalled.tokens_deleted',
        'gdpr.completed.shop/redact',
        'gdpr.completed.customers/redact',
        'gdpr.completed.customers/data_request',
      ]),
    );

    // Worker safety net has nothing left to do
    expect(await maintenanceJob(t.ctx)).toMatchObject({ gdpr: { done: 0, failed: 0 } });
  });
});
