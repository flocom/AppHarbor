import { Hono } from 'hono';
import type { Ctx } from '../../context.js';
import type { HonoEnv } from '../types.js';
import { requireSessionToken } from '../middleware/session.js';
import { exchangeToken, ShopifyHttpError } from '../../shopify/client.js';
import { getShop, hasUsableToken, saveInstall } from '../../services/shops.js';
import { refreshSubscription } from '../../services/subscriptions.js';
import { enforceQuota } from '../../services/quota.js';
import { acquireLock, REQUEST_REDIS_TIMEOUT_MS, withTimeout } from '../../lib/redis.js';
import { effectivePlanKey } from '../../lib/quota.js';

/** How often an admin page load may trigger a subscription refresh from the Admin API. */
const SUBSCRIPTION_REFRESH_TTL_S = 60;

export function authRoutes(ctx: Ctx) {
  const r = new Hono<HonoEnv>();

  /**
   * POST /:slug/auth/session — idempotent.
   * Verifies the session token, performs the token exchange only when we have no usable
   * offline token (or scopes changed), stores it encrypted, and refreshes the subscription.
   */
  r.post('/session', requireSessionToken, async (c) => {
    const app = c.get('app');
    const shop = c.get('shop');
    const log = c.get('log');
    const slug = app.config.slug;

    let row = await getShop(ctx, slug, shop);
    let exchanged = false;
    if (!hasUsableToken(row, app, ctx.now())) {
      const release = await waitForLock(ctx, `lock:exchange:${slug}:${shop}`);
      try {
        row = await getShop(ctx, slug, shop);
        if (!hasUsableToken(row, app, ctx.now())) {
          try {
            const t = await exchangeToken(ctx, app, shop, c.get('idToken'));
            await saveInstall(ctx, slug, shop, t, row?.shop_gid ?? null);
            exchanged = true;
            // The install is saved: an Admin API hiccup while reading the plan must not fail
            // the merchant's page load (the plan is refreshed on a later load / by the worker).
            try {
              const sub = await refreshSubscription(ctx, app, shop, t.access_token);
              await withTimeout(
                ctx.redis.set(`subchk:${slug}:${shop}`, '1', 'EX', SUBSCRIPTION_REFRESH_TTL_S),
                REQUEST_REDIS_TIMEOUT_MS,
              ).catch(() => undefined);
              if (sub.appHandle && sub.appHandle !== app.config.app_handle) {
                log.warn(
                  { configured: app.config.app_handle, actual: sub.appHandle },
                  'app_handle in config differs from Shopify app handle',
                );
              }
            } catch (e) {
              log.warn({ err: (e as Error).message }, 'subscription refresh after install failed');
            }
          } catch (e) {
            if (e instanceof ShopifyHttpError && e.status === 400) {
              // Expired/invalid ID token: App Bridge must fetch a fresh one and retry.
              c.header('X-Shopify-Retry-Invalid-Session-Request', '1');
              return c.json({ error: 'token_exchange_rejected' }, 401);
            }
            log.error({ err: (e as Error).message }, 'token exchange failed');
            return c.json({ error: 'token_exchange_failed' }, 502);
          }
        }
      } finally {
        await withTimeout(release?.() ?? Promise.resolve(), REQUEST_REDIS_TIMEOUT_MS).catch(() => undefined);
      }
    }

    // Refresh the plan on admin load (throttled).
    if (!exchanged) {
      // Redis unavailable: skip the refresh (serve the cached plan) rather than hammer the Admin API.
      const fresh = await withTimeout(
        ctx.redis.set(`subchk:${slug}:${shop}`, '1', 'EX', SUBSCRIPTION_REFRESH_TTL_S, 'NX'),
        REQUEST_REDIS_TIMEOUT_MS,
      ).catch(() => null);
      if (fresh === 'OK') {
        try {
          await refreshSubscription(ctx, app, shop);
        } catch (e) {
          log.warn({ err: (e as Error).message }, 'subscription refresh failed (serving cached plan)');
        }
      }
    }

    row = await getShop(ctx, slug, shop);
    if (row) {
      enforceQuota(ctx, app, row).catch((e) =>
        log.warn({ err: (e as Error).message }, 'quota enforcement after auth failed'),
      );
    }
    const planKey = effectivePlanKey(app.config, row?.plan_key);
    return c.json({
      ok: true,
      shop,
      plan: { key: planKey, label: app.config.plans[planKey]?.label ?? planKey },
    });
  });

  return r;
}

async function waitForLock(ctx: Ctx, key: string): Promise<(() => Promise<void>) | null> {
  for (let i = 0; i < 40; i++) {
    let release: (() => Promise<void>) | null;
    try {
      release = await withTimeout(acquireLock(ctx.redis, key, 20_000), REQUEST_REDIS_TIMEOUT_MS);
    } catch {
      return null; // Redis unavailable: proceed without the lock rather than failing the merchant
    }
    if (release) return release;
    await new Promise((res) => setTimeout(res, 250));
  }
  return null; // proceed without lock after ~10s rather than failing the merchant
}
