import { Hono } from 'hono';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { dashboard, searchAudit } from '../services/dashboard.js';

export function dashboardRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();

  r.get('/dashboard', async (c) => c.json(await dashboard(ctx)));

  r.get('/audit', async (c) => {
    const { actor, action, app, app_id, before, q, limit } = c.req.query();
    const n = limit === undefined ? undefined : Number(limit);
    return c.json(
      await searchAudit(ctx, {
        actor,
        action,
        app,
        app_id,
        before,
        q,
        limit: Number.isFinite(n) ? n : undefined,
      }),
    );
  });

  return r;
}
