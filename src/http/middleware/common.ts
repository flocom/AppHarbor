import type { Context, MiddlewareHandler } from 'hono';
import { randomUUID } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import type { Ctx } from '../../context.js';
import type { HonoEnv } from '../types.js';
import { logger } from '../../lib/logger.js';
import { hitRateLimitFailOpen as hitRateLimit } from '../../lib/rate-limit.js';

/** Docker / loopback / link-local ranges: hops of our own proxy chain, never a client. */
const INTERNAL = new BlockList();
INTERNAL.addSubnet('10.0.0.0', 8, 'ipv4');
INTERNAL.addSubnet('172.16.0.0', 12, 'ipv4');
INTERNAL.addSubnet('192.168.0.0', 16, 'ipv4');
INTERNAL.addSubnet('127.0.0.0', 8, 'ipv4');
INTERNAL.addSubnet('169.254.0.0', 16, 'ipv4');
INTERNAL.addSubnet('100.64.0.0', 10, 'ipv4');
INTERNAL.addSubnet('::1', 128, 'ipv6');
INTERNAL.addSubnet('fc00::', 7, 'ipv6');
INTERNAL.addSubnet('fe80::', 10, 'ipv6');

const isInternal = (ip: string) => INTERNAL.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/**
 * Client IP used as the rate-limit key. Behind Cloudflare Tunnel, CF-Connecting-IP is set (and
 * overwritten) by Cloudflare's edge. Fallback: the RIGHTMOST public X-Forwarded-For entry (the
 * one appended by the edge); the leftmost entries are whatever the client sent and are never
 * trusted. Values that are not IP addresses are ignored.
 */
export function clientIp(c: Context): string {
  const cf = c.req.header('cf-connecting-ip')?.trim();
  if (cf && isIP(cf)) return cf;
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map((h) => h.trim());
    for (let i = hops.length - 1; i >= 0; i--) {
      const h = hops[i]!;
      if (!isIP(h)) break;
      if (!isInternal(h)) return h;
    }
  }
  return 'unknown';
}

export const requestContext: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const requestId = c.req.header('cf-ray') ?? randomUUID();
  c.set('requestId', requestId);
  c.set('log', logger.child({ req_id: requestId }));
  const start = performance.now();
  await next();
  const log = c.get('log');
  const ms = Math.round(performance.now() - start);
  const line = { method: c.req.method, path: c.req.path, status: c.res.status, ms };
  if (c.res.status >= 500) log.error(line, 'request');
  else if (c.req.path === '/healthz' || c.req.path === '/readyz') log.debug(line, 'request');
  else log.info(line, 'request');
};

/** Baseline security headers on every response. HTML routes add their own CSP. */
export const securityHeaders: MiddlewareHandler<HonoEnv> = async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  h.set('Cross-Origin-Resource-Policy', 'same-site');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (!h.has('Content-Security-Policy'))
    h.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  if (!h.has('Cache-Control')) h.set('Cache-Control', 'no-store');
  h.delete('X-Powered-By');
};

const SHOPIFY_SIGNED_PATH = /^\/[^/]+\/(webhooks|proxy)(\/|$)/;

export function globalRateLimit(ctx: Ctx): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    if (c.req.path === '/healthz' || c.req.path === '/readyz') return next();
    // Webhooks and app-proxy calls come from a small pool of Shopify IPs shared by every
    // shop: they are authenticated by signature and rate limited per shop instead.
    if (SHOPIFY_SIGNED_PATH.test(c.req.path)) return next();
    const r = await hitRateLimit(ctx.redis, 'ip', clientIp(c), ctx.env.GLOBAL_RATE_LIMIT_PER_MINUTE);
    if (!r.allowed) {
      c.header('Retry-After', String(r.retryAfter));
      return c.json({ error: 'rate_limited' }, 429);
    }
    return next();
  };
}

/** Resolve :slug to a loaded app (404 for unknown/invalid apps). */
export function resolveApp(ctx: Ctx): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    const slug = c.req.param('slug');
    const app = slug ? ctx.registry.get(slug) : undefined;
    if (!app) return c.json({ error: 'not_found' }, 404);
    c.set('app', app);
    c.set('log', c.get('log').child({ slug: app.config.slug }));
    return next();
  };
}
