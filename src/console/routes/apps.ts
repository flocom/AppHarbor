import { Hono } from 'hono';
import { z } from 'zod';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { actorFromRequest, body, UUID_RE, type C } from '../lib/http.js';
import { isStepUpFresh } from '../lib/session.js';
import { stepUpAt } from '../lib/store.js';
import { REF_RE, createAppSchema, envChangeSchema, updateAppSchema } from '../lib/validation.js';
import * as apps from '../services/apps.js';
import * as cloudflare from '../services/cloudflare.js';

export { envAad, deploymentView } from '../services/apps.js';

async function stepUpFresh(ctx: ConsoleCtx, c: C): Promise<boolean> {
  return isStepUpFresh(await stepUpAt(ctx.redis, c.get('tokenHash')), ctx.now().getTime());
}

export const deleteAppSchema = z.object({
  confirm_slug: z.string().max(100),
  drop_database: z.boolean().default(false),
  confirm_drop: z.string().max(200).optional(),
});

const intQuery = (v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** HTTP face of src/console/services/apps.ts (all validation and side effects live there). */
export function appRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);
  const slugOf = (c: C) => c.req.param('slug') ?? '';

  // ?deleted=1: deleted apps whose slug is still reserved (data kept), with their purge state.
  r.get('/', async (c) =>
    c.json(c.req.query('deleted') === '1' ? await apps.listDeletedApps(ctx) : await apps.listApps(ctx)),
  );

  r.post('/', async (c) => {
    const input = await body(c, createAppSchema);
    return c.json(await apps.createApp(ctx, actorFromRequest(c), input), 201);
  });

  r.get('/:slug', async (c) => c.json(await apps.appDetails(ctx, slugOf(c))));

  r.patch('/:slug', async (c) => {
    // Load first: an unknown app is a 404 before the body is even looked at.
    await apps.getMutableApp(ctx, slugOf(c));
    const input = await body(c, updateAppSchema);
    await apps.updateApp(ctx, actorFromRequest(c), slugOf(c), input, {
      confirmed: await stepUpFresh(ctx, c),
    });
    return c.json({ ok: true });
  });

  // ---- deployments & logs ----

  r.get('/:slug/deployments', async (c) =>
    c.json(
      await apps.listDeployments(ctx, slugOf(c), {
        limit: intQuery(c.req.query('limit')),
        before: c.req.query('before'),
      }),
    ),
  );

  r.get('/:slug/deployments/:id/logs', async (c) =>
    c.json(
      await apps.deploymentLogs(ctx, slugOf(c), c.req.param('id'), {
        after: intQuery(c.req.query('after')),
        limit: intQuery(c.req.query('limit')),
      }),
    ),
  );

  r.get('/:slug/runtime-logs', async (c) =>
    c.json(await apps.runtimeLogs(ctx, slugOf(c), intQuery(c.req.query('limit')))),
  );

  // ---- actions (enqueue jobs for the deployer) ----

  r.post('/:slug/deploy', async (c) => {
    await apps.getMutableApp(ctx, slugOf(c));
    const input = await body(c, z.object({ ref: z.string().trim().regex(REF_RE).optional() }));
    return c.json(await apps.deployApp(ctx, actorFromRequest(c), slugOf(c), input.ref), 202);
  });

  r.post('/:slug/redeploy', async (c) =>
    c.json(await apps.redeployApp(ctx, actorFromRequest(c), slugOf(c)), 202),
  );

  r.post('/:slug/rollback', async (c) => {
    await apps.getMutableApp(ctx, slugOf(c));
    const { deployment_id } = await body(c, z.object({ deployment_id: z.string().regex(UUID_RE) }));
    return c.json(await apps.rollbackApp(ctx, actorFromRequest(c), slugOf(c), deployment_id), 202);
  });

  r.post('/:slug/restart', async (c) =>
    c.json(await apps.restartApp(ctx, actorFromRequest(c), slugOf(c)), 202),
  );

  // Re-run the Cloudflare DNS sync of the app now (the deployer does the work).
  r.post('/:slug/dns/retry', async (c) =>
    c.json(await cloudflare.retryAppDns(ctx, actorFromRequest(c), slugOf(c)), 202),
  );

  r.post('/:slug/delete', stepUp, async (c) => {
    await apps.getApp(ctx, slugOf(c));
    const input = await body(c, deleteAppSchema);
    return c.json(await apps.deleteApp(ctx, actorFromRequest(c), slugOf(c), input), 202);
  });

  // Purge the data of a deleted app (database, Redis keys) and free its slug: passkey step-up.
  r.post('/:slug/purge', stepUp, async (c) => {
    await apps.getDeletedApp(ctx, slugOf(c));
    const input = await body(c, z.object({ confirm_slug: z.string().max(100) }));
    return c.json(await apps.purgeDeletedApp(ctx, actorFromRequest(c), slugOf(c), input), 202);
  });

  // ---- environment variables ----

  r.get('/:slug/env', async (c) => c.json(await apps.listEnv(ctx, slugOf(c))));

  r.post('/:slug/env/:key/reveal', stepUp, async (c) => {
    const { key, value } = await apps.revealEnv(ctx, actorFromRequest(c), slugOf(c), c.req.param('key'));
    return c.json({ key, value });
  });

  r.put('/:slug/env', async (c) => {
    await apps.getMutableApp(ctx, slugOf(c));
    const input = await body(c, envChangeSchema);
    return c.json(
      await apps.changeEnv(ctx, actorFromRequest(c), slugOf(c), input, {
        confirmed: await stepUpFresh(ctx, c),
      }),
    );
  });

  return r;
}
