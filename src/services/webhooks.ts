import { sql } from 'kysely';
import type { Ctx } from '../context.js';
import type { WebhookEventRow } from '../db/types.js';
import { scoped } from '../lib/logger.js';
import { markUninstalled } from './shops.js';
import { applySubscriptionWebhook, type AppSubscriptionWebhook } from './subscriptions.js';
import { executeGdprRequest, GDPR_TOPICS, recordGdprRequest } from './gdpr.js';
import { enforceQuota } from './quota.js';
import { blockedKey } from './usage.js';

export const HANDLED_TOPICS = new Set(['app/uninstalled', 'app_subscriptions/update', ...GDPR_TOPICS]);
export const MAX_ATTEMPTS = 10;

/** Insert a delivery; returns null when it is a duplicate (same app + event id + topic). */
export async function storeWebhookEvent(
  ctx: Ctx,
  e: {
    slug: string;
    eventId: string;
    webhookId: string | null;
    topic: string;
    shop: string;
    apiVersion: string | null;
    payload: unknown;
    triggeredAt?: Date | null;
  },
): Promise<WebhookEventRow | null> {
  const row = await ctx.db
    .insertInto('webhook_events')
    .values({
      app_slug: e.slug,
      event_id: e.eventId,
      webhook_id: e.webhookId,
      topic: e.topic,
      shop_domain: e.shop,
      api_version: e.apiVersion,
      triggered_at: e.triggeredAt ?? null,
      payload: JSON.stringify(e.payload),
    })
    .onConflict((oc) => oc.columns(['app_slug', 'event_id', 'topic']).doNothing())
    .returningAll()
    .executeTakeFirst();
  return row ?? null;
}

/** Atomically claim an event for processing (avoids double work between web and worker). */
async function claim(ctx: Ctx, id: string): Promise<WebhookEventRow | undefined> {
  return ctx.db
    .updateTable('webhook_events')
    .set({ status: 'processing', attempts: sql`attempts + 1`, claimed_at: sql<Date>`now()` })
    .where('id', '=', id)
    .where((eb) =>
      eb.or([
        eb('status', 'in', ['pending', 'failed']),
        eb.and([
          eb('status', '=', 'processing'),
          eb('claimed_at', '<', sql<Date>`now() - interval '10 minutes'`),
        ]),
      ]),
    )
    .returningAll()
    .executeTakeFirst();
}

async function handle(ctx: Ctx, ev: WebhookEventRow): Promise<void> {
  const app = ctx.registry.get(ev.app_slug);
  if (!app) throw new Error(`app ${ev.app_slug} is not loaded`);
  const payload = (typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload) as Record<
    string,
    unknown
  >;
  switch (ev.topic) {
    case 'app/uninstalled':
      if (!(await markUninstalled(ctx, ev.app_slug, ev.shop_domain, ev.triggered_at ?? ev.received_at))) {
        scoped(ev.app_slug, ev.shop_domain).info('app/uninstalled older than the current install; ignored');
        return;
      }
      await ctx.redis.del(blockedKey(ev.app_slug, ev.shop_domain));
      return;
    case 'app_subscriptions/update': {
      await applySubscriptionWebhook(ctx, app, ev.shop_domain, payload as AppSubscriptionWebhook);
      const row = await ctx.db
        .selectFrom('shops')
        .selectAll()
        .where('app_slug', '=', ev.app_slug)
        .where('shop_domain', '=', ev.shop_domain)
        .executeTakeFirst();
      if (row?.installed) await enforceQuota(ctx, app, row);
      return;
    }
    case 'customers/data_request':
    case 'customers/redact':
    case 'shop/redact': {
      const req = await recordGdprRequest(ctx, {
        slug: ev.app_slug,
        shop: ev.shop_domain,
        topic: ev.topic,
        payload,
        webhookEventId: ev.id,
      });
      if (req.status !== 'done') await executeGdprRequest(ctx, req);
      return;
    }
    default:
      scoped(ev.app_slug, ev.shop_domain).info(
        { topic: ev.topic },
        'webhook topic not handled; acknowledged',
      );
  }
}

export async function processWebhookEvent(ctx: Ctx, id: string): Promise<'done' | 'failed' | 'skipped'> {
  const ev = await claim(ctx, id);
  if (!ev) return 'skipped';
  const log = scoped(ev.app_slug, ev.shop_domain, { topic: ev.topic, event_id: ev.event_id });
  try {
    await handle(ctx, ev);
    await ctx.db
      .updateTable('webhook_events')
      .set({ status: 'done', processed_at: ctx.now(), last_error: null })
      .where('id', '=', ev.id)
      .execute();
    log.info('webhook processed');
    return 'done';
  } catch (e) {
    await ctx.db
      .updateTable('webhook_events')
      .set({ status: 'failed', last_error: (e as Error).message.slice(0, 1000) })
      .where('id', '=', ev.id)
      .execute();
    log.error({ err: (e as Error).message, attempts: ev.attempts }, 'webhook processing failed');
    return 'failed';
  }
}

/** Worker: retry failed / never-processed / stuck events. */
export async function retryWebhookEvents(ctx: Ctx): Promise<number> {
  const rows = await ctx.db
    .selectFrom('webhook_events')
    .select('id')
    .where('attempts', '<', MAX_ATTEMPTS)
    .where((eb) =>
      eb.or([
        eb.and([
          eb('status', '=', 'pending'),
          eb('received_at', '<', sql<Date>`now() - interval '1 minute'`),
        ]),
        eb('status', '=', 'failed'),
        eb.and([
          eb('status', '=', 'processing'),
          eb('claimed_at', '<', sql<Date>`now() - interval '10 minutes'`),
        ]),
      ]),
    )
    .orderBy('received_at')
    .limit(200)
    .execute();
  let n = 0;
  for (const r of rows) if ((await processWebhookEvent(ctx, r.id)) === 'done') n++;
  return n;
}
