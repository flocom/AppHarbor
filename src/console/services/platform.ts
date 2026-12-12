import { sql } from 'kysely';
import { z } from 'zod';
import type { PlatformJobKind } from '../../db/types.js';
import { auditAs, type Actor, type ServiceCtx } from '../lib/actor.js';
import { enqueueJob, fail } from '../lib/http.js';
import { redactObject } from '../lib/redact.js';
import { componentView, lastBackupAt } from '../lib/status.js';
import {
  OVERRIDE_PAUSE_CONFIRM,
  UPDATE_COMPONENTS,
  hasUpdate,
  isUpdateComponent,
  isUpdaterPaused,
  normalizeComponents,
  parseUpdateResult,
  updateRows,
  updaterView,
} from '../lib/updates.js';

/**
 * Platform operations (status, jobs, updates, backups, PostgreSQL major upgrade): the single
 * implementation behind the console routes, the MCP tools and the MCP approvals.
 */

export const PG_UPGRADE_CONFIRM = (major: number) => `UPGRADE POSTGRES TO ${major}`;

export const JOB_KINDS: PlatformJobKind[] = [
  'deploy',
  'rollback',
  'restart_app',
  'delete_app',
  'sync_repos',
  'platform_update',
  'platform_pg_major_upgrade',
  'platform_backup',
];
export const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;

export const applyUpdatesSchema = z.strictObject({
  all: z.boolean().optional(),
  components: z.array(z.string().max(60)).min(1).max(20).optional(),
  override_pause: z.boolean().default(false),
  confirm_override: z.string().max(40).optional(),
});
export type ApplyUpdatesInput = z.infer<typeof applyUpdatesSchema>;

export const pgUpgradeSchema = z.strictObject({
  target_major: z.number().int().min(13).max(30),
  confirm: z.string().max(100),
});

export async function loadComponents(ctx: ServiceCtx) {
  const rows = await ctx.db.selectFrom('platform_status').selectAll().orderBy('component').execute();
  const now = ctx.now();
  return rows.map((r) => componentView(r, now));
}

export function jobView(j: {
  id: string;
  kind: string;
  payload: unknown;
  status: string;
  requested_by: string;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  result: unknown;
}) {
  const start = j.started_at ?? j.created_at;
  return {
    ...j,
    payload: redactObject(j.payload),
    result: redactObject(j.result),
    duration_ms: j.finished_at ? Math.max(0, j.finished_at.getTime() - start.getTime()) : null,
  };
}

export async function platformOverview(ctx: ServiceCtx) {
  const components = await loadComponents(ctx);
  const backup = components.find((x) => x.component === 'backup');
  const lastUpdateJob = await ctx.db
    .selectFrom('platform_jobs')
    .selectAll()
    .where('kind', '=', 'platform_update')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  const backups = await ctx.db
    .selectFrom('platform_jobs')
    .selectAll()
    .where('kind', '=', 'platform_backup')
    .orderBy('id', 'desc')
    .limit(20)
    .execute();
  const pg = components.find((x) => x.component === 'postgres');
  const active = await ctx.db
    .selectFrom('platform_jobs')
    .select(['kind'])
    .where('kind', 'in', ['platform_update', 'platform_backup', 'platform_pg_major_upgrade', 'sync_repos'])
    .where('status', 'in', ['queued', 'running'])
    .execute();
  return {
    components,
    last_update_job: lastUpdateJob ? jobView(lastUpdateJob) : null,
    backup: {
      component: backup ?? null,
      last_success_at: backup ? (lastBackupAt(backup.state)?.toISOString() ?? null) : null,
      jobs: backups.map(jobView),
    },
    postgres_version: pg?.version ?? null,
    active_jobs: active.map((a) => a.kind),
  };
}

export async function listJobs(
  ctx: ServiceCtx,
  opts: { limit?: number; kind?: string; status?: string; before?: string; appId?: string } = {},
) {
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50) || 50));
  let q = ctx.db.selectFrom('platform_jobs').selectAll().orderBy('id', 'desc').limit(limit);
  if (opts.kind) {
    if (!JOB_KINDS.includes(opts.kind as PlatformJobKind)) fail(400, 'invalid_input');
    q = q.where('kind', '=', opts.kind as PlatformJobKind);
  }
  if (opts.status) {
    if (!(JOB_STATUSES as readonly string[]).includes(opts.status)) fail(400, 'invalid_input');
    q = q.where('status', '=', opts.status as 'queued');
  }
  if (opts.before) {
    if (!/^\d{1,18}$/.test(opts.before)) fail(400, 'invalid_input');
    q = q.where('id', '<', opts.before);
  }
  if (opts.appId) q = q.where(sql<string>`payload->>'app_id'`, '=', opts.appId);
  return (await q.execute()).map(jobView);
}

/** Enqueue a platform job that must not run twice at once (backup, repo sync). */
export async function enqueueSimple(ctx: ServiceCtx, who: Actor, kind: PlatformJobKind, action: string) {
  const job = await enqueueJob(ctx, kind, {}, who.actor, { uniqueActive: true });
  if (!job.deduped) await auditAs(ctx, who, action, { job: job.id });
  return { job_id: job.id, already_queued: job.deduped };
}

export const runBackup = (ctx: ServiceCtx, who: Actor) =>
  enqueueSimple(ctx, who, 'platform_backup', 'platform.backup');
export const syncRepos = (ctx: ServiceCtx, who: Actor) =>
  enqueueSimple(ctx, who, 'sync_repos', 'platform.sync_repos');

// ---- Docker stack updates (executed by the host updater) ----

