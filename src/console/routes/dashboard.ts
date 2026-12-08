import { Hono } from 'hono';
import { sql } from 'kysely';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { fail } from '../lib/http.js';
import { redactObject } from '../lib/redact.js';
import { computeAlerts } from '../lib/status.js';
import { hasUpdate } from '../lib/updates.js';
import { deploymentView } from './apps.js';
import { loadComponents } from './platform.js';
import { githubStatus } from './settings.js';

export function dashboardRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();

  r.get('/dashboard', async (c) => {
    const [components, counts, deployments, auditRows, gh, failedApps] = await Promise.all([
      loadComponents(ctx),
      ctx.db
        .selectFrom('deployed_apps')
        .select(['status', sql<number>`count(*)::int`.as('n')])
        .where('deleted_at', 'is', null)
        .groupBy('status')
        .execute(),
      ctx.db
        .selectFrom('deployments as d')
        .innerJoin('deployed_apps as a', 'a.id', 'd.app_id')
        .select([
          'd.id',
          'a.slug',
          'a.name',
          'd.commit_sha',
          'd.commit_message',
          'd.trigger',
          'd.status',
          'd.error',
          'd.created_at',
          'd.started_at',
          'd.finished_at',
        ])
        .orderBy('d.created_at', 'desc')
        .limit(10)
        .execute(),
      ctx.db.selectFrom('audit_log').selectAll().orderBy('id', 'desc').limit(10).execute(),
      githubStatus(ctx),
      ctx.db
        .selectFrom('deployed_apps')
        .select(['slug', 'name'])
        .where('deleted_at', 'is', null)
        .where('status', '=', 'failed')
        .execute(),
    ]);
    const summary: Record<string, number> = { total: 0 };
    for (const row of counts) {
      summary[row.status] = row.n;
      summary.total! += row.n;
    }
    const updatesAvailable = components
      .filter((x) => x.component !== 'updater' && hasUpdate((x.state ?? {}) as Record<string, unknown>))
      .map((x) => x.component);
    return c.json({
      components,
      updates_available: updatesAvailable,
      apps: summary,
      deployments: deployments.map(deploymentView),
      audit: auditRows.map((a) => ({ ...a, details: redactObject(a.details) })),
      alerts: computeAlerts({
        now: ctx.now(),
        components,
        backupState: components.find((x) => x.component === 'backup')?.state,
        github: { configured: gh.configured, valid: gh.valid, expiresAt: gh.expiresAt },
        failedApps,
        updatesAvailable,
      }),
    });
  });

  r.get('/audit', async (c) => {
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    const { actor, action, app, before, q } = c.req.query();
    let query = ctx.db.selectFrom('audit_log').selectAll().orderBy('id', 'desc').limit(limit);
    if (before) {
      if (!/^\d{1,18}$/.test(before)) fail(400, 'invalid_input');
      query = query.where('id', '<', before);
    }
    const like = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`).slice(0, 100)}%`;
    if (actor) query = query.where('actor', 'ilike', like(actor));
    if (action) query = query.where('action', 'ilike', like(action));
    if (app) query = query.where('app_slug', '=', app.slice(0, 64));
    if (q) query = query.where(sql<string>`details::text`, 'ilike', like(q));
    const rows = await query.execute();
    return c.json(rows.map((a) => ({ ...a, details: redactObject(a.details) })));
  });

  return r;
}
