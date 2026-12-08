import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupIntegration, settle, SHOP } from './setup.js';
import { consolidateJob, monthlyResetJob, quotaJob } from '../../src/jobs/index.js';

/** Views via app proxy -> limit exceeded -> blocking metafield written (simulated Admin API). */
describe('usage -> quota -> metafield', () => {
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

  it('rejects unsigned / tampered proxy requests and bad batches', async () => {
    const url = t.proxyUrl('/usage');
    expect(
      (await t.http.request(url.replace('merchant-one', 'merchant-two'), { method: 'POST', body: '{}' }))
        .status,
    ).toBe(401);
    expect(
      (await t.http.request('/demo-timer/proxy/usage?shop=' + SHOP, { method: 'POST', body: '{}' })).status,
    ).toBe(401);
    expect(
      (
        await t.http.request(url, {
          method: 'POST',
          body: JSON.stringify({ events: [{ metric: 'nope', count: 1 }] }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.http.request(url, {
          method: 'POST',
          body: JSON.stringify({ events: [{ metric: 'views', count: 501 }] }),
        })
      ).status,
    ).toBe(400);
    expect((await t.http.request(url, { method: 'POST', body: 'not json' })).status).toBe(400);
  });

  it('counts batched views per shop / metric / month', async () => {
    const r = await t.http.request(t.proxyUrl('/usage'), {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({
        events: [
          { metric: 'views', count: 4 },
          { metric: 'views', count: 3 },
        ],
      }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, totals: { views: 7 }, blocked: false });
    expect(await t.ctx.redis.get(`uc:demo-timer:${SHOP}:views:2026-12`)).toBe('7');
  });

  it('consolidates Redis into usage_daily / usage_monthly idempotently', async () => {
    await consolidateJob(t.ctx);
    await consolidateJob(t.ctx);
    const daily = await t.ctx.db.selectFrom('usage_daily').selectAll().execute();
    expect(daily.map((d) => [d.day, Number(d.value)])).toEqual([['2026-12-08', 7]]);
    const monthly = await t.ctx.db.selectFrom('usage_monthly').selectAll().execute();
    expect(monthly.map((m) => [m.period, Number(m.value)])).toEqual([['2026-12', 7]]);
  });

  it('writes the $app quota metafield when the plan limit is exceeded', async () => {
    await t.http.request(t.proxyUrl('/usage'), {
      method: 'POST',
      body: JSON.stringify({ events: [{ metric: 'views', count: 5 }] }),
    });
    const res = await quotaJob(t.ctx);
    expect(res).toMatchObject({ checked: 1, changed: 1, errors: 0 });
    const mf = t.mock.state.metafields[SHOP]!['$app.quota']!;
    expect(mf.type).toBe('json');
    expect(JSON.parse(mf.value)).toMatchObject({
      blocked: true,
      reason: 'views',
      until: '2027-01-01T00:00:00.000Z',
      plan: 'free',
    });
    const set = t.mock.state.calls.find((c) => c.body.includes('metafieldsSet('))!;
    expect(JSON.parse(set.body).variables.metafields[0].ownerId).toMatch(/^gid:\/\/shopify\/Shop\//);

    // Idempotent: second run writes nothing.
    const writes = t.mock.state.calls.filter((c) => c.body.includes('metafieldsSet(')).length;
    expect(await quotaJob(t.ctx)).toMatchObject({ changed: 0 });
    expect(t.mock.state.calls.filter((c) => c.body.includes('metafieldsSet(')).length).toBe(writes);

    // Storefront sees it; admin gets the banner.
    const usage = await t.http.request(t.proxyUrl('/usage'), {
      method: 'POST',
      body: JSON.stringify({ events: [{ metric: 'views', count: 1 }] }),
    });
    expect(await usage.json()).toMatchObject({ blocked: true });
    const status = await (
      await t.http.request('/demo-timer/api/status', {
        headers: { authorization: `Bearer ${t.sessionToken()}` },
      })
    ).json();
    expect(status).toMatchObject({
      quota: { blocked: true, reason: 'views' },
      banner: { message: expect.any(String) },
    });
  });

  it('ignores a subscription webhook whose signed shop GID does not match (replayed delivery)', async () => {
    await t.webhook('app_subscriptions/update', {
      app_subscription: {
        admin_graphql_api_id: 'gid://shopify/AppSubscription/99',
        name: 'Pro',
        status: 'ACTIVE',
        admin_graphql_api_shop_id: 'gid://shopify/Shop/999999',
      },
    });
    await settle(t.ctx);
    const shop = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', SHOP)
      .executeTakeFirstOrThrow();
    expect(shop.plan_key).toBe('free');
  });

  it('refuses stale deliveries (X-Shopify-Triggered-At older than 72h)', async () => {
    const body = JSON.stringify({ app_subscription: { admin_graphql_api_id: 'x', status: 'ACTIVE' } });
    const { signWebhook } = await import('../../src/lib/hmac.js');
    const r = await t.http.request('/demo-timer/webhooks', {
      method: 'POST',
      body,
      headers: {
        'x-shopify-topic': 'app_subscriptions/update',
        'x-shopify-shop-domain': SHOP,
        'x-shopify-event-id': 'old-1',
        'x-shopify-triggered-at': '2026-12-01T00:00:00Z',
        'x-shopify-hmac-sha256': signWebhook(body, 'shpss_test_secret_0123456789abcdef'),
      },
    });
    expect(r.status).toBe(400);
  });

  it('removes the metafield as soon as the plan changes (app_subscriptions/update)', async () => {
    const gid = (
      await t.ctx.db
        .selectFrom('shops')
        .select('shop_gid')
        .where('shop_domain', '=', SHOP)
        .executeTakeFirstOrThrow()
    ).shop_gid;
    const r = await t.webhook('app_subscriptions/update', {
      app_subscription: {
        admin_graphql_api_id: 'gid://shopify/AppSubscription/77',
        name: 'Starter',
        status: 'ACTIVE',
        admin_graphql_api_shop_id: gid,
        plan_handle: 'starter',
        updated_at: '2026-12-08T10:00:00Z',
      },
    });
    expect(r.status).toBe(200);
    await settle(t.ctx);
    const shop = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', SHOP)
      .executeTakeFirstOrThrow();
    expect(shop.plan_key).toBe('starter');
    expect(t.mock.state.metafields[SHOP]!['$app.quota']).toBeUndefined();
    expect(await t.ctx.redis.exists(`qb:demo-timer:${SHOP}`)).toBe(0);
  });

  it('keeps the handle-resolved plan when the Admin API refresh only knows the name', async () => {
    // Shopify lists the subscription under a display name that is not in shopify_plan_names.
    t.mock.state.subscriptions[SHOP] = [
      { id: 'gid://shopify/AppSubscription/77', name: 'Starter (2026)', status: 'ACTIVE' },
    ];
    const { refreshSubscription } = await import('../../src/services/subscriptions.js');
    const res = await refreshSubscription(t.ctx, t.ctx.registry.get('demo-timer')!, SHOP);
    expect(res.planKey).toBe('starter');
    t.mock.state.subscriptions[SHOP] = [];
  });

  it('ignores out-of-order subscription webhooks', async () => {
    await t.webhook('app_subscriptions/update', {
      app_subscription: {
        admin_graphql_api_id: 'gid://shopify/AppSubscription/77',
        name: 'Starter',
        status: 'CANCELLED',
        plan_handle: 'starter',
        updated_at: '2026-12-08T09:00:00Z',
      },
    });
    await settle(t.ctx);
    const shop = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', SHOP)
      .executeTakeFirstOrThrow();
    expect(shop.plan_key).toBe('starter');
  });

  it('re-blocks on downgrade, then unblocks when the month changes', async () => {
    // Shopify now reports no active subscription -> default (free) plan on refresh.
    await t.webhook('app_subscriptions/update', {
      app_subscription: {
        admin_graphql_api_id: 'gid://shopify/AppSubscription/77',
        name: 'Starter',
        status: 'CANCELLED',
        plan_handle: 'starter',
      },
    });
    await settle(t.ctx);
    expect(t.mock.state.metafields[SHOP]!['$app.quota']).toBeDefined();

    t.setNow(new Date('2027-01-01T00:01:00Z'));
    const res = await monthlyResetJob(t.ctx);
    expect(res.closedPeriod).toBe('2026-12');
    expect(t.mock.state.metafields[SHOP]!['$app.quota']).toBeUndefined();
    expect(await t.ctx.redis.exists(`uc:demo-timer:${SHOP}:views:2026-12`)).toBe(0);
    const monthly = await t.ctx.db
      .selectFrom('usage_monthly')
      .selectAll()
      .where('period', '=', '2026-12')
      .executeTakeFirstOrThrow();
    expect(Number(monthly.value)).toBe(13);
  });

  it('rate limits proxy calls per shop', async () => {
    const app = t.ctx.registry.get('demo-timer')!;
    app.config.proxy.rate_limit_per_minute = 3;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await t.http.request(t.proxyUrl('/quota'))).status);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
  });
});