export function updateJobView(j: Parameters<typeof jobView>[0]) {
  const p = (j.payload && typeof j.payload === 'object' ? j.payload : {}) as Record<string, unknown>;
  return {
    ...jobView(j),
    check_only: p.check_only === true,
    components: Array.isArray(p.components) ? p.components.filter((x) => typeof x === 'string') : null,
    override_pause: p.override_pause === true,
    results: parseUpdateResult(j.result),
  };
}

/** Latest finished platform_update job that was not a check (see isUpdaterPaused). */
export async function lastApplyJob(ctx: ServiceCtx) {
  return ctx.db
    .selectFrom('platform_jobs')
    .select(['status', 'result', 'finished_at'])
    .where('kind', '=', 'platform_update')
    .where('status', 'in', ['done', 'failed'])
    .where(sql<boolean>`coalesce(payload->>'check_only', '') <> 'true'`)
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
}

export async function activeUpdateJob(ctx: ServiceCtx) {
  return ctx.db
    .selectFrom('platform_jobs')
    .selectAll()
    .where('kind', '=', 'platform_update')
    .where('status', 'in', ['queued', 'running'])
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

export async function updatesStatus(ctx: ServiceCtx, historyLimit = 20) {
  const rows = await ctx.db.selectFrom('platform_status').selectAll().execute();
  const [active, lastApply, history] = await Promise.all([
    activeUpdateJob(ctx),
    lastApplyJob(ctx),
    ctx.db
      .selectFrom('platform_jobs')
      .selectAll()
      .where('kind', '=', 'platform_update')
      .orderBy('id', 'desc')
      .limit(historyLimit)
      .execute(),
  ]);
  const components = updateRows(rows);
  const updaterRow = rows.find((x) => x.component === 'updater');
  const updater = updaterView(updaterRow, ctx.now());
  if (!updater.busy && isUpdaterPaused(updaterRow, lastApply)) updater.state = 'paused';
  return {
    components,
    updater,
    update_available: components.filter((x) => x.update_available).map((x) => x.component),
    active_job: active ? updateJobView(active) : null,
    history: history.map(updateJobView),
    override_confirm: OVERRIDE_PAUSE_CONFIRM,
  };
}

/** Lightweight poll for the header badge. */
export async function updatesSummary(ctx: ServiceCtx) {
  const rows = await ctx.db
    .selectFrom('platform_status')
    .select(['component', 'state', 'updated_at'])
    .execute();
  const available = rows
    .filter((x) => x.component !== 'updater' && hasUpdate((x.state ?? {}) as Record<string, unknown>))
    .map((x) => x.component)
    .sort();
  const updaterRow = rows.find((x) => x.component === 'updater');
  const updater = updaterRow?.state as { state?: unknown } | undefined;
  const [active, lastApply] = await Promise.all([activeUpdateJob(ctx), lastApplyJob(ctx)]);
  const raw = typeof updater?.state === 'string' ? updater.state.slice(0, 20) : null;
  const busy = raw === 'checking' || raw === 'updating' || raw === 'rolling_back';
  return {
    available,
    updater_state: !busy && isUpdaterPaused(updaterRow, lastApply) ? 'paused' : raw,
    active_job_id: active?.id ?? null,
  };
}

export async function checkUpdates(ctx: ServiceCtx, who: Actor) {
  const job = await enqueueJob(ctx, 'platform_update', { check_only: true }, who.actor, {
    uniqueActive: true,
  });
  if (job.deduped) fail(409, 'update_in_progress', { job_id: job.id });
  await auditAs(ctx, who, 'platform.update_check', { job: job.id });
  return { job_id: job.id };
}

/** Callers must have proved a fresh passkey assertion (console step-up or MCP approval). */
export async function applyUpdates(ctx: ServiceCtx, who: Actor, input: ApplyUpdatesInput) {
  if (Boolean(input.all) === Boolean(input.components)) fail(400, 'invalid_input');
  if (input.components?.some((x) => !isUpdateComponent(x))) fail(400, 'unknown_component');
  const components = input.all ? [...UPDATE_COMPONENTS] : normalizeComponents(input.components ?? []);
  const updater = await ctx.db
    .selectFrom('platform_status')
    .select(['state', 'updated_at'])
    .where('component', '=', 'updater')
    .executeTakeFirst();
  const paused = isUpdaterPaused(updater, await lastApplyJob(ctx));
  if (paused && !input.override_pause) fail(409, 'updater_paused');
  if (input.override_pause && input.confirm_override !== OVERRIDE_PAUSE_CONFIRM)
    fail(400, 'confirmation_mismatch');
  const payload: Record<string, unknown> = { components };
  if (input.override_pause) payload.override_pause = true;
  const job = await enqueueJob(ctx, 'platform_update', payload, who.actor, { uniqueActive: true });
  if (job.deduped) fail(409, 'update_in_progress', { job_id: job.id });
  await auditAs(ctx, who, 'platform.update', {
    job: job.id,
    scope: input.all ? 'all' : 'selected',
    components,
    override_pause: input.override_pause,
    updater_paused: paused,
  });
  return { job_id: job.id, components };
}

/** Callers must have proved a fresh passkey assertion (console step-up or MCP approval). */
export async function pgMajorUpgrade(ctx: ServiceCtx, who: Actor, input: z.infer<typeof pgUpgradeSchema>) {
  if (input.confirm !== PG_UPGRADE_CONFIRM(input.target_major)) fail(400, 'confirmation_mismatch');
  const job = await enqueueJob(
    ctx,
    'platform_pg_major_upgrade',
    { target_major: input.target_major },
    who.actor,
    { uniqueActive: true },
  );
  if (job.deduped) fail(409, 'already_queued', { job_id: job.id });
  await auditAs(ctx, who, 'platform.pg_major_upgrade', { job: job.id, target_major: input.target_major });
  return { job_id: job.id };
}
