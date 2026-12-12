import { randomUUID } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import type { Logger } from 'pino';
import { clientIp } from '../http/middleware/common.js';
import { isDraining } from '../lib/lifecycle.js';
import { logger } from '../lib/logger.js';
import { hitRateLimit, hitRateLimitFailOpen } from '../lib/rate-limit.js';
import type { McpCtx, McpHonoEnv } from './context.js';
import { SCOPE, verifyAccessToken, type Principal } from './oauth/grants.js';
import { oauthRoutes, prmPath } from './oauth/routes.js';
import { buildMcpServer } from './tools.js';

/**
 * HTTP face of the MCP service, under the /mcp prefix of the console's host (CONSOLE_HOSTNAME, e.g.
 * https://console.example.com/mcp). The proxy sends it only these exact paths of that host;
 * everything else, including the console's consent page /oauth/authorize, goes to the console
 * (docker/caddy/Caddyfile). Those paths are the only public ones of the console host (Cloudflare
 * Access Bypass application, README):
 *   /healthz                 liveness (container healthcheck, any Host; never proxied)
 *   /.well-known/oauth-authorization-server/mcp, /.well-known/oauth-protected-resource/mcp,
 *   /mcp/oauth/*             OAuth authorization server (see oauth/routes.ts)
 *   POST /mcp                Streamable HTTP MCP endpoint (stateless, JSON responses)
 *
 * Defences, in order: Host must be CONSOLE_HOSTNAME (DNS rebinding), per-IP rate limit, body size
 * limits, Origin allow-list on /mcp, bearer token (hashed, bound to this resource, grant and admin
 * still active), per-grant rate limit and concurrency caps, request timeout. Nothing here reads or
 * sets a cookie, and nothing here trusts a Cloudflare Access header: sharing the origin with the
 * console gives no ambient authority either way.
 */

const MCP_BODY_LIMIT = 256 * 1024;
const OAUTH_BODY_LIMIT = 16 * 1024;

interface McpExtra extends Record<string, unknown> {
  principal: Principal;
  log: Logger;
  ip: string;
}

