import type { MiddlewareHandler } from 'hono';
import { randomUUID } from 'node:crypto';
import { clientIp } from '../http/middleware/common.js';
import { logger } from '../lib/logger.js';
import { hitRateLimit } from '../lib/rate-limit.js';
import type { ConsoleCtx } from './context.js';
import type { ConsoleHonoEnv } from './types.js';
import { ACCESS_HEADER } from './lib/access-jwt.js';
import { checkCsrf } from './lib/csrf.js';
import {
  SESSION_COOKIE,
  clearSessionCookie,
  evaluateSession,
  hashToken,
  isStepUpFresh,
  isWellFormedToken,
  needsTouch,
  readCookie,
} from './lib/session.js';
import { stepUpAt } from './lib/store.js';
import { guardRedis, RedisUnavailableError } from './lib/redis-guard.js';

type MW = MiddlewareHandler<ConsoleHonoEnv>;

const json = (status: number, error: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export function requestContext(): MW {
  return async (c, next) => {
    const requestId = c.req.header('cf-ray') ?? randomUUID();
    // Behind Cloudflare: CF-Connecting-IP is set by Cloudflare (the proxy forwards it).
    // Same rule as the app-host: CF-Connecting-IP, else the rightmost public X-Forwarded-For hop
    // (the leftmost entry is client-controlled and would let a caller dodge the rate limit).
    const ip = clientIp(c).slice(0, 64);
    c.set('requestId', requestId);
    c.set('ip', ip);
    c.set('log', logger.child({ service: 'console', req_id: requestId }));
    const start = performance.now();
    await next();
    const line = {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - start),
      ip,
      email: c.get('accessEmail'),
    };
    if (c.req.path === '/healthz') c.get('log').debug(line, 'request');
    else if (c.res.status >= 500) c.get('log').error(line, 'request');
    else c.get('log').info(line, 'request');
  };
}

/** Strict headers on every response (CSP without 'unsafe-inline', HSTS, isolation). */
export function securityHeaders(): MW {
  return async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set('Content-Security-Policy', CSP);
    h.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('X-Frame-Options', 'DENY');
    h.set('Referrer-Policy', 'no-referrer');
    h.set(
      'Permissions-Policy',
      'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()',
    );
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Cross-Origin-Resource-Policy', 'same-origin');
    h.set('Cross-Origin-Embedder-Policy', 'require-corp');
    h.set('X-DNS-Prefetch-Control', 'off');
    h.set('X-Permitted-Cross-Domain-Policies', 'none');
    if (!h.has('Cache-Control')) h.set('Cache-Control', 'no-store');
    h.delete('X-Powered-By');
    h.delete('Server');
  };
}

/** Per-IP limit on the whole console. Fails OPEN when Redis is unavailable (see below). */
export function ipRateLimit(ctx: ConsoleCtx): MW {
  let lastWarn = 0;
  return async (c, next) => {
    let r: Awaited<ReturnType<typeof hitRateLimit>> | null = null;
    // Defence in depth only (Cloudflare Access already filters who reaches the console): a Redis
    // outage must not hang or break every page. The login endpoints keep their own, fail-closed
    // limit, and everything that needs Redis (challenges, step-up) answers 503 on its own.
    if (ctx.redis.status === 'ready') {
      try {
        r = await guardRedis(
          ctx.redis,
          () => hitRateLimit(ctx.redis, 'console-ip', c.get('ip'), ctx.env.CONSOLE_RATE_LIMIT_PER_MINUTE),
          500,
        );
      } catch (e) {
        if (!(e instanceof RedisUnavailableError)) throw e;
      }
    }
    if (!r && Date.now() - lastWarn > 60_000) {
      lastWarn = Date.now();
      c.get('log').warn({ redis: ctx.redis.status }, 'redis unavailable: per-IP rate limit skipped');
    }
    if (r && !r.allowed) return json(429, 'rate_limited', { 'retry-after': String(r.retryAfter) });
    return next();
  };
}

/** First factor: Cloudflare Access. No detail is returned on failure. */
export function requireAccess(ctx: ConsoleCtx): MW {
  return async (c, next) => {
    const identity = await ctx.access.verify(c.req.header(ACCESS_HEADER));
    if (!identity) {
      c.get('log').warn({ path: c.req.path, ip: c.get('ip') }, 'cloudflare access verification failed');
      return json(401, 'unauthorized');
    }
    c.set('accessEmail', identity.email);
    c.set('log', c.get('log').child({ email: identity.email }));
    return next();
  };
}

export function csrf(ctx: ConsoleCtx): MW {
  return async (c, next) => {
    const verdict = checkCsrf({
      method: c.req.method,
      path: c.req.path,
      expectedOrigin: ctx.env.origin,
      origin: c.req.header('origin'),
      secFetchSite: c.req.header('sec-fetch-site'),
      requestedWith: c.req.header('x-requested-with'),
      contentType: c.req.header('content-type'),
      hasBody:
        (c.req.header('content-length') ?? '0') !== '0' || c.req.header('transfer-encoding') !== undefined,
    });
    if (verdict !== 'ok') {
      c.get('log').warn({ verdict, path: c.req.path, origin: c.req.header('origin') }, 'csrf check failed');
      return json(403, 'forbidden');
    }
    return next();
  };
}

/** Second factor: a passkey session bound to the Access identity. */
export function requireSession(ctx: ConsoleCtx): MW {
  return async (c, next) => {
    const token = readCookie(c.req.header('cookie'), SESSION_COOKIE);
    if (!isWellFormedToken(token)) return json(401, 'login_required');
    const tokenHash = hashToken(token);
    const row = await ctx.db
      .selectFrom('admin_sessions as s')
      .innerJoin('admin_users as u', 'u.id', 's.user_id')
      .select([
        's.token_hash',
        's.created_at',
        's.expires_at',
        's.last_seen_at',
        'u.id as user_id',
        'u.email',
        'u.display_name',
        'u.disabled_at',
      ])
      .where('s.token_hash', '=', tokenHash)
      .executeTakeFirst();
    if (!row) return json(401, 'login_required', { 'set-cookie': clearSessionCookie() });
    const now = ctx.now();
    const verdict = evaluateSession(row, row, c.get('accessEmail'), now);
    if (verdict !== 'ok') {
      await ctx.db.deleteFrom('admin_sessions').where('token_hash', '=', tokenHash).execute();
      c.get('log').info({ verdict, user: row.user_id }, 'session rejected');
      return json(401, 'login_required', { 'set-cookie': clearSessionCookie() });
    }
    if (needsTouch(row.last_seen_at, now))
      await ctx.db
        .updateTable('admin_sessions')
        .set({ last_seen_at: now })
        .where('token_hash', '=', tokenHash)
        .execute();
    c.set('user', { id: row.user_id, email: row.email, display_name: row.display_name });
    c.set('tokenHash', tokenHash);
    return next();
  };
}

/** Sensitive actions: a passkey assertion within the last 5 minutes (see /api/auth/stepup). */
export function requireStepUp(ctx: ConsoleCtx): MW {
  return async (c, next) => {
    const at = await stepUpAt(ctx.redis, c.get('tokenHash'));
    if (!isStepUpFresh(at, ctx.now().getTime())) return json(403, 'step_up_required');
    return next();
  };
}
