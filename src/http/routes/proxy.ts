import { Hono } from 'hono';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import type { HonoEnv } from '../types.js';
import { verifyProxySignature } from '../../lib/hmac.js';
import { isValidShopDomain } from '../../lib/shop.js';
import { hitRateLimit } from '../../lib/rate-limit.js';
import { blockedKey, recordUsage } from '../../services/usage.js';

/** Signed requests older than this are refused (replay protection). */
const MAX_SKEW_S = 15 * 60;
const INSTALLED_CACHE_MS = 60_000;

/**
 * App proxy: storefront -> https://{shop}/apps/{subpath}/* -> Shopify -> /{slug}/proxy/*.
 * The query `signature` is verified with the app secret; only then is `shop` trusted.
 */
export function proxyRoutes(ctx: Ctx) {
  const r = new Hono<HonoEnv>();
  const installedCache = new Map<string, { installed: boolean; at: number }>();

  async function isInstalled(slug: string, shop: string): Promise<boolean> {
    const k = `${slug}|${shop}`;
    const hit = installedCache.get(k);
    if (hit && Date.now() - hit.at < INSTALLED_CACHE_MS) return hit.installed;
    const row = await ctx.db
      .selectFrom('shops')
      .select('installed')
      .where('app_slug', '=', slug)
      .where('shop_domain', '=', shop)
      .executeTakeFirst();
    const installed = !!row?.installed;
    if (installedCache.size > 10_000) installedCache.clear();
    installedCache.set(k, { installed, at: Date.now() });
    return installed;
  }

  r.use('*', async (c, next) => {
    const app = c.get('app');
    const params = new URL(c.req.url).searchParams;
    if (!verifyProxySignature(params, app.secret)) {
      c.get('log').warn('app proxy signature verification failed');
      return c.json({ error: 'invalid_signature' }, 401);
    }
    const shop = params.get('shop');
    if (!isValidShopDomain(shop)) return c.json({ error: 'invalid_shop' }, 400);
    const ts = Number(params.get('timestamp'));
    if (!Number.isFinite(ts) || Math.abs(ctx.now().getTime() / 1000 - ts) > MAX_SKEW_S) {
      return c.json({ error: 'stale_request' }, 401);
    }
    c.set('shop', shop);
    c.set('log', c.get('log').child({ shop }));
    const rl = await hitRateLimit(
      ctx.redis,
      'proxy',
      `${app.config.slug}:${shop}`,
      app.config.proxy.rate_limit_per_minute,
    );
    if (!rl.allowed) {
      c.header('Retry-After', String(rl.retryAfter));
      return c.json({ error: 'rate_limited' }, 429);
    }
    return next();
  });

  /** Batched usage events from the storefront (e.g. timer views grouped in the browser). */
  r.post('/usage', async (c) => {
    const app = c.get('app');
    const shop = c.get('shop');
    if (!(await isInstalled(app.config.slug, shop))) return c.json({ error: 'not_installed' }, 404);

    const metricNames = Object.keys(app.config.metrics);
    const Batch = z.strictObject({
      events: z
        .array(
          z.strictObject({
            metric: z.string().refine((m) => metricNames.includes(m), 'unknown metric'),
            count: z.number().int().positive().default(1),
          }),
        )
        .min(1)
        .max(app.config.proxy.max_events_per_batch),
    });
    let body: unknown;
    try {
      // sendBeacon posts text/plain: parse the text regardless of content-type.
      body = JSON.parse(await c.req.text());
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    const parsed = Batch.safeParse(body);
    if (!parsed.success)
      return c.json({ error: 'invalid_batch', issues: parsed.error.issues.map((i) => i.message) }, 400);
    for (const e of parsed.data.events) {
      const max = app.config.metrics[e.metric]!.max_increment;
      if (e.count > max) return c.json({ error: 'count_too_large', metric: e.metric, max }, 400);
    }
    const totals = await recordUsage(ctx, app, shop, parsed.data.events);
    const blocked = (await ctx.redis.exists(blockedKey(app.config.slug, shop))) === 1;
    return c.json({ ok: true, totals, blocked });
  });

  /** Lightweight blocking state for storefront scripts. */
  r.get('/quota', async (c) => {
    const app = c.get('app');
    const reason = await ctx.redis.get(blockedKey(app.config.slug, c.get('shop')));
    c.header('Cache-Control', 'private, max-age=60');
    return c.json({ blocked: reason !== null, reason });
  });

  r.all('*', (c) => c.json({ error: 'not_found' }, 404));
  return r;
}
