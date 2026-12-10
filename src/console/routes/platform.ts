import { Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import type { PlatformJobKind } from '../../db/types.js';
import { requireStepUp } from '../middleware.js';
import { actorOf, audit, body, enqueueJob, fail, type C } from '../lib/http.js';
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

export const PG_UPGRADE_CONFIRM = (major: number) => `UPGRADE POSTGRES TO ${major}`;

const JOB_KINDS: PlatformJobKind[] = [
  'deploy',
  'rollback',
  'restart_app',
  'delete_app',
  'sync_repos',
  'platform_update',
  'platform_pg_major_upgrade',
  'platform_backup',
];

export async function loadComponents(ctx: ConsoleCtx) {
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

export function platformRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);

  r.get('/', async (c) => {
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
    return c.json({
      components,
      last_update_job: lastUpdateJob ? jobView(lastUpdateJob) : null,
      backup: {
        component: backup ?? null,
        last_success_at: backup ? (lastBackupAt(backup.state)?.toISOString() ?? null) : null,
        jobs: backups.map(jobView),
      },
      postgres_version: pg?.version ?? null,
      active_jobs: active.map((a) => a.kind),
    });
  });

  r.get('/jobs', async (c) => {
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    const kind = c.req.query('kind');
    const status = c.req.query('status');
    const before = c.req.query('before');
    let q = ctx.db.selectFrom('platform_jobs').selectAll().orderBy('id', 'desc').limit(limit);
    if (kind) {
      if (!JOB_KINDS.includes(kind as PlatformJobKind)) fail(400, 'invalid_input');
      q = q.where('kind', '=', kind as PlatformJobKind);
    }
    if (status) {
      if (!['queued', 'running', 'done', 'failed', 'cancelled'].includes(status)) fail(400, 'invalid_input');
      q = q.where('status', '=', status as 'queued');
    }
    if (before) {
      if (!/^\d{1,18}$/.test(before)) fail(400, 'invalid_input');
      q = q.where('id', '<', before);
    }
    return c.json((await q.execute()).map(jobView));
  });

  const simple = (kind: PlatformJobKind, action: string) => async (c: C) => {
    const job = await enqueueJob(ctx, kind, {}, actorOf(c), { uniqueActive: true });
    if (!job.deduped) await audit(ctx, c, action, { job: job.id });
    return c.json({ job_id: job.id, already_queued: job.deduped }, 202);
  };

  // ---- Docker stack updates (executed by the host updater) ----

  const updateJobView = (j: Parameters<typeof jobView>[0]) => {
    const p = (j.payload && typeof j.payload === 'object' ? j.payload : {}) as Record<string, unknown>;
    return {
      ...jobView(j),
      check_only: p.check_only === true,
      components: Array.isArray(p.components) ? p.components.filter((x) => typeof x === 'string') : null,
      override_pause: p.override_pause === true,
      results: parseUpdateResult(j.result),
    };
  };

  /** Latest finished platform_update job that was not a check (see isUpdaterPaused). */
  async function lastApplyJob() {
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

  async function activeUpdateJob() {
    return ctx.db
      .selectFrom('platform_jobs')
      .selectAll()
      .where('kind', '=', 'platform_update')
      .where('status', 'in', ['queued', 'running'])
      .orderBy('id', 'desc')
      .executeTakeFirst();
  }

  r.get('/updates', async (c) => {
    const rows = await ctx.db.selectFrom('platform_status').selectAll().execute();
    const [active, lastApply, history] = await Promise.all([
      activeUpdateJob(),
      lastApplyJob(),
      ctx.db
        .selectFrom('platform_jobs')
        .selectAll()
        .where('kind', '=', 'platform_update')
        .orderBy('id', 'desc')
        .limit(20)
        .execute(),
    ]);
    const components = updateRows(rows);
    const updaterRow = rows.find((x) => x.component === 'updater');
    const updater = updaterView(updaterRow, ctx.now());
    if (!updater.busy && isUpdaterPaused(updaterRow, lastApply)) updater.state = 'paused';
    return c.json({
      components,
      updater,
      update_available: components.filter((x) => x.update_available).map((x) => x.component),
      active_job: active ? updateJobView(active) : null,
      history: history.map(updateJobView),
      override_confirm: OVERRIDE_PAUSE_CONFIRM,
    });
  });

  /** Lightweight poll for the header badge. */
  r.get('/updates/summary', async (c) => {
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
    const [active, lastApply] = await Promise.all([activeUpdateJob(), lastApplyJob()]);
    const raw = typeof updater?.state === 'string' ? updater.state.slice(0, 20) : null;
    const busy = raw === 'checking' || raw === 'updating' || raw === 'rolling_back';
    return c.json({
      available,
      updater_state: !busy && isUpdaterPaused(updaterRow, lastApply) ? 'paused' : raw,
      active_job_id: active?.id ?? null,
    });
  });

  r.post('/updates/check', async (c) => {
    const job = await enqueueJob(ctx, 'platform_update', { check_only: true }, actorOf(c), {
      uniqueActive: true,
    });
    if (job.deduped) fail(409, 'update_in_progress', { job_id: job.id });
    await audit(ctx, c, 'platform.update_check', { job: job.id });
    return c.json({ job_id: job.id }, 202);
  });

  r.post('/updates/apply', stepUp, async (c) => {
    const input = await body(
      c,
      z.strictObject({
        all: z.boolean().optional(),
        components: z.array(z.string().max(60)).min(1).max(20).optional(),
        override_pause: z.boolean().default(false),
        confirm_override: z.string().max(40).optional(),
      }),
    );
    if (Boolean(input.all) === Boolean(input.components)) fail(400, 'invalid_input');
    if (input.components?.some((x) => !isUpdateComponent(x))) fail(400, 'unknown_component');
    const components = input.all ? [...UPDATE_COMPONENTS] : normalizeComponents(input.components ?? []);
    const updater = await ctx.db
      .selectFrom('platform_status')
      .select(['state', 'updated_at'])
      .where('component', '=', 'updater')
      .executeTakeFirst();
    const paused = isUpdaterPaused(updater, await lastApplyJob());
    if (paused && !input.override_pause) fail(409, 'updater_paused');
    if (input.override_pause && input.confirm_override !== OVERRIDE_PAUSE_CONFIRM)
      fail(400, 'confirmation_mismatch');
    const payload: Record<string, unknown> = { components };
    if (input.override_pause) payload.override_pause = true;
    const job = await enqueueJob(ctx, 'platform_update', payload, actorOf(c), { uniqueActive: true });
    if (job.deduped) fail(409, 'update_in_progress', { job_id: job.id });
    await audit(ctx, c, 'platform.update', {
      job: job.id,
      scope: input.all ? 'all' : 'selected',
      components,
      override_pause: input.override_pause,
      updater_paused: paused,
    });
    return c.json({ job_id: job.id, components }, 202);
  });

  r.post('/backup', simple('platform_backup', 'platform.backup'));
  r.post('/sync-repos', simple('sync_repos', 'platform.sync_repos'));

  r.post('/pg-major-upgrade', stepUp, async (c) => {
    const input = await body(
      c,
      z.object({ target_major: z.number().int().min(13).max(30), confirm: z.string().max(100) }),
    );
    if (input.confirm !== PG_UPGRADE_CONFIRM(input.target_major)) fail(400, 'confirmation_mismatch');
    const job = await enqueueJob(
      ctx,
      'platform_pg_major_upgrade',
      { target_major: input.target_major },
      actorOf(c),
      { uniqueActive: true },
    );
    if (job.deduped) fail(409, 'already_queued', { job_id: job.id });
    await audit(ctx, c, 'platform.pg_major_upgrade', { job: job.id, target_major: input.target_major });
    return c.json({ job_id: job.id }, 202);
  });

  return r;
}
