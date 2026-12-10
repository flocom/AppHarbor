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
/** Deliveries claiming to be triggered further in the future than this are refused. */
const MAX_CLOCK_SKEW_MS = 15 * 60_000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Minimal shape of the signed body for every topic this host acts on (shopify.dev payloads).
 * Unhandled topics are only stored and acknowledged, so they are not checked.
 */
export function payloadMatchesTopic(topic: string, shop: string, p: Record<string, unknown>): boolean {
  switch (topic) {
    case 'app/uninstalled': // the Shop resource
      return p.myshopify_domain === shop && !('shop_domain' in p);
    case 'shop/redact':
      return p.shop_domain === shop && 'shop_id' in p && !('customer' in p) && !('data_request' in p);
    case 'customers/redact':
      return p.shop_domain === shop && isObject(p.customer) && !('data_request' in p);
    case 'customers/data_request':
      return p.shop_domain === shop && isObject(p.customer) && isObject(p.data_request);
    case 'app_subscriptions/update':
      return isObject(p.app_subscription) && typeof p.app_subscription.admin_graphql_api_id === 'string';
    default:
      return true;
  }
}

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
    // re-sent with new headers. Shopify sends X-Shopify-Triggered-At on every delivery; without
    // it the age check and the uninstall/redact ordering checks would be bypassed.
    const triggeredHeader = c.req.header('x-shopify-triggered-at');
    const triggeredAt = triggeredHeader ? new Date(triggeredHeader) : null;
    if (!triggeredAt || Number.isNaN(triggeredAt.getTime())) {
      c.get('log').warn('webhook without a valid X-Shopify-Triggered-At refused');
      return c.json({ error: 'missing_headers' }, 400);
    }
    const age = ctx.now().getTime() - triggeredAt.getTime();
    if (age > MAX_DELIVERY_AGE_MS || age < -MAX_CLOCK_SKEW_MS) {
      c.get('log').warn({ triggered_at: triggeredHeader }, 'stale or future webhook delivery refused');
      return c.json({ error: 'stale_delivery' }, 400);
    }

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      payload = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }
    // The shop header is not covered by the HMAC; the body is. Cross-check when present.
    const bodyShop = (payload.shop_domain ?? payload.myshopify_domain) as string | undefined;
    if (bodyShop && bodyShop !== shop) return c.json({ error: 'shop_mismatch' }, 400);
    // Neither is the topic: a signed body of one topic replayed under another (e.g. an
    // app/uninstalled body sent as shop/redact) must not reach a destructive handler.
    if (!payloadMatchesTopic(topic, shop, payload)) {
      c.get('log').warn({ topic }, 'webhook body does not match its topic; refused');
      return c.json({ error: 'payload_topic_mismatch' }, 400);
    }

    const log = c.get('log').child({ shop, topic, event_id: eventId });
    const row = await storeWebhookEvent(ctx, {
      slug: app.config.slug,
      eventId,
      webhookId: c.req.header('x-shopify-webhook-id') ?? null,
      topic,
      shop,
      apiVersion: c.req.header('x-shopify-api-version') ?? null,
      triggeredAt,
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
