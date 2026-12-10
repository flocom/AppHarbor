import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { resolve } from 'node:path';
import { loadEnv } from '../../src/config/env.js';
import { AppRegistry } from '../../src/config/registry.js';
import { createContext } from '../../src/bootstrap.js';
import { migrate } from '../../src/db/migrate.js';
import { buildHttpApp } from '../../src/http/app.js';
import type { Ctx } from '../../src/context.js';
import { signSessionToken } from '../../src/lib/session-token.js';
import { signProxy, signWebhook } from '../../src/lib/hmac.js';
import { CLIENT_ID, SECRET, demoConfig, tempAppsDir } from '../helpers/fixtures.js';
import { startMockShopify } from '../helpers/mock-shopify.js';

export const SHOP = 'merchant-one.myshopify.com';

export async function setupIntegration() {
  const mock = await startMockShopify();
  const appsDir = tempAppsDir({ 'demo-timer.json': demoConfig() });
  const envSource = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    PUBLIC_URL: 'https://apps.example.com',
    DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://apphost:apphost@127.0.0.1:55432/apphost_test',
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/0',
    APPS_DIR: appsDir,
    TOKEN_ENCRYPTION_KEYS: `k1:${randomBytes(32).toString('base64')}`,
    APPS_WATCH: 'false',
    SHOPIFY_API_BASE_OVERRIDE: mock.url,
    GLOBAL_RATE_LIMIT_PER_MINUTE: '10000',
    DEMO_TIMER_CLIENT_SECRET: SECRET,
  };
  const env = loadEnv(envSource);
  const registry = new AppRegistry(appsDir, envSource);
  registry.reload();
  let clock = new Date('2026-12-08T10:00:00Z');
  const ctx: Ctx = await createContext({ env, registry, now: () => clock });
  // Fresh schema per test file.
  await sql`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`.execute(ctx.db);
  await migrate(ctx.pool, resolve('migrations'));
  await ctx.redis.flushdb();
  const http = buildHttpApp(ctx);

  return {
    ctx,
    mock,
    http,
    setNow: (d: Date) => (clock = d),
    sessionToken(shop = SHOP) {
      const t = Math.floor(Date.now() / 1000);
      return signSessionToken(
        {
          iss: `https://${shop}/admin`,
          dest: `https://${shop}`,
          aud: CLIENT_ID,
          sub: '1',
          exp: t + 60,
          nbf: t - 5,
          iat: t,
          jti: randomBytes(8).toString('hex'),
          sid: 's',
        },
        SECRET,
      );
    },
    webhook(
      topic: string,
      payload: unknown,
      opts: { shop?: string; eventId?: string; secret?: string; triggeredAt?: string | null } = {},
    ) {
      const body = JSON.stringify(payload);
      return http.request('/demo-timer/webhooks', {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-shopify-topic': topic,
          'x-shopify-shop-domain': opts.shop ?? SHOP,
          'x-shopify-event-id': opts.eventId ?? randomBytes(8).toString('hex'),
          'x-shopify-webhook-id': randomBytes(8).toString('hex'),
          'x-shopify-api-version': '2026-10',
          // Shopify sends X-Shopify-Triggered-At on every delivery; null omits it (tests).
          ...(opts.triggeredAt === null
            ? {}
            : { 'x-shopify-triggered-at': opts.triggeredAt ?? clock.toISOString() }),
          'x-shopify-hmac-sha256': signWebhook(body, opts.secret ?? SECRET),
        },
      });
    },
    proxyUrl(path: string, shop = SHOP, secret = SECRET) {
      const p = new URLSearchParams({
        shop,
        logged_in_customer_id: '',
        path_prefix: '/apps/demo-timer',
        timestamp: String(Math.floor(clock.getTime() / 1000)),
      });
      p.set('signature', signProxy(p, secret));
      return `/demo-timer/proxy${path}?${p.toString()}`;
    },
    async close() {
      await mock.close();
      ctx.redis.disconnect();
      await ctx.db.destroy();
    },
  };
}

/** Wait for background webhook processing (setImmediate) to settle. */
export async function settle(ctx: Ctx, ms = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const pending = await ctx.db
      .selectFrom('webhook_events')
      .select('id')
      .where('status', 'in', ['pending', 'processing'])
      .execute();
    if (!pending.length) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('webhook processing did not settle');
}
