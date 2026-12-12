import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { isDraining } from '../lib/lifecycle.js';
import type { ConsoleCtx } from './context.js';
import type { ConsoleHonoEnv } from './types.js';
import {
  csrf,
  ipRateLimit,
  requestContext,
  requireAccess,
  requireSession,
  securityHeaders,
} from './middleware.js';
import { authRoutes } from './routes/auth.js';
import { accountRoutes } from './routes/account.js';
import { appRoutes } from './routes/apps.js';
import { builtinRoutes } from './routes/builtin.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { platformRoutes } from './routes/platform.js';
import { settingsRoutes } from './routes/settings.js';
import { mcpConsoleRoutes } from './routes/mcp.js';
import { staticRoutes, type StaticBundle } from './static.js';
import { RedisUnavailableError } from './lib/redis-guard.js';

/**
 * Admin console HTTP app. Order matters:
 *   headers -> /healthz -> body limit -> IP rate limit -> Cloudflare Access (1st factor)
 *   -> CSRF -> [static | /api/auth | passkey session (2nd factor) -> /api/*]
 */
export function buildConsoleApp(ctx: ConsoleCtx, bundle: StaticBundle) {
  const app = new Hono<ConsoleHonoEnv>();
  app.use('*', requestContext());
  app.use('*', securityHeaders());
  app.use('*', async (c, next) => {
    await next();
    if (isDraining()) c.header('Connection', 'close');
  });

  // Container / proxy health check. Reveals nothing.
  app.get('/healthz', (c) => c.json({ ok: true }));

  app.use(
    '*',
    bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
  );
  app.use('*', ipRateLimit(ctx));
  app.use('*', requireAccess(ctx));
  app.use('*', csrf(ctx));
  // CORS is closed: preflights are refused, no Access-Control-* header is ever sent.
  app.options('*', (c) => c.body(null, 405));

  const api = new Hono<ConsoleHonoEnv>();
  api.route('/auth', authRoutes(ctx));
  const authed = new Hono<ConsoleHonoEnv>();
  authed.use('*', requireSession(ctx));
  authed.route('/', accountRoutes(ctx));
  authed.route('/', dashboardRoutes(ctx));
  authed.route('/apps', appRoutes(ctx));
  authed.route('/builtin', builtinRoutes(ctx));
  authed.route('/platform', platformRoutes(ctx));
  authed.route('/settings', settingsRoutes(ctx));
  authed.route('/', mcpConsoleRoutes(ctx));
  api.route('/', authed);
  api.all('*', (c) => c.json({ error: 'not_found' }, 404));
  app.route('/api', api);

  app.route('/', staticRoutes(bundle));

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof RedisUnavailableError) {
      // Login challenges, step-up and live logs live in Redis: say so instead of hanging.
      c.get('log')?.warn({ err: err.message, path: c.req.path }, 'redis unavailable');
      return c.json({ error: 'service_unavailable', detail: 'redis' }, 503, { 'retry-after': '5' });
    }
    c.get('log')?.error({ err: err.message, stack: err.stack }, 'unhandled error');
    return c.json({ error: 'internal_error' }, 500);
  });
  return app;
}

/**
 * Served instead of the console when its configuration is invalid (e.g. CF_ACCESS_AUD not set
 * yet): /healthz answers 200 so the console never blocks `docker compose up --wait` or the rolling
 * updates of the rest of the stack, and every other request is refused with 503 (fail closed:
 * nothing is reachable without a valid Cloudflare Access configuration). The reason is logged by
 * the server, never sent to the browser.
 */
export function buildUnconfiguredApp() {
  const app = new Hono<ConsoleHonoEnv>();
  app.use('*', requestContext());
  app.use('*', securityHeaders());
  app.get('/healthz', (c) => c.json({ ok: true }));
  app.all('*', (c) =>
    c.json({ error: 'console_not_configured' }, 503, { 'retry-after': '60', 'cache-control': 'no-store' }),
  );
  return app;
}
