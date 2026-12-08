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
import { staticRoutes, type StaticBundle } from './static.js';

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
  api.route('/', authed);
  api.all('*', (c) => c.json({ error: 'not_found' }, 404));
  app.route('/api', api);

  app.route('/', staticRoutes(bundle));

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    c.get('log')?.error({ err: err.message, stack: err.stack }, 'unhandled error');
    return c.json({ error: 'internal_error' }, 500);
  });
  return app;
}
