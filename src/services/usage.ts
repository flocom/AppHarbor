import { sql } from 'kysely';
import type { Ctx } from '../context.js';
import type { LoadedApp } from '../config/app-schema.js';
import { dayKey, monthKey, periodKey } from '../lib/period.js';
import { withTimeout } from '../lib/redis.js';

/**
 * Redis layout (all counters are INCRBY, never evicted: Redis runs with noeviction + AOF):
 *   uc:{slug}:{shop}:{metric}:{period}   current counter for the metric's reset period
 *   ud:{slug}:{shop}:{metric}:{YYYY-MM-DD} daily counter, consolidated to usage_daily
 *   uidx:{YYYY-MM-DD}                    set of "slug|shop|metric" touched that day
 */
const TTL = { daily: 3 * 86400, monthly: 70 * 86400, day: 40 * 86400, idx: 7 * 86400 } as const;

export const currentKey = (slug: string, shop: string, metric: string, period: string) =>
  `uc:${slug}:${shop}:${metric}:${period}`;
export const dailyKey = (slug: string, shop: string, metric: string, day: string) =>
  `ud:${slug}:${shop}:${metric}:${day}`;
export const indexKey = (day: string) => `uidx:${day}`;
export const blockedKey = (slug: string, shop: string) => `qb:${slug}:${shop}`;

export interface UsageEvent {
  metric: string;
  count: number;
}

/** Aggregate a validated batch into one INCRBY per metric (atomic MULTI). */
export async function recordUsage(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  events: UsageEvent[],
): Promise<Record<string, number>> {
  const slug = app.config.slug;
  const now = ctx.now();
  const day = dayKey(now);
  const totals = new Map<string, number>();
  for (const e of events) totals.set(e.metric, (totals.get(e.metric) ?? 0) + e.count);
  const multi = ctx.redis.multi();
  const incrIndex = new Map<string, number>();
  let n = 0;
  for (const [metric, count] of totals) {
    const m = app.config.metrics[metric]!;
    const ck = currentKey(slug, shop, metric, periodKey(m.reset, now));
    incrIndex.set(metric, n);
    multi.incrby(ck, count);
    n++;
    if (m.reset !== 'never') {
      multi.expire(ck, m.reset === 'daily' ? TTL.daily : TTL.monthly);
      n++;
    }
    const dk = dailyKey(slug, shop, metric, day);
    multi
      .incrby(dk, count)
      .expire(dk, TTL.day)
      .sadd(indexKey(day), `${slug}|${shop}|${metric}`)
      .expire(indexKey(day), TTL.idx);
    n += 4;
  }
  const res = (await multi.exec()) ?? [];
  const out: Record<string, number> = {};
  for (const [metric, i] of incrIndex) out[metric] = Number(res[i]?.[1] ?? 0);
  return out;
}

/**
 * Current usage per metric. Redis is authoritative in real time; for monthly metrics we take
 * max(redis, consolidated Postgres) so a Redis loss can never reset a merchant's quota.
 *
 * `redisTimeoutMs` (display paths only): when Redis does not answer in time, fall back to the
 * consolidated Postgres values instead of failing. Never used for enforcement, where an
 * under-count could unblock a shop.
 */
