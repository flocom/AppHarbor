import { Hono } from 'hono';
import { sql } from 'kysely';
import { monthKey } from '../../lib/period.js';
import { SLUG_RE } from '../../config/app-schema.js';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { fail } from '../lib/http.js';

/**
 * Built-in config apps (apps/*.json served by app-host), read only. The console has no access
 * to the files or the client secrets: it reads the `apps` mirror table written by app-host,
 * plus shops / usage_monthly.
 */
interface PlanLike {
  label?: string;
  limits?: Record<string, number | null>;
}
interface ConfigLike {
  default_plan?: string;
  plans?: Record<string, PlanLike>;
  metrics?: Record<string, { label?: string; reset?: string }>;
  app_handle?: string;
}

function parseConfig(raw: unknown): ConfigLike {
  const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return v && typeof v === 'object' ? (v as ConfigLike) : {};
}

function summarize(config: ConfigLike) {
  return {
    default_plan: config.default_plan ?? null,
    plans: Object.entries(config.plans ?? {}).map(([key, p]) => ({
      key,
      label: p.label ?? key,
      limits: p.limits ?? {},
    })),
    metrics: Object.entries(config.metrics ?? {}).map(([key, m]) => ({
      key,
      label: m.label ?? key,
      reset: m.reset ?? 'monthly',
    })),
  };
}

export function builtinRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();

  r.get('/', async (c) => {
    const apps = await ctx.db
      .selectFrom('apps as a')
      .select((eb) => [
        'a.slug',
        'a.name',
        'a.api_version',
        'a.active',
        'a.config',
        'a.updated_at',
        eb
          .selectFrom('shops as s')
          .select(sql<number>`count(*)::int`.as('n'))
          .whereRef('s.app_slug', '=', 'a.slug')
          .where('s.installed', '=', true)
          .as('installed_shops'),
        eb
          .selectFrom('shops as s')
          .select(sql<number>`count(*)::int`.as('n'))
          .whereRef('s.app_slug', '=', 'a.slug')
          .where('s.installed', '=', true)
          .where(sql<boolean>`(s.quota_state->>'blocked')::boolean`, '=', true)
          .as('blocked_shops'),
      ])
      .orderBy('a.active', 'desc')
      .orderBy('a.name')
      .execute();
    return c.json(apps.map(({ config, ...a }) => ({ ...a, ...summarize(parseConfig(config)) })));
  });

  r.get('/:slug/shops', async (c) => {
    const slug = c.req.param('slug');
    if (!SLUG_RE.test(slug)) fail(404, 'not_found');
    const app = await ctx.db
      .selectFrom('apps')
      .select(['slug', 'name', 'config'])
      .where('slug', '=', slug)
      .executeTakeFirst();
    if (!app) fail(404, 'not_found');
    const config = parseConfig(app.config);
    const period = monthKey(ctx.now());
    const shops = await ctx.db
      .selectFrom('shops')
      .select(['shop_domain', 'plan_key', 'installed', 'installed_at', 'uninstalled_at', 'quota_state'])
      .where('app_slug', '=', slug)
      .orderBy('installed', 'desc')
      .orderBy('shop_domain')
      .limit(500)
      .execute();
    const usage = await ctx.db
      .selectFrom('usage_monthly')
      .select(['shop_domain', 'metric', 'value'])
      .where('app_slug', '=', slug)
      .where('period', '=', period)
      .execute();
    const byShop = new Map<string, Record<string, number>>();
    for (const u of usage) {
      const m = byShop.get(u.shop_domain) ?? {};
      m[u.metric] = Number(u.value);
      byShop.set(u.shop_domain, m);
    }
    const metrics = Object.keys(config.metrics ?? {});
    return c.json({
      app: { slug: app.slug, name: app.name, ...summarize(config) },
      period,
      shops: shops.map((s) => {
        const planKey = s.plan_key ?? config.default_plan ?? null;
        const limits = (planKey && config.plans?.[planKey]?.limits) || {};
        const used = byShop.get(s.shop_domain) ?? {};
        const qs = (typeof s.quota_state === 'string' ? JSON.parse(s.quota_state) : s.quota_state) as {
          blocked?: boolean;
          reason?: string | null;
        } | null;
        return {
          shop_domain: s.shop_domain,
          plan: planKey,
          installed: s.installed,
          installed_at: s.installed_at,
          uninstalled_at: s.uninstalled_at,
          blocked: Boolean(qs?.blocked),
          blocked_reason: qs?.reason ?? null,
          usage: metrics.map((m) => {
            const limit = limits[m];
            const value = used[m] ?? 0;
            return {
              metric: m,
              value,
              limit: limit ?? null,
              percent:
                typeof limit === 'number' && limit > 0 ? Math.round((value / limit) * 1000) / 10 : null,
            };
          }),
        };
      }),
    });
  });

  return r;
}
