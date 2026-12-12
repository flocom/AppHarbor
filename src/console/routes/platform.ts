import { Hono } from 'hono';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { actorFromRequest, body } from '../lib/http.js';
import * as platform from '../services/platform.js';

export { PG_UPGRADE_CONFIRM, jobView, loadComponents } from '../services/platform.js';

/** HTTP face of src/console/services/platform.ts. */
export function platformRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);

  r.get('/', async (c) => c.json(await platform.platformOverview(ctx)));

  r.get('/jobs', async (c) => {
    const n = Number(c.req.query('limit') ?? 50);
    return c.json(
      await platform.listJobs(ctx, {
        limit: Number.isFinite(n) ? n : undefined,
        kind: c.req.query('kind'),
        status: c.req.query('status'),
        before: c.req.query('before'),
      }),
    );
  });

  r.get('/updates', async (c) => c.json(await platform.updatesStatus(ctx)));
  r.get('/updates/summary', async (c) => c.json(await platform.updatesSummary(ctx)));

  r.post('/updates/check', async (c) => c.json(await platform.checkUpdates(ctx, actorFromRequest(c)), 202));

  r.post('/updates/apply', stepUp, async (c) => {
    const input = await body(c, platform.applyUpdatesSchema);
    return c.json(await platform.applyUpdates(ctx, actorFromRequest(c), input), 202);
  });

  r.post('/backup', async (c) => c.json(await platform.runBackup(ctx, actorFromRequest(c)), 202));
  r.post('/sync-repos', async (c) => c.json(await platform.syncRepos(ctx, actorFromRequest(c)), 202));

  r.post('/pg-major-upgrade', stepUp, async (c) => {
    const input = await body(c, platform.pgUpgradeSchema);
    return c.json(await platform.pgMajorUpgrade(ctx, actorFromRequest(c), input), 202);
  });

  return r;
}
