import { sql } from 'kysely';
import type { ServiceCtx } from '../lib/actor.js';
import { UUID_RE, fail } from '../lib/http.js';
import { redactObject } from '../lib/redact.js';
import { computeAlerts } from '../lib/status.js';
import { hasUpdate } from '../lib/updates.js';
import { deploymentView } from './apps.js';
import { loadComponents } from './platform.js';
import { githubStatus } from './settings.js';

/** Dashboard and audit log search: shared by the console routes and the MCP tools. */
export async function dashboard(ctx: ServiceCtx) {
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
        // A deleted app's deployments stay its own: never link them to a newer app with its slug.
        sql<boolean>`a.deleted_at is not null`.as('app_deleted'),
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
  return {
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
  };
}

export interface AuditFilters {
  limit?: number | undefined;
  actor?: string | undefined;
  action?: string | undefined;
  app?: string | undefined;
  /** One app instance: a slug can be reused after a deletion, its id never is. */
  app_id?: string | undefined;
  before?: string | undefined;
  q?: string | undefined;
}

export async function searchAudit(ctx: ServiceCtx, f: AuditFilters = {}) {
  const limit = Math.min(200, Math.max(1, Math.floor(f.limit ?? 50) || 50));
  let query = ctx.db.selectFrom('audit_log').selectAll().orderBy('id', 'desc').limit(limit);
  if (f.before) {
    if (!/^\d{1,18}$/.test(f.before)) fail(400, 'invalid_input');
    query = query.where('id', '<', f.before);
  }
  const like = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`).slice(0, 100)}%`;
  if (f.actor) query = query.where('actor', 'ilike', like(f.actor));
  if (f.action) query = query.where('action', 'ilike', like(f.action));
  if (f.app) query = query.where('app_slug', '=', f.app.slice(0, 64));
  if (f.app_id) {
    if (!UUID_RE.test(f.app_id)) fail(400, 'invalid_input');
    query = query.where(sql<string>`details->>'app_id'`, '=', f.app_id);
  }
  if (f.q) query = query.where(sql<string>`details::text`, 'ilike', like(f.q));
  const rows = await query.execute();
  return rows.map((a) => ({ ...a, details: redactObject(a.details) }));
}
