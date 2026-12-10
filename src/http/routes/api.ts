import { Hono } from 'hono';
import type { Ctx } from '../../context.js';
import type { HonoEnv } from '../types.js';
import { requireSessionToken } from '../middleware/session.js';
import { hitRateLimitFailOpen as hitRateLimit } from '../../lib/rate-limit.js';
import { getShop } from '../../services/shops.js';
import { currentUsage } from '../../services/usage.js';
import { effectivePlanKey, evaluateQuota } from '../../lib/quota.js';
import { pricingPlansUrl } from '../../lib/shop.js';
import { monthKey } from '../../lib/period.js';
import { REQUEST_REDIS_TIMEOUT_MS } from '../../lib/redis.js';

/** Private API for the embedded admin front (session token required). */
export function apiRoutes(ctx: Ctx) {
  const r = new Hono<HonoEnv>();
  r.use('*', requireSessionToken);
  r.use('*', async (c, next) => {
    const app = c.get('app');
    const rl = await hitRateLimit(
      ctx.redis,
      'api',
      `${app.config.slug}:${c.get('shop')}`,
      app.config.api.rate_limit_per_minute,
    );
    if (!rl.allowed) {
      c.header('Retry-After', String(rl.retryAfter));
      return c.json({ error: 'rate_limited' }, 429);
    }
    return next();
  });

  r.get('/status', async (c) => {
    const app = c.get('app');
    const shop = c.get('shop');
    const row = await getShop(ctx, app.config.slug, shop);
    if (!row?.installed) return c.json({ error: 'not_installed', hint: 'POST /auth/session first' }, 409);

    const planKey = effectivePlanKey(app.config, row.plan_key);
    const plan = app.config.plans[planKey]!;
    const usage = await currentUsage(ctx, app, shop, { redisTimeoutMs: REQUEST_REDIS_TIMEOUT_MS });
    const ev = evaluateQuota(app.config, planKey, usage, ctx.now());
    const sub = await ctx.db
      .selectFrom('subscriptions')
      .selectAll()
      .where('app_slug', '=', app.config.slug)
      .where('shop_domain', '=', shop)
      .where('status', '=', 'ACTIVE')
      .orderBy('updated_at', 'desc')
      .executeTakeFirst();

    const usageOut: Record<string, unknown> = {};
    for (const m of ev.metrics) {
      usageOut[m.metric] = {
        label: m.label,
        used: m.used,
        limit: m.limit,
        remaining: m.remaining,
        percent: m.percent,
        period: m.period,
        reset: m.reset,
        exceeded: m.exceeded,
        resetsAt: m.resetsAt,
      };
    }
    const showBanner = ev.blocked && app.config.on_exceed.actions.includes('banner');
    return c.json({
      shop,
      app: { slug: app.config.slug, name: app.config.name },
      plan: {
        key: planKey,
        label: plan.label ?? planKey,
        subscription: sub
          ? {
              name: sub.name,
              status: sub.status,
              test: sub.test,
              currentPeriodEnd: sub.current_period_end?.toISOString() ?? null,
            }
          : null,
      },
      limits: plan.limits,
      usage: usageOut,
      quota: { blocked: ev.blocked, reason: ev.reason, until: ev.until },
      banner: showBanner ? { message: app.config.on_exceed.banner_message } : null,
      pricingUrl: pricingPlansUrl(shop, app.config.app_handle),
    });
  });

  /** Daily usage of the current month (from consolidated data). */
  r.get('/usage/history', async (c) => {
    const app = c.get('app');
    const shop = c.get('shop');
    const month = monthKey(ctx.now());
    const rows = await ctx.db
      .selectFrom('usage_daily')
      .select(['metric', 'day', 'value'])
      .where('app_slug', '=', app.config.slug)
      .where('shop_domain', '=', shop)
      .where('day', '>=', `${month}-01`)
      .orderBy('day')
      .execute();
    return c.json({
      month,
      days: rows.map((r) => ({ metric: r.metric, day: r.day, value: Number(r.value) })),
    });
  });

  return r;
}
