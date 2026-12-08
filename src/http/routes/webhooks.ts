import { Hono } from 'hono';
import type { Ctx } from '../../context.js';
import type { HonoEnv } from '../types.js';
import { verifyWebhookHmac } from '../../lib/hmac.js';
import { isValidShopDomain } from '../../lib/shop.js';
import { processWebhookEvent, storeWebhookEvent } from '../../services/webhooks.js';

/**
 * POST /:slug/webhooks — HMAC verified with the app's secret, deduplicated on
 * X-Shopify-Event-Id, persisted, acknowledged with 200 immediately, processed in background
 * (and retried by the worker if this process dies or the handler fails).
 */
/** Shopify retries failed deliveries for up to 48h; anything older is refused. */
const MAX_DELIVERY_AGE_MS = 72 * 3600_000;

export function webhookRoutes(ctx: Ctx) {
  const r = new Hono<HonoEnv>();
  r.post('/', async (c) => {
    const app = c.get('app');
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (!verifyWebhookHmac(raw, c.req.header('x-shopify-hmac-sha256'), app.secret)) {
      c.get('log').warn('webhook HMAC verification failed');
      return c.json({ error: 'invalid_hmac' }, 401);
    }
    const topic = c.req.header('x-shopify-topic') ?? '';
    const shop = c.req.header('x-shopify-shop-domain') ?? '';
    const eventId = c.req.header('x-shopify-event-id') ?? c.req.header('x-shopify-webhook-id') ?? '';
    if (!topic || !isValidShopDomain(shop) || !eventId) return c.json({ error: 'missing_headers' }, 400);

    // Replay protection: the HMAC covers only the body, so a captured delivery could be
    // re-sent with new headers. Refuse deliveries triggered too long ago.
    const triggeredHeader = c.req.header('x-shopify-triggered-at');
    const triggeredAt = triggeredHeader ? new Date(triggeredHeader) : null;
    if (
      triggeredAt &&
      !Number.isNaN(triggeredAt.getTime()) &&
      ctx.now().getTime() - triggeredAt.getTime() > MAX_DELIVERY_AGE_MS
    ) {
      c.get('log').warn({ triggered_at: triggeredHeader }, 'stale webhook delivery refused');
      return c.json({ error: 'stale_delivery' }, 400);
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    // The shop header is not covered by the HMAC; the body is. Cross-check when present.
    const bodyShop = (payload.shop_domain ?? payload.myshopify_domain) as string | undefined;
    if (bodyShop && bodyShop !== shop) return c.json({ error: 'shop_mismatch' }, 400);

    const log = c.get('log').child({ shop, topic, event_id: eventId });
    const row = await storeWebhookEvent(ctx, {
      slug: app.config.slug,
      eventId,
      webhookId: c.req.header('x-shopify-webhook-id') ?? null,
      topic,
      shop,
      apiVersion: c.req.header('x-shopify-api-version') ?? null,
      triggeredAt: triggeredAt && !Number.isNaN(triggeredAt.getTime()) ? triggeredAt : null,
      payload,
    });
    if (!row) {
      log.info('duplicate webhook delivery ignored');
      return c.json({ ok: true, duplicate: true });
    }
    setImmediate(() => {
      processWebhookEvent(ctx, row.id).catch((e) =>
        log.error({ err: (e as Error).message }, 'background webhook processing crashed'),
      );
    });
    return c.json({ ok: true });
  });
  return r;
}