export function buildMcpApp(ctx: McpCtx) {
  const app = new Hono<McpHonoEnv>();
  const env = ctx.env;

  app.use('*', async (c, next) => {
    const requestId = randomUUID();
    c.set('requestId', requestId);
    c.set('log', logger.child({ service: 'mcp', req_id: requestId }));
    c.set('ip', clientIp(c));
    const start = performance.now();
    await next();
    const line = {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - start),
    };
    if (c.res.status >= 500) c.get('log').error(line, 'request');
    else if (c.req.path === '/healthz') c.get('log').debug(line, 'request');
    else c.get('log').info(line, 'request');
  });

  app.use('*', async (c, next) => {
    await next();
    const h = c.res.headers;
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    h.set('Cross-Origin-Resource-Policy', 'same-origin');
    h.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    h.set('X-Frame-Options', 'DENY');
    if (!h.has('Cache-Control')) h.set('Cache-Control', 'no-store');
    // Same origin as the console: this service never sets a cookie on it and never opens it to
    // other origins (no CORS), whatever a library would add.
    h.delete('Set-Cookie');
    for (const k of [...h.keys()]) if (k.startsWith('access-control-')) h.delete(k);
  });

  app.onError((err, c) => {
    c.get('log').error({ err: err.message }, 'unhandled error');
    return c.json({ error: 'internal_error' }, 500);
  });
  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  app.get('/healthz', (c) => (isDraining() ? c.json({ ok: false }, 503) : c.json({ ok: true })));

  // DNS rebinding / misrouting guard: only the console's host is served.
  app.use('*', async (c, next) => {
    const host = (c.req.header('host') ?? '').toLowerCase().replace(/:\d+$/, '');
    if (host !== env.host) return c.json({ error: 'misdirected_request' }, 421);
    return next();
  });

  app.use('*', async (c, next) => {
    const r = await hitRateLimitFailOpen(ctx.redis, 'mcp-ip', c.get('ip'), env.MCP_IP_RATE_LIMIT_PER_MINUTE);
    if (!r.allowed) {
      c.header('Retry-After', String(r.retryAfter));
      return c.json({ error: 'rate_limited' }, 429);
    }
    return next();
  });

  const tooLarge = (c: Context) => c.json({ error: 'payload_too_large' }, 413);
  app.use('/mcp/oauth/*', bodyLimit({ maxSize: OAUTH_BODY_LIMIT, onError: tooLarge }));
  app.use('/mcp', bodyLimit({ maxSize: MCP_BODY_LIMIT, onError: tooLarge }));

  app.route('/', oauthRoutes(ctx));

  // ---------------------------------------------------------------- /mcp
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const extra = authInfo?.extra as McpExtra | undefined;
      if (!extra?.principal) throw new Error('unauthenticated MCP request reached the handler');
      return buildMcpServer(ctx, extra.principal, extra.log, extra.ip);
    },
    {
      legacy: 'stateless',
      // JSON, not SSE: with SSE the Response is returned before the tool runs, so the timeout and
      // the concurrency slot below would end while the tool is still working.
      responseMode: 'json',
      maxRequestBodySize: MCP_BODY_LIMIT,
      onerror: (e) => logger.child({ service: 'mcp' }).warn({ err: e.message }, 'mcp protocol error'),
    },
  );

  const resourceMetadataUrl = `${env.consoleOrigin}${prmPath}`;
  const challenge = (c: Context<McpHonoEnv>, error?: string) => {
    const parts = [`resource_metadata="${resourceMetadataUrl}"`, `scope="${SCOPE}"`];
    if (error) parts.unshift(`error="${error}"`);
    c.header('WWW-Authenticate', `Bearer ${parts.join(', ')}`);
    return c.json({ error: error ?? 'unauthorized' }, 401);
  };

  let inFlight = 0;
  const perGrant = new Map<string, number>();

  const mcp: MiddlewareHandler<McpHonoEnv> = async (c) => {
    // Browsers always send Origin on cross-site POSTs: only the allowed web clients may call.
    const origin = c.req.header('origin');
    if (origin !== undefined && !env.MCP_ALLOWED_ORIGINS.includes(origin))
      return c.json({ error: 'origin_not_allowed' }, 403);

    const auth = c.req.header('authorization') ?? '';
    const m = /^Bearer ([A-Za-z0-9_.~+/=-]{1,256})$/.exec(auth);
    if (!m) return challenge(c);
    const principal = await verifyAccessToken(ctx.db, m[1]!, env.resource, ctx.now());
    if (!principal) return challenge(c, 'invalid_token');
    if (principal.scope.split(' ').indexOf(SCOPE) < 0) {
      c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${SCOPE}"`);
      return c.json({ error: 'insufficient_scope' }, 403);
    }

    const rl = await hitRateLimit(ctx.redis, 'mcp-grant', principal.grantId, env.MCP_RATE_LIMIT_PER_MINUTE);
    if (!rl.allowed) {
      c.header('Retry-After', String(rl.retryAfter));
      return c.json({ error: 'rate_limited' }, 429);
    }
    const mine = perGrant.get(principal.grantId) ?? 0;
    if (inFlight >= env.MCP_MAX_CONCURRENT || mine >= env.MCP_MAX_CONCURRENT_PER_GRANT) {
      c.header('Retry-After', '1');
      return c.json({ error: 'too_many_concurrent_requests' }, 429);
    }

    // One HTTP request = one JSON-RPC message. Batches (removed from MCP in 2025-06-18) would run
    // N tool calls for one rate-limit hit and one concurrency slot.
    let request = c.req.raw;
    if (c.req.method === 'POST') {
      const text = await c.req.text();
      if (text.trimStart().startsWith('['))
        return c.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'JSON-RPC batches are not supported' },
          },
          400,
        );
      request = new Request(c.req.raw.url, { method: 'POST', headers: c.req.raw.headers, body: text });
    }

    inFlight++;
    perGrant.set(principal.grantId, mine + 1);
    const log = c.get('log').child({ grant: principal.grantId, client: principal.clientName });
    const authInfo: AuthInfo = {
      token: m[1]!,
      clientId: principal.clientId,
      scopes: principal.scope.split(' '),
      expiresAt: Math.floor(principal.tokenExpiresAt.getTime() / 1000),
      resource: new URL(env.resource),
      extra: { principal, log, ip: c.get('ip') } satisfies McpExtra,
    };
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight--;
      const n = (perGrant.get(principal.grantId) ?? 1) - 1;
      if (n <= 0) perGrant.delete(principal.grantId);
      else perGrant.set(principal.grantId, n);
    };
    // The slot is held until the work has really finished (body included), even after a 504:
    // a timed-out tool keeps running, and must keep counting against the caps.
    const work = (async () => {
      const res = await handler.fetch(request, { authInfo });
      if (c.req.method !== 'POST') return res;
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    })();
    void work.then(release, release);
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<Response>((resolve) => {
        timer = setTimeout(() => resolve(c.json({ error: 'timeout' }, 504)), env.MCP_REQUEST_TIMEOUT_MS);
      });
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
      if (c.req.method !== 'POST') release();
    }
  };
  app.all('/mcp', mcp);

  return { app, close: () => handler.close() };
}
