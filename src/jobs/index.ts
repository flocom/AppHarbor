import type { Ctx } from '../context.js';
import { scoped } from '../lib/logger.js';
import { dayKey, monthKey, previousMonthKey } from '../lib/period.js';
import { consolidateUsage, deleteByPattern } from '../services/usage.js';
import { enforceQuota } from '../services/quota.js';
import { listInstalledShops } from '../services/shops.js';
import { refreshSubscription } from '../services/subscriptions.js';
import { GDPR_TOPICS, processPendingGdpr } from '../services/gdpr.js';
import { MAX_ATTEMPTS, retryWebhookEvents } from '../services/webhooks.js';
import { audit } from '../services/audit.js';

/** Every 15 min: Redis counters -> usage_daily / usage_monthly (today + yesterday). */
export async function consolidateJob(ctx: Ctx) {
  const now = ctx.now();
  const yesterday = new Date(now.getTime() - 86400_000);
  return consolidateUsage(ctx, [dayKey(yesterday), dayKey(now)]);
}

/**
 * Hourly: for every app and installed shop, compare usage with plan limits and converge the
 * blocking metafield. Subscriptions older than `refreshAfterMs` are re-read from the Admin API.
 */
export async function quotaJob(ctx: Ctx, opts: { refreshAfterMs?: number } = {}) {
  const refreshAfter = opts.refreshAfterMs ?? 6 * 3600_000;
  let checked = 0;
  let changed = 0;
  let errors = 0;
  for (const app of ctx.registry.all()) {
    for (const row of await listInstalledShops(ctx, app.config.slug)) {
      const log = scoped(app.config.slug, row.shop_domain);
      try {
        let current = row;
        if (!row.plan_checked_at || ctx.now().getTime() - row.plan_checked_at.getTime() > refreshAfter) {
          try {
            await refreshSubscription(ctx, app, row.shop_domain);
            current =
              (await ctx.db.selectFrom('shops').selectAll().where('id', '=', row.id).executeTakeFirst()) ??
              row;
          } catch (e) {
            log.warn({ err: (e as Error).message }, 'subscription refresh failed; using cached plan');
          }
        }
        const r = await enforceQuota(ctx, app, current);
        checked++;
        if (r.changed) changed++;
      } catch (e) {
        errors++;
        log.error({ err: (e as Error).message }, 'quota enforcement failed');
      }
    }
  }
  return { checked, changed, errors };
}

/**
 * 1st of the month: final consolidation of the previous month, then drop its Redis monthly
 * counters (the new month's keys start at 0 by construction) and re-evaluate quotas so
 * shops blocked last month are unblocked immediately.
 */
export async function monthlyResetJob(ctx: Ctx) {
  const now = ctx.now();
  const prev = previousMonthKey(now);
  // Every day of the closed month (index sets live 7 days; older days were consolidated already).
  const days: string[] = [];
  const daysInPrev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate();
  for (let d = 1; d <= daysInPrev; d++) days.push(`${prev}-${String(d).padStart(2, '0')}`);
  await consolidateUsage(ctx, [...days, dayKey(now)]);
  const deleted = await deleteByPattern(ctx, `uc:*:${prev}`);
  await audit(ctx, {
    app: null,
    shop: null,
    actor: 'worker',
    action: 'usage.monthly_reset',
    details: { closed_period: prev, new_period: monthKey(now), redis_keys_deleted: deleted },
  });
  const quota = await quotaJob(ctx, { refreshAfterMs: 0 });
  return { closedPeriod: prev, deleted, quota };
}

/** Frequent: GDPR execution safety net + webhook retries. */
export async function maintenanceJob(ctx: Ctx) {
  const gdpr = await processPendingGdpr(ctx);
  const webhooks = await retryWebhookEvents(ctx);
  return { gdpr, webhooks };
}

/**
 * Daily: retention of webhook rows (non-GDPR) after 30 days: processed ones, and dead-lettered
 * ones (failed MAX_ATTEMPTS times, never retried again) which would otherwise pile up forever.
 * Deleted in small batches (oldest first, by primary key) so no statement holds thousands of row
 * locks or runs for long; compliance deliveries are kept (minimised) as the legal record.
 */
export async function retentionJob(ctx: Ctx, opts: { batchSize?: number; maxBatches?: number } = {}) {
  const batchSize = opts.batchSize ?? 1_000;
  const maxBatches = opts.maxBatches ?? 10_000;
  const cutoff = new Date(ctx.now().getTime() - 30 * 86400_000);
  let deleted = 0;
  let batches = 0;
  while (batches < maxBatches) {
    const r = await ctx.db
      .deleteFrom('webhook_events')
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('webhook_events')
          .select('id')
          .where('received_at', '<', cutoff)
          .where('topic', 'not in', [...GDPR_TOPICS])
          .where((w) =>
            w.or([
              w('status', '=', 'done'),
              w.and([w('status', '=', 'failed'), w('attempts', '>=', MAX_ATTEMPTS)]),
            ]),
          )
          .orderBy('id')
          .limit(batchSize),
      )
      .executeTakeFirst();
    const n = Number(r.numDeletedRows);
    batches++;
    deleted += n;
    if (n < batchSize) break;
  }
  return { webhookEventsDeleted: deleted, batches };
}
