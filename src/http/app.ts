import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { sql } from 'kysely';
import type { Ctx } from '../context.js';
import type { HonoEnv } from './types.js';
import { globalRateLimit, requestContext, resolveApp, securityHeaders } from './middleware/common.js';
import { authRoutes } from './routes/auth.js';
import { apiRoutes } from './routes/api.js';
import { webhookRoutes } from './routes/webhooks.js';
import { proxyRoutes } from './routes/proxy.js';
import { staticRoutes } from './routes/static.js';
import { DRAIN_PROBE_HEADER, isDraining } from '../lib/lifecycle.js';

export function buildHttpApp(ctx: Ctx) {
  const app = new Hono<HonoEnv>();

  app.use('*', requestContext);
  // While draining, ask keep-alive clients (the reverse proxy) to reconnect elsewhere.
  app.use('*', async (c, next) => {
    await next();
    if (isDraining()) c.header('Connection', 'close');
  });
  app.use('*', securityHeaders);
  app.use(
    '*',
    bodyLimit({
      maxSize: ctx.env.MAX_BODY_BYTES,
      onError: (c) => c.json({ error: 'payload_too_large' }, 413),
    }),
  );

  // Draining is reported to the reverse proxy's probe only (see lib/lifecycle.ts).
  const drainingFor = (c: Context<HonoEnv>) => isDraining() && c.req.header(DRAIN_PROBE_HEADER) !== undefined;
  app.get('/healthz', (c) =>
    drainingFor(c) ? c.json({ ok: false, draining: true }, 503) : c.json({ ok: true }),
  );
  app.get('/readyz', async (c) => {
    if (drainingFor(c)) return c.json({ ok: false, draining: true }, 503);
    const checks: Record<string, string> = {};
    try {
      await sql`select 1`.execute(ctx.db);
      checks.postgres = 'ok';
    } catch (e) {
      checks.postgres = 'error';
      c.get('log').error({ err: (e as Error).message }, 'readiness: postgres unreachable');
    }
    try {
      checks.redis = (await ctx.redis.ping()) === 'PONG' ? 'ok' : 'unexpected';
    } catch (e) {
      checks.redis = 'error';
      c.get('log').error({ err: (e as Error).message }, 'readiness: redis unreachable');
    }
    const ok = Object.values(checks).every((v) => v === 'ok');
    return c.json({ ok, checks, apps: ctx.registry.all().length }, ok ? 200 : 503);
  });

  app.use('*', globalRateLimit(ctx));

  // CORS is closed: no Access-Control-* headers are ever sent. The admin front is same-origin,
  // the proxy is called server-to-server by Shopify, webhooks by Shopify.
  app.options('*', (c) => c.body(null, 405));

  app.get('/:slug', (c) => {
    const url = new URL(c.req.url);
    return c.redirect(`/${encodeURIComponent(c.req.param('slug'))}/${url.search}`, 301);
  });

  const perApp = new Hono<HonoEnv>();
  perApp.route('/auth', authRoutes(ctx));
  perApp.route('/webhooks', webhookRoutes(ctx));
  perApp.route('/proxy', proxyRoutes(ctx));
  perApp.route('/api', apiRoutes(ctx));
  perApp.route('/', staticRoutes(ctx));

  app.use('/:slug/*', resolveApp(ctx));
  app.route('/:slug', perApp);

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    c.get('log')?.error({ err: err.message, stack: err.stack }, 'unhandled error');
    return c.json({ error: 'internal_error' }, 500);
  });
  return app;
}
