import type { Ctx } from '../context.js';
import type { GdprRequestRow } from '../db/types.js';
import { audit } from './audit.js';
import { blockedKey, deleteByPattern } from './usage.js';
import { scoped } from '../lib/logger.js';

export const GDPR_TOPICS = new Set(['customers/data_request', 'customers/redact', 'shop/redact']);

/**
 * What this host stores: per (app, shop) the offline token, plan/subscription cache and
 * AGGREGATED usage counters. It stores NO customer-level personal data. Therefore:
 *  - customers/data_request: nothing to export -> recorded, answered "no data held".
 *  - customers/redact: nothing to delete -> recorded, payload minimised.
 *  - shop/redact (sent ~48h after uninstall): purge everything about the shop for that app.
 * Every action is written to audit_log (kept as the legal record; it holds no customer PII).
 */

/** Keep only identifiers from a compliance payload (drop emails/phones). */
export function minimisePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const customer = payload.customer as { id?: unknown } | undefined;
  const orders = (payload.orders_requested ?? payload.orders_to_redact) as unknown[] | undefined;
  return {
    shop_id: payload.shop_id ?? null,
    shop_domain: payload.shop_domain ?? null,
    customer_id: customer?.id ?? null,
    orders_count: Array.isArray(orders) ? orders.length : 0,
    data_request_id: (payload.data_request as { id?: unknown } | undefined)?.id ?? null,
  };
}

export async function recordGdprRequest(
  ctx: Ctx,
  e: { slug: string; shop: string; topic: string; payload: Record<string, unknown>; webhookEventId: string },
): Promise<GdprRequestRow> {
  const now = ctx.now();
  const due = new Date(now.getTime() + ctx.env.GDPR_DEADLINE_DAYS * 86400_000);
  await ctx.db
    .insertInto('gdpr_requests')
    .values({
      app_slug: e.slug,
      shop_domain: e.shop,
      topic: e.topic,
      webhook_event_id: e.webhookEventId,
      payload: JSON.stringify(e.payload),
      received_at: now,
      due_at: due,
    })
    .onConflict((oc) => oc.column('webhook_event_id').doNothing())
    .execute();
  const row = await ctx.db
    .selectFrom('gdpr_requests')
    .selectAll()
    .where('webhook_event_id', '=', e.webhookEventId)
    .executeTakeFirstOrThrow();
  await audit(ctx, {
    app: e.slug,
    shop: e.shop,
    actor: 'webhook',
    action: `gdpr.received.${e.topic}`,
    details: { request_id: row.id, due_at: due.toISOString() },
  });
  return row;
}

/**
 * shop/redact: remove all data of one shop for one app (Redis + DB).
 * Redis goes FIRST (counters + usage index members) so a consolidation run in between can't
 * re-insert usage rows for the purged shop.
 */
export async function purgeShopData(ctx: Ctx, slug: string, shop: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const prefix = `${slug}|${shop}|`;
  let indexMembers = 0;
  let cursor = '0';
  do {
    const [next, keys] = await ctx.redis.scan(cursor, 'MATCH', 'uidx:*', 'COUNT', 200);
    cursor = next;
    for (const key of keys) {
      const members = (await ctx.redis.smembers(key)).filter((m) => m.startsWith(prefix));
      if (members.length) indexMembers += await ctx.redis.srem(key, ...members);
    }
  } while (cursor !== '0');
  counts.redis_keys =
    (await deleteByPattern(ctx, `uc:${slug}:${shop}:*`)) +
    (await deleteByPattern(ctx, `ud:${slug}:${shop}:*`)) +
    (await ctx.redis.del(blockedKey(slug, shop)));
  counts.redis_index_members = indexMembers;

  await ctx.db.transaction().execute(async (trx) => {
    for (const table of ['usage_daily', 'usage_monthly', 'subscriptions', 'shops'] as const) {
      const r = await trx
        .deleteFrom(table)
        .where('app_slug', '=', slug)
        .where('shop_domain', '=', shop)
        .executeTakeFirst();
      counts[table] = Number(r.numDeletedRows);
    }
    // Webhook payloads may contain shop data: drop non-compliance ones, minimise compliance ones.
    const del = await trx
      .deleteFrom('webhook_events')
      .where('app_slug', '=', slug)
      .where('shop_domain', '=', shop)
      .where('topic', 'not in', [...GDPR_TOPICS])
      .executeTakeFirst();
    counts.webhook_events = Number(del.numDeletedRows);
  });
  return counts;
}