export async function currentUsage(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  opts: { redisTimeoutMs?: number } = {},
): Promise<Record<string, number>> {
  const slug = app.config.slug;
  const now = ctx.now();
  const metrics = Object.entries(app.config.metrics);
  if (!metrics.length) return {};
  const keys = metrics.map(([metric, m]) => currentKey(slug, shop, metric, periodKey(m.reset, now)));
  let vals: (string | null)[];
  if (opts.redisTimeoutMs === undefined) vals = await ctx.redis.mget(...keys);
  else
    vals = await withTimeout(ctx.redis.mget(...keys), opts.redisTimeoutMs).catch(() => keys.map(() => null));
  const out: Record<string, number> = {};
  metrics.forEach(([metric], i) => (out[metric] = Number(vals[i] ?? 0)));

  const monthly = metrics.filter(([, m]) => m.reset === 'monthly').map(([metric]) => metric);
  if (monthly.length) {
    const rows = await ctx.db
      .selectFrom('usage_monthly')
      .select(['metric', 'value'])
      .where('app_slug', '=', slug)
      .where('shop_domain', '=', shop)
      .where('period', '=', monthKey(now))
      .where('metric', 'in', monthly)
      .execute();
    for (const r of rows) out[r.metric] = Math.max(out[r.metric] ?? 0, Number(r.value));
  }
  const daily = metrics.filter(([, m]) => m.reset === 'daily').map(([metric]) => metric);
  if (daily.length) {
    const rows = await ctx.db
      .selectFrom('usage_daily')
      .select(['metric', 'value'])
      .where('app_slug', '=', slug)
      .where('shop_domain', '=', shop)
      .where('day', '=', dayKey(now))
      .where('metric', 'in', daily)
      .execute();
    for (const r of rows) out[r.metric] = Math.max(out[r.metric] ?? 0, Number(r.value));
  }
  return out;
}

/**
 * Consolidate Redis daily counters -> usage_daily (absolute values, idempotent), then
 * recompute usage_monthly for the affected months as SUM(usage_daily).
 */
export async function consolidateUsage(ctx: Ctx, days: string[]): Promise<{ rows: number }> {
  let rows = 0;
  const months = new Map<string, Set<string>>(); // month -> "slug|shop|metric"
  for (const day of days) {
    const members = await ctx.redis.smembers(indexKey(day));
    for (let i = 0; i < members.length; i += 200) {
      const chunk = members.slice(i, i + 200);
      const vals = await ctx.redis.mget(
        ...chunk.map((m) => {
          const [slug, shop, metric] = m.split('|') as [string, string, string];
          return dailyKey(slug, shop, metric, day);
        }),
      );
      const values = chunk
        .map((m, j) => {
          const [slug, shop, metric] = m.split('|') as [string, string, string];
          return { app_slug: slug, shop_domain: shop, metric, day, value: Number(vals[j] ?? 0) };
        })
        .filter((v) => v.value > 0);
      if (!values.length) continue;
      await ctx.db
        .insertInto('usage_daily')
        .values(values)
        .onConflict((oc) =>
          oc.columns(['app_slug', 'shop_domain', 'metric', 'day']).doUpdateSet({
            // GREATEST: never go backwards if Redis lost a counter.
            value: sql`GREATEST(usage_daily.value, excluded.value)`,
            updated_at: sql`now()`,
          }),
        )
        .execute();
      rows += values.length;
      const month = day.slice(0, 7);
      const set = months.get(month) ?? new Set<string>();
      // Only members that actually had usage (never resurrect rows for purged shops).
      values.forEach((v) => set.add(`${v.app_slug}|${v.shop_domain}|${v.metric}`));
      months.set(month, set);
    }
  }
  for (const [month, members] of months) {
    for (const m of members) {
      const [slug, shop, metric] = m.split('|') as [string, string, string];
      await sql`
        INSERT INTO usage_monthly (app_slug, shop_domain, metric, period, value, updated_at)
        SELECT ${slug}, ${shop}, ${metric}, ${month}, COALESCE(SUM(value), 0), now()
        FROM usage_daily
        WHERE app_slug = ${slug} AND shop_domain = ${shop} AND metric = ${metric}
          AND day >= ${month + '-01'}::date AND day < (${month + '-01'}::date + interval '1 month')
        HAVING count(*) > 0
        ON CONFLICT (app_slug, shop_domain, metric, period)
        DO UPDATE SET value = GREATEST(usage_monthly.value, excluded.value), updated_at = now()
      `.execute(ctx.db);
    }
  }
  return { rows };
}

/** Delete every Redis key matching a pattern (SCAN, never KEYS). */
export async function deleteByPattern(ctx: Ctx, pattern: string): Promise<number> {
  let cursor = '0';
  let deleted = 0;
  do {
    const [next, keys] = await ctx.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length) deleted += await ctx.redis.unlink(...keys);
  } while (cursor !== '0');
  return deleted;
}
