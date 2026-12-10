import { Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import { decrypt, encrypt } from '../../lib/crypto.js';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { actorOf, audit, body, enqueueJob, fail, UUID_RE, type C } from '../lib/http.js';
import { redactLine } from '../lib/redact.js';
import { isStepUpFresh } from '../lib/session.js';
import { appLogsKey, parseAppLogEntry } from '../lib/status.js';
import { stepUpAt } from '../lib/store.js';
import { guardRedis } from '../lib/redis-guard.js';
import { MAX_ENV_VARS } from '../../platform/shared/validation.js';
import {
  REF_RE,
  appHostname,
  createAppSchema,
  envChangeSchema,
  isValidEnvKey,
  isValidSlug,
  updateAppSchema,
} from '../lib/validation.js';

export const envAad = (appId: string, key: string) => `env:${appId}:${key}`;

const APP_COLUMNS = [
  'id',
  'slug',
  'name',
  'repo_full_name',
  'branch',
  'root_dir',
  'build_mode',
  'dockerfile_path',
  'port',
  'healthcheck_path',
  'hostname',
  'memory_mb',
  'cpu_millis',
  'auto_deploy',
  'wants_database',
  'wants_redis',
  'status',
  'current_deployment_id',
  'last_seen_sha',
  'last_checked_at',
  'created_at',
  'updated_at',
] as const;

const DEPLOYMENT_COLUMNS = [
  'id',
  'commit_sha',
  'commit_message',
  'trigger',
  'requested_by',
  'status',
  'rollback_of',
  'error',
  'created_at',
  'started_at',
  'finished_at',
] as const;

type DeploymentRow = {
  id: string;
  commit_sha: string | null;
  commit_message: string | null;
  error: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
};

export function deploymentView<T extends DeploymentRow>(d: T) {
  const start = d.started_at ?? d.created_at;
  return {
    ...d,
    commit_message: d.commit_message ? redactLine(d.commit_message).slice(0, 500) : null,
    error: d.error ? redactLine(d.error).slice(0, 4000) : null,
    duration_ms: d.finished_at ? Math.max(0, d.finished_at.getTime() - start.getTime()) : null,
  };
}

const CODE_SOURCE_FIELDS = ['branch', 'root_dir', 'build_mode', 'dockerfile_path'] as const;

async function stepUpFresh(ctx: ConsoleCtx, c: C): Promise<boolean> {
  return isStepUpFresh(await stepUpAt(ctx.redis, c.get('tokenHash')), ctx.now().getTime());
}

export function appRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);

  async function loadApp(c: C) {
    const slug = c.req.param('slug') ?? '';
    if (!isValidSlug(slug)) fail(404, 'not_found');
    const app = await ctx.db
      .selectFrom('deployed_apps')
      .select(APP_COLUMNS)
      .where('slug', '=', slug)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!app) fail(404, 'not_found');
    return app;
  }

  /** Same, for state-changing actions: an app being deleted only accepts reads. */
  async function loadMutableApp(c: C) {
    const app = await loadApp(c);
    if (app.status === 'deleting') fail(409, 'app_deleting');
    return app;
  }

  r.get('/', async (c) => {
    const apps = await ctx.db
      .selectFrom('deployed_apps as a')
      .leftJoin('deployments as d', 'd.id', 'a.current_deployment_id')
      .select([
        'a.id',
        'a.slug',
        'a.name',
        'a.repo_full_name',
        'a.branch',
        'a.hostname',
        'a.status',
        'a.auto_deploy',
        'a.updated_at',
        'd.commit_sha as current_sha',
        'd.finished_at as current_since',
      ])
      .select((eb) =>
        eb
          .selectFrom('deployments as l')
          .select('l.status')
          .whereRef('l.app_id', '=', 'a.id')
          .orderBy('l.created_at', 'desc')
          .limit(1)
          .as('last_deployment_status'),
      )
      .where('a.deleted_at', 'is', null)
      .orderBy('a.name')
      .execute();
    return c.json(apps);
  });

  r.post('/', async (c) => {
    const input = await body(c, createAppSchema);
    const hostname = appHostname(input.slug, ctx.env.PLATFORM_BASE_DOMAIN);
    const appHostHost = ctx.env.PUBLIC_URL ? new URL(ctx.env.PUBLIC_URL).hostname.toLowerCase() : null;
    if (hostname === ctx.env.CONSOLE_HOSTNAME || hostname === appHostHost) fail(409, 'slug_taken');
    let id: string;
    try {
      const row = await ctx.db
        .insertInto('deployed_apps')
        .values({ ...input, hostname })
        .returning('id')
        .executeTakeFirstOrThrow();
      id = row.id;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') fail(409, 'slug_taken');
      throw e;
    }
    const job = await enqueueJob(ctx, 'deploy', { app_id: id, reason: 'create' }, actorOf(c));
    await audit(
      ctx,
      c,
      'app.create',
      { id, repo: input.repo_full_name, branch: input.branch ?? 'main', job: job.id },
      input.slug,
    );
    return c.json({ id, slug: input.slug, hostname, job_id: job.id }, 201);
  });

  r.get('/:slug', async (c) => {
    const app = await loadApp(c);
    const current = app.current_deployment_id
      ? await ctx.db
          .selectFrom('deployments')
          .select(DEPLOYMENT_COLUMNS)
          .where('id', '=', app.current_deployment_id)
          .executeTakeFirst()
      : undefined;
    const db = await ctx.db
      .selectFrom('app_databases')
      .select(['db_name', 'role_name', 'created_at'])
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    const jobs = await ctx.db
      .selectFrom('platform_jobs')
      .select(['id', 'kind', 'status', 'created_at', 'started_at', 'finished_at', 'requested_by'])
      .where(sql<string>`payload->>'app_id'`, '=', app.id)
      .orderBy('id', 'desc')
      .limit(10)
      .execute();
    return c.json({
      app,
      current_deployment: current ? deploymentView(current) : null,
      database: db ?? null,
      jobs,
    });
  });

  r.patch('/:slug', async (c) => {
    const app = await loadMutableApp(c);
    const input = await body(c, updateAppSchema);
    if (!Object.keys(input).length) fail(400, 'invalid_input');
    // Changing which code is built (branch, directory, build recipe) decides what code receives the
    // app's secret env vars: with a stolen session cookie alone that would leak them, so it needs a
    // fresh passkey step-up like any other secret operation.
    const changesCode = CODE_SOURCE_FIELDS.some(
      (k) => input[k] !== undefined && input[k] !== (app as Record<string, unknown>)[k],
    );
    if (changesCode && !(await stepUpFresh(ctx, c))) fail(403, 'step_up_required');
    await ctx.db
      .updateTable('deployed_apps')
      .set({ ...input, updated_at: ctx.now() })
      .where('id', '=', app.id)
      .execute();
    const changes = Object.fromEntries(
      Object.entries(input).filter(([k, v]) => (app as Record<string, unknown>)[k] !== v),
    );
    await audit(ctx, c, 'app.update', { changes }, app.slug);
    return c.json({ ok: true });
  });

  // ---- deployments & logs ----

  r.get('/:slug/deployments', async (c) => {
    const app = await loadApp(c);
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 30) || 30));
    const before = c.req.query('before');
    let q = ctx.db
      .selectFrom('deployments')
      .select(DEPLOYMENT_COLUMNS)
      .where('app_id', '=', app.id)
      .orderBy('created_at', 'desc')
      .limit(limit);
    if (before) {
      const d = new Date(before);
      if (Number.isNaN(d.getTime())) fail(400, 'invalid_input');
      q = q.where('created_at', '<', d);
    }
    const rows = await q.execute();
    return c.json(rows.map((d) => ({ ...deploymentView(d), current: d.id === app.current_deployment_id })));
  });

  r.get('/:slug/deployments/:id/logs', async (c) => {
    const app = await loadApp(c);
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) fail(404, 'not_found');
    const dep = await ctx.db
      .selectFrom('deployments')
      .select(['id', 'status', 'finished_at'])
      .where('id', '=', id)
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    if (!dep) fail(404, 'not_found');
    const after = Math.max(-1, Number(c.req.query('after') ?? -1) || -1);
    const limit = Math.min(1000, Math.max(1, Number(c.req.query('limit') ?? 500) || 500));
    const lines = await ctx.db
      .selectFrom('deployment_logs')
      .select(['seq', 'at', 'stream', 'line'])
      .where('deployment_id', '=', id)
      .where('seq', '>', after)
      .orderBy('seq')
      .limit(limit)
      .execute();
    return c.json({
      status: dep.status,
      done: dep.finished_at !== null && lines.length < limit,
      lines: lines.map((l) => ({ ...l, line: redactLine(l.line) })),
      next_after: lines.length ? lines[lines.length - 1]!.seq : after,
    });
  });

  r.get('/:slug/runtime-logs', async (c) => {
    const app = await loadApp(c);
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') ?? 500) || 500));
    const raw = await guardRedis(ctx.redis, () => ctx.redis.lrange(appLogsKey(app.slug), -limit, -1));
    return c.json({ lines: raw.map(parseAppLogEntry) });
  });

  // ---- actions (enqueue jobs for the deployer) ----

  r.post('/:slug/deploy', async (c) => {
    const app = await loadMutableApp(c);
    const input = await body(c, z.object({ ref: z.string().trim().regex(REF_RE).optional() }));
    const payload: Record<string, unknown> = { app_id: app.id, reason: 'manual' };
    if (input.ref) payload.ref = input.ref;
    const job = await enqueueJob(ctx, 'deploy', payload, actorOf(c));
    await audit(ctx, c, 'app.deploy', { job: job.id, ref: input.ref ?? null }, app.slug);
    return c.json({ job_id: job.id }, 202);
  });

  r.post('/:slug/redeploy', async (c) => {
    const app = await loadMutableApp(c);
    const current = app.current_deployment_id
      ? await ctx.db
          .selectFrom('deployments')
          .select(['commit_sha'])
          .where('id', '=', app.current_deployment_id)
          .executeTakeFirst()
      : undefined;
    if (!current?.commit_sha) fail(409, 'no_current_deployment');
    const job = await enqueueJob(
      ctx,
      'deploy',
      { app_id: app.id, ref: current.commit_sha, reason: 'manual' },
      actorOf(c),
    );
    await audit(ctx, c, 'app.redeploy', { job: job.id, ref: current.commit_sha }, app.slug);
    return c.json({ job_id: job.id }, 202);
  });

  r.post('/:slug/rollback', async (c) => {
    const app = await loadMutableApp(c);
    const { deployment_id } = await body(c, z.object({ deployment_id: z.string().regex(UUID_RE) }));
    const dep = await ctx.db
      .selectFrom('deployments')
      .select(['id', 'status', 'commit_sha'])
      .where('id', '=', deployment_id)
      .where('app_id', '=', app.id)
      .executeTakeFirst();
    // Only a deployment that went live at some point can be rolled back to.
    if (!dep || !['live', 'superseded'].includes(dep.status)) fail(409, 'not_rollbackable');
    if (dep.id === app.current_deployment_id) fail(409, 'already_current');
    const job = await enqueueJob(ctx, 'rollback', { app_id: app.id, deployment_id: dep.id }, actorOf(c));
    await audit(ctx, c, 'app.rollback', { job: job.id, deployment: dep.id, sha: dep.commit_sha }, app.slug);
    return c.json({ job_id: job.id }, 202);
  });

  r.post('/:slug/restart', async (c) => {
    const app = await loadMutableApp(c);
    const job = await enqueueJob(ctx, 'restart_app', { app_id: app.id }, actorOf(c), { dedupeOnApp: true });
    await audit(ctx, c, 'app.restart', { job: job.id }, app.slug);
    return c.json({ job_id: job.id }, 202);
  });

  r.post('/:slug/delete', stepUp, async (c) => {
    const app = await loadApp(c);
    const input = await body(
      c,
      z.object({
        confirm_slug: z.string(),
        drop_database: z.boolean().default(false),
        confirm_drop: z.string().optional(),
      }),
    );
    if (input.confirm_slug !== app.slug) fail(400, 'confirmation_mismatch');
    if (input.drop_database && input.confirm_drop !== `DROP DATABASE ${app.slug}`)
      fail(400, 'confirmation_mismatch');
    const job = await enqueueJob(
      ctx,
      'delete_app',
      { app_id: app.id, drop_database: input.drop_database },
      actorOf(c),
      { dedupeOnApp: true },
    );
    await ctx.db
      .updateTable('deployed_apps')
      .set({ status: 'deleting', auto_deploy: false, updated_at: ctx.now() })
      .where('id', '=', app.id)
      .execute();
    await audit(ctx, c, 'app.delete', { job: job.id, drop_database: input.drop_database }, app.slug);
    return c.json({ job_id: job.id }, 202);
  });

  // ---- environment variables ----

  r.get('/:slug/env', async (c) => {
    const app = await loadApp(c);
    const rows = await ctx.db
      .selectFrom('app_env_vars')
      .select(['key', 'value_encrypted', 'is_secret', 'updated_at'])
      .where('app_id', '=', app.id)
      .orderBy('key')
      .execute();
    return c.json(
      rows.map((v) => ({
        key: v.key,
        is_secret: v.is_secret,
        // Non-secret values are shown; secret values only through /reveal (step-up).
        value: v.is_secret ? null : decrypt(ctx.ring, v.value_encrypted, envAad(app.id, v.key)),
        updated_at: v.updated_at,
      })),
    );
  });

  r.post('/:slug/env/:key/reveal', stepUp, async (c) => {
    const app = await loadApp(c);
    const key = c.req.param('key');
    if (!isValidEnvKey(key)) fail(404, 'not_found');
    const row = await ctx.db
      .selectFrom('app_env_vars')
      .select(['value_encrypted', 'is_secret'])
      .where('app_id', '=', app.id)
      .where('key', '=', key)
      .executeTakeFirst();
    if (!row) fail(404, 'not_found');
    const value = decrypt(ctx.ring, row.value_encrypted, envAad(app.id, key));
    await audit(ctx, c, 'env.reveal', { key }, app.slug);
    return c.json({ key, value });
  });

  /** Batch save: one transaction, one audit row, one (deduplicated) config deploy. */
  r.put('/:slug/env', async (c) => {
    const app = await loadMutableApp(c);
    const input = await body(c, envChangeSchema);
    const keys = [...input.set.map((s) => s.key), ...input.delete];
    if (!keys.length) fail(400, 'invalid_input');
    if (new Set(keys).size !== keys.length) fail(400, 'duplicate_key');
    const existing = await ctx.db
      .selectFrom('app_env_vars')
      .select(['key', 'is_secret'])
      .where('app_id', '=', app.id)
      .execute();
    const secretNow = new Map(existing.map((e) => [e.key, e.is_secret]));
    const touchesSecret =
      input.set.some((s) => s.is_secret || secretNow.get(s.key) === true) ||
      input.delete.some((k) => secretNow.get(k) === true);
    if (touchesSecret && !(await stepUpFresh(ctx, c))) fail(403, 'step_up_required');
    if (input.delete.some((k) => !secretNow.has(k))) fail(404, 'not_found');
    const after = new Set(secretNow.keys());
    for (const s of input.set) after.add(s.key);
    for (const k of input.delete) after.delete(k);
    if (after.size > MAX_ENV_VARS) fail(409, 'too_many_env_vars', { max: MAX_ENV_VARS });
    const now = ctx.now();
    await ctx.db.transaction().execute(async (trx) => {
      for (const s of input.set) {
        const value_encrypted = encrypt(ctx.ring, s.value, envAad(app.id, s.key));
        await trx
          .insertInto('app_env_vars')
          .values({ app_id: app.id, key: s.key, value_encrypted, is_secret: s.is_secret, updated_at: now })
          .onConflict((oc) =>
            oc
              .columns(['app_id', 'key'])
              .doUpdateSet({ value_encrypted, is_secret: s.is_secret, updated_at: now }),
          )
          .execute();
      }
      if (input.delete.length)
        await trx
          .deleteFrom('app_env_vars')
          .where('app_id', '=', app.id)
          .where('key', 'in', input.delete)
          .execute();
    });
    const job = await enqueueJob(ctx, 'deploy', { app_id: app.id, reason: 'config' }, actorOf(c), {
      dedupeOnApp: true,
    });
    await audit(
      ctx,
      c,
      'env.update',
      {
        set: input.set.map((s) => ({ key: s.key, is_secret: s.is_secret, created: !secretNow.has(s.key) })),
        deleted: input.delete,
        job: job.id,
      },
      app.slug,
    );
    return c.json({ ok: true, job_id: job.id, deduped: job.deduped });
  });

  return r;
}