/** True when the shop reinstalled the app after the redact request was triggered. */
async function reinstalledSince(ctx: Ctx, req: GdprRequestRow): Promise<boolean> {
  const shop = await ctx.db
    .selectFrom('shops')
    .select(['installed', 'installed_at'])
    .where('app_slug', '=', req.app_slug)
    .where('shop_domain', '=', req.shop_domain)
    .executeTakeFirst();
  if (!shop?.installed || !shop.installed_at) return false;
  let triggered = req.received_at;
  if (req.webhook_event_id) {
    const ev = await ctx.db
      .selectFrom('webhook_events')
      .select('triggered_at')
      .where('id', '=', req.webhook_event_id)
      .executeTakeFirst();
    if (ev?.triggered_at) triggered = ev.triggered_at;
  }
  return shop.installed_at > triggered;
}

export async function executeGdprRequest(ctx: Ctx, req: GdprRequestRow): Promise<void> {
  const log = scoped(req.app_slug, req.shop_domain, { gdpr_request: req.id, topic: req.topic });
  const payload = (typeof req.payload === 'string' ? JSON.parse(req.payload) : req.payload) as Record<
    string,
    unknown
  >;
  let result: Record<string, unknown>;
  try {
    switch (req.topic) {
      case 'customers/data_request':
        result = { customer_data_held: false, note: 'The app host stores no customer-level personal data.' };
        break;
      case 'customers/redact':
        result = { customer_data_held: false, deleted: 0 };
        break;
      case 'shop/redact':
        result = (await reinstalledSince(ctx, req))
          ? { skipped: 'shop reinstalled the app after this request was triggered' }
          : { purged: await purgeShopData(ctx, req.app_slug, req.shop_domain) };
        break;
      default:
        throw new Error(`unknown GDPR topic ${req.topic}`);
    }
    const minimised = JSON.stringify(minimisePayload(payload));
    await ctx.db
      .updateTable('gdpr_requests')
      .set({ status: 'done', completed_at: ctx.now(), result: JSON.stringify(result), payload: minimised })
      .where('id', '=', req.id)
      .execute();
    if (req.webhook_event_id) {
      await ctx.db
        .updateTable('webhook_events')
        .set({ payload: minimised })
        .where('id', '=', req.webhook_event_id)
        .execute();
    }
    await audit(ctx, {
      app: req.app_slug,
      shop: req.shop_domain,
      actor: 'worker',
      action: `gdpr.completed.${req.topic}`,
      details: { request_id: req.id, ...result },
    });
    log.info({ result }, 'GDPR request completed');
  } catch (e) {
    await ctx.db
      .updateTable('gdpr_requests')
      .set({ status: 'failed', result: JSON.stringify({ error: (e as Error).message }) })
      .where('id', '=', req.id)
      .execute();
    await audit(ctx, {
      app: req.app_slug,
      shop: req.shop_domain,
      actor: 'worker',
      action: `gdpr.failed.${req.topic}`,
      details: { request_id: req.id, error: (e as Error).message },
    });
    throw e;
  }
}

/** Worker safety net: run every not-yet-done request (failed ones are retried). */
export async function processPendingGdpr(
  ctx: Ctx,
): Promise<{ done: number; failed: number; overdue: number }> {
  const rows = await ctx.db
    .selectFrom('gdpr_requests')
    .selectAll()
    .where('status', '<>', 'done')
    .orderBy('due_at')
    .limit(500)
    .execute();
  let done = 0;
  let failed = 0;
  let overdue = 0;
  for (const r of rows) {
    if (r.due_at < ctx.now()) overdue++;
    try {
      await executeGdprRequest(ctx, r);
      done++;
    } catch {
      failed++;
    }
  }
  if (overdue) scoped(null, null).error({ overdue }, 'GDPR requests past their legal deadline');
  return { done, failed, overdue };
}
