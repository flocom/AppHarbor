import { sql } from 'kysely';
import type { z } from 'zod';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { MAX_ENV_VARS } from '../../platform/shared/validation.js';
import { auditAs, type Actor, type ServiceCtx } from '../lib/actor.js';
import { enqueueJob, fail, UUID_RE } from '../lib/http.js';
import { redactLine } from '../lib/redact.js';
import { guardRedis } from '../lib/redis-guard.js';
import { appLogsKey, parseAppLogEntry } from '../lib/status.js';
import type { createAppSchema, envChangeSchema, updateAppSchema } from '../lib/validation.js';
import { appHostname, isValidEnvKey, isValidSlug } from '../lib/validation.js';
import { dnsViews, resolveAppDomain } from './cloudflare.js';

/**
 * Deployed apps: the single implementation behind the console routes (src/console/routes/apps.ts),
 * the MCP tools (src/mcp/tools/) and the MCP approvals executed by the console. Errors are thrown
 * with fail() (HTTPException carrying a JSON body): the console returns them as is, the MCP layer
 * turns them into tool errors.
 */

export type CreateAppInput = z.infer<typeof createAppSchema>;
export type UpdateAppInput = z.infer<typeof updateAppSchema>;
export type EnvChangeInput = z.infer<typeof envChangeSchema>;

export const envAad = (appId: string, key: string) => `env:${appId}:${key}`;

export const APP_COLUMNS = [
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

export const DEPLOYMENT_COLUMNS = [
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

/**
 * Changing which code is built (branch, directory, build recipe) decides what code receives the
 * app's secret env vars: it needs a fresh passkey confirmation like any other secret operation.
 */
export const CODE_SOURCE_FIELDS = ['branch', 'root_dir', 'build_mode', 'dockerfile_path'] as const;

export type AppRow = Awaited<ReturnType<typeof getApp>>;

/**
 * Which app a service call targets: its slug, or its slug AND the id it must still resolve to.
 * A slug can be reused once an app is deleted and its slug released (migration 0006): an action
 * decided for one app (an MCP approval) passes the id, so it can never land on a newer app that
 * took the same slug. Mismatch: 409 app_changed.
 */
export type AppRef = string | { slug: string; id: string };

const refSlug = (ref: AppRef) => (typeof ref === 'string' ? ref : ref.slug);

const APP_CHANGED_REASON =
  'The app this request was made for was deleted, or its slug now belongs to another app. Nothing was done.';

/** The live (not deleted) app with this slug: never a deleted or released row. */
export async function getApp(ctx: ServiceCtx, ref: AppRef) {
  const slug = refSlug(ref);
  if (!isValidSlug(slug)) fail(404, 'not_found');
  const app = await ctx.db
    .selectFrom('deployed_apps')
    .select(APP_COLUMNS)
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .where('released_at', 'is', null)
    .executeTakeFirst();
  if (typeof ref !== 'string' && app?.id !== ref.id) fail(409, 'app_changed', { reason: APP_CHANGED_REASON });
  if (!app) fail(404, 'not_found');
  return app;
}

/** Same, for state-changing actions: an app being deleted only accepts reads. */
export async function getMutableApp(ctx: ServiceCtx, ref: AppRef) {
  const app = await getApp(ctx, ref);
  if (app.status === 'deleting') fail(409, 'app_deleting');
  return app;
}

export async function listApps(ctx: ServiceCtx) {
  const rows = await ctx.db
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
    .where('a.released_at', 'is', null)
    .orderBy('a.name')
    .execute();
  const dns = await dnsViews(
    ctx,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({ ...r, dns: dns.get(r.id)! }));
}

// ---- deleted apps whose slug is still reserved ----

export const RESERVED_NOTE =
  'data kept: slug stays reserved until the data is purged (purge the deleted app data to free it)';

const DELETED_COLUMNS = [
  'id',
  'slug',
  'name',
  'hostname',
  'status',
  'deleted_at',
  'wants_database',
  'wants_redis',
] as const;

type DeletedRow = {
  id: string;
  slug: string;
  name: string;
  hostname: string;
  deleted_at: Date | null;
  wants_database: boolean;
  wants_redis: boolean;
};

/** Reservation details of deleted, unreleased apps (what holds the slug, can it be purged). */
async function deletedViews(ctx: ServiceCtx, rows: DeletedRow[]) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const dbs = await ctx.db
    .selectFrom('app_databases')
    .select(['app_id', 'db_name'])
    .where('app_id', 'in', ids)
    .execute();
  const jobs = await ctx.db
    .selectFrom('platform_jobs')
    .select(['id', 'status', 'result', 'finished_at', sql<string>`payload->>'app_id'`.as('app_id')])
    .where('kind', '=', 'delete_app')
    .where(sql<string>`payload->>'app_id'`, 'in', ids)
    .orderBy('id', 'desc')
    .execute();
  return rows.map((r) => {
    const mine = jobs.filter((j) => j.app_id === r.id);
    const active = mine.find((j) => j.status === 'queued' || j.status === 'running');
    const last = mine.find((j) => j.status === 'done' || j.status === 'failed');
    const res = (last?.result ?? {}) as Record<string, unknown>;
    const db = dbs.find((d) => d.app_id === r.id);
    const redisKeys = typeof res.redis_keys_kept === 'boolean' ? res.redis_keys_kept : null;
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      hostname: r.hostname,
      status: 'deleted' as const,
      deleted_at: r.deleted_at,
      slug_reserved: true as const,
      data_kept: {
        database: db?.db_name ?? null,
        // Unknown (null) for deletions recorded before slug release existed.
        redis_keys: redisKeys ?? (r.wants_redis ? null : false),
      },
      deletion_in_progress: !!active,
      last_delete_failed: last?.status === 'failed',
      purge_available: !active,
      note: active
        ? 'deletion in progress: the slug is released when it finishes, if no data is left'
        : RESERVED_NOTE,
    };
  });
}

/** Deleted apps whose slug and hostname are still reserved (their data was kept, or cleanup failed). */
export async function listDeletedApps(ctx: ServiceCtx) {
  const rows = await ctx.db
    .selectFrom('deployed_apps')
    .select(DELETED_COLUMNS)
    .where('deleted_at', 'is not', null)
    .where('released_at', 'is', null)
    .orderBy('deleted_at', 'desc')
    .execute();
  return deletedViews(ctx, rows);
}

/** The deleted app that still reserves this slug (at most one: partial unique index). */
export async function getDeletedApp(ctx: ServiceCtx, ref: AppRef) {
  const slug = refSlug(ref);
  if (!isValidSlug(slug)) fail(404, 'not_found');
  const row = await ctx.db
    .selectFrom('deployed_apps')
    .select(DELETED_COLUMNS)
    .where('slug', '=', slug)
    .where('deleted_at', 'is not', null)
    .where('released_at', 'is', null)
    .executeTakeFirst();
  if (typeof ref !== 'string' && row?.id !== ref.id) fail(409, 'app_changed', { reason: APP_CHANGED_REASON });
  if (!row) fail(404, 'not_found');
  return (await deletedViews(ctx, [row]))[0]!;
}

/**
 * Purge the data of a deleted app (database + role, Redis keys) through the deployer (same
 * delete_app job, with drop_database), which then releases the slug. Callers must have proved a
 * fresh passkey assertion (console step-up or MCP approval).
 */
export async function purgeDeletedApp(
  ctx: ServiceCtx,
  who: Actor,
  ref: AppRef,
  input: { confirm_slug: string },
) {
  const app = await getDeletedApp(ctx, ref);
  if (input.confirm_slug !== app.slug) fail(400, 'confirmation_mismatch');
  if (app.deletion_in_progress) fail(409, 'deletion_in_progress');
  const job = await enqueueJob(ctx, 'delete_app', { app_id: app.id, drop_database: true }, who.actor, {
    dedupeOnApp: true,
  });
  await auditAs(ctx, who, 'app.purge', { job: job.id }, app);
  return { job_id: job.id, app_id: app.id, slug: app.slug };
}

/** Why a slug / hostname cannot be taken: the holder, if it is an app (live or deleted). */
async function slugHolderReason(ctx: ServiceCtx, slug: string, hostname: string) {
  const holder = await ctx.db
    .selectFrom('deployed_apps')
    .select(DELETED_COLUMNS)
    .where('released_at', 'is', null)
    .where((eb) => eb.or([eb('slug', '=', slug), eb('hostname', '=', hostname)]))
    .executeTakeFirst();
  if (!holder) return {};
  if (!holder.deleted_at && holder.status !== 'deleting') return { held_by: 'app' };
  const view = holder.deleted_at ? (await deletedViews(ctx, [holder]))[0] : undefined;
  if (!view || view.deletion_in_progress)
    return {
      held_by: 'app_being_deleted',
      reason:
        'This slug belongs to an app being deleted. It is freed when the deletion finishes, if its data is dropped.',
    };
  return {
    held_by: 'deleted_app_data_kept',
    reason:
      'This slug is still reserved by a deleted app whose data (database / Redis keys) was kept. ' +
      'Purge that data to free the slug (console: Apps, Deleted apps, Purge data; MCP: purge_deleted_app).',
  };
}

export async function createApp(ctx: ServiceCtx, who: Actor, inputIn: CreateAppInput) {
  const { domain: requested, ...input } = inputIn;
  // PLATFORM_BASE_DOMAIN (wildcard mode, as before) or the apex of an enabled Cloudflare zone.
  const domain = await resolveAppDomain(ctx, requested);
  const hostname = appHostname(input.slug, domain);
  const appHostHost = ctx.env.PUBLIC_URL ? new URL(ctx.env.PUBLIC_URL).hostname.toLowerCase() : null;
  // Platform hostnames (console + MCP server under /mcp, app-host) can never be claimed by an app:
  // the proxy would route the platform's traffic (OAuth codes, bearer tokens) to the app.
  const platformHosts = [ctx.env.CONSOLE_HOSTNAME, appHostHost];
  if (platformHosts.includes(hostname)) fail(409, 'slug_taken');
  let id: string;
  try {
    const row = await ctx.db
      .insertInto('deployed_apps')
      .values({ ...input, hostname })
      .returning('id')
      .executeTakeFirstOrThrow();
    id = row.id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      fail(409, 'slug_taken', await slugHolderReason(ctx, input.slug, hostname));
    throw e;
  }
  const job = await enqueueJob(ctx, 'deploy', { app_id: id, reason: 'create' }, who.actor);
  await auditAs(
    ctx,
    who,
    'app.create',
    { id, repo: input.repo_full_name, branch: input.branch ?? 'main', hostname, job: job.id },
    { slug: input.slug, id },
  );
  return { id, slug: input.slug, hostname, job_id: job.id };
}

export async function appDetails(ctx: ServiceCtx, slug: AppRef) {
  const app = await getApp(ctx, slug);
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
  return {
    app,
    current_deployment: current ? deploymentView(current) : null,
    database: db ?? null,
    dns: (await dnsViews(ctx, [app.id])).get(app.id)!,
    jobs,
  };
}

/** True when the update changes a code-source field (see CODE_SOURCE_FIELDS). */
export function changesCodeSource(app: AppRow, input: UpdateAppInput): boolean {
  return CODE_SOURCE_FIELDS.some(
    (k) => input[k] !== undefined && input[k] !== (app as Record<string, unknown>)[k],
  );
}

/**
 * `confirmed`: the caller proved a fresh passkey assertion (console step-up, or an MCP approval
 * the owner confirmed). Without it a code-source change is refused (403 step_up_required).
 */
export async function updateApp(
  ctx: ServiceCtx,
  who: Actor,
  slug: AppRef,
  input: UpdateAppInput,
  opts: { confirmed: boolean },
) {
  const app = await getMutableApp(ctx, slug);
  if (!Object.keys(input).length) fail(400, 'invalid_input');
  if (changesCodeSource(app, input) && !opts.confirmed) fail(403, 'step_up_required');
  await ctx.db
    .updateTable('deployed_apps')
    .set({ ...input, updated_at: ctx.now() })
    .where('id', '=', app.id)
    .execute();
  const changes = Object.fromEntries(
    Object.entries(input).filter(([k, v]) => (app as Record<string, unknown>)[k] !== v),
  );
  await auditAs(ctx, who, 'app.update', { changes }, app);
  return { ok: true as const, changes };
}

/**
 * MCP: deploying a ref other than the app's branch, or than a commit this app already ran, is a
 * code-source change (a GitHub commit SHA can even come from a fork of the repository): it needs
 * the owner's approval like a branch change.
 */
export async function deployRefNeedsConfirmation(
  ctx: ServiceCtx,
  app: AppRow,
  ref: string,
): Promise<boolean> {
  if (ref === app.branch) return false;
  if (!/^[0-9a-f]{7,40}$/.test(ref)) return true;
  const known = await ctx.db
    .selectFrom('deployments')
    .select('id')
    .where('app_id', '=', app.id)
    .where('commit_sha', 'like', `${ref}%`)
    .where('status', 'in', ['live', 'superseded'])
    .executeTakeFirst();
  return !known;
}

// ---- deployments & logs ----

export async function listDeployments(
  ctx: ServiceCtx,
  slug: AppRef,
  opts: { limit?: number; before?: string } = {},
) {
  const app = await getApp(ctx, slug);
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 30) || 30));
  let q = ctx.db
    .selectFrom('deployments')
    .select(DEPLOYMENT_COLUMNS)
    .where('app_id', '=', app.id)
    .orderBy('created_at', 'desc')
    .limit(limit);
  if (opts.before) {
    const d = new Date(opts.before);
    if (Number.isNaN(d.getTime())) fail(400, 'invalid_input');
    q = q.where('created_at', '<', d);
  }
  const rows = await q.execute();
  return rows.map((d) => ({ ...deploymentView(d), current: d.id === app.current_deployment_id }));
}

export async function deploymentLogs(
  ctx: ServiceCtx,
  slug: AppRef,
  id: string,
  opts: { after?: number; limit?: number } = {},
) {
  const app = await getApp(ctx, slug);
  if (!UUID_RE.test(id)) fail(404, 'not_found');
  const dep = await ctx.db
    .selectFrom('deployments')
    .select(['id', 'status', 'finished_at'])
    .where('id', '=', id)
    .where('app_id', '=', app.id)
    .executeTakeFirst();
  if (!dep) fail(404, 'not_found');
  const after = Math.max(-1, Math.floor(opts.after ?? -1) || -1);
  const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? 500) || 500));
  const lines = await ctx.db
    .selectFrom('deployment_logs')
    .select(['seq', 'at', 'stream', 'line'])
    .where('deployment_id', '=', id)
    .where('seq', '>', after)
    .orderBy('seq')
    .limit(limit)
    .execute();
  return {
    status: dep.status,
    done: dep.finished_at !== null && lines.length < limit,
    lines: lines.map((l) => ({ ...l, line: redactLine(l.line) })),
    next_after: lines.length ? lines[lines.length - 1]!.seq : after,
  };
}

export async function runtimeLogs(ctx: ServiceCtx, slug: AppRef, limitIn?: number) {
  const app = await getApp(ctx, slug);
  const limit = Math.min(500, Math.max(1, Math.floor(limitIn ?? 500) || 500));
  const raw = await guardRedis(ctx.redis, () => ctx.redis.lrange(appLogsKey(app.slug), -limit, -1));
  return { lines: raw.map(parseAppLogEntry) };
}

// ---- actions (enqueue jobs for the deployer) ----

export async function deployApp(ctx: ServiceCtx, who: Actor, slug: AppRef, ref?: string) {
  const app = await getMutableApp(ctx, slug);
  const payload: Record<string, unknown> = { app_id: app.id, reason: 'manual' };
  if (ref) payload.ref = ref;
  const job = await enqueueJob(ctx, 'deploy', payload, who.actor);
  await auditAs(ctx, who, 'app.deploy', { job: job.id, ref: ref ?? null }, app);
  return { job_id: job.id };
}

export async function redeployApp(ctx: ServiceCtx, who: Actor, slug: AppRef) {
  const app = await getMutableApp(ctx, slug);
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
    who.actor,
  );
  await auditAs(ctx, who, 'app.redeploy', { job: job.id, ref: current.commit_sha }, app);
  return { job_id: job.id };
}

export async function rollbackApp(ctx: ServiceCtx, who: Actor, slug: AppRef, deploymentId: string) {
  const app = await getMutableApp(ctx, slug);
  if (!UUID_RE.test(deploymentId)) fail(400, 'invalid_input');
  const dep = await ctx.db
    .selectFrom('deployments')
    .select(['id', 'status', 'commit_sha'])
    .where('id', '=', deploymentId)
    .where('app_id', '=', app.id)
    .executeTakeFirst();
  // Only a deployment that went live at some point can be rolled back to.
  if (!dep || !['live', 'superseded'].includes(dep.status)) fail(409, 'not_rollbackable');
  if (dep.id === app.current_deployment_id) fail(409, 'already_current');
  const job = await enqueueJob(ctx, 'rollback', { app_id: app.id, deployment_id: dep.id }, who.actor);
  await auditAs(ctx, who, 'app.rollback', { job: job.id, deployment: dep.id, sha: dep.commit_sha }, app);
  return { job_id: job.id };
}

export async function restartApp(ctx: ServiceCtx, who: Actor, slug: AppRef) {
  const app = await getMutableApp(ctx, slug);
  const job = await enqueueJob(ctx, 'restart_app', { app_id: app.id }, who.actor, { dedupeOnApp: true });
  await auditAs(ctx, who, 'app.restart', { job: job.id }, app);
  return { job_id: job.id };
}

export interface DeleteAppInput {
  confirm_slug: string;
  drop_database: boolean;
  confirm_drop?: string | undefined;
}

/** Callers must have proved a fresh passkey assertion (console step-up or MCP approval). */
export async function deleteApp(ctx: ServiceCtx, who: Actor, slug: AppRef, input: DeleteAppInput) {
  const app = await getApp(ctx, slug);
  if (input.confirm_slug !== app.slug) fail(400, 'confirmation_mismatch');
  if (input.drop_database && input.confirm_drop !== `DROP DATABASE ${app.slug}`)
    fail(400, 'confirmation_mismatch');
  const job = await enqueueJob(
    ctx,
    'delete_app',
    { app_id: app.id, drop_database: input.drop_database },
    who.actor,
    { dedupeOnApp: true },
  );
  await ctx.db
    .updateTable('deployed_apps')
    .set({ status: 'deleting', auto_deploy: false, updated_at: ctx.now() })
    .where('id', '=', app.id)
    .execute();
  await auditAs(ctx, who, 'app.delete', { job: job.id, drop_database: input.drop_database }, app);
  return { job_id: job.id };
}

// ---- environment variables ----

/** Non-secret values are returned; secret values only through revealEnv. */
export async function listEnv(ctx: ServiceCtx, slug: AppRef) {
  const app = await getApp(ctx, slug);
  const rows = await ctx.db
    .selectFrom('app_env_vars')
    .select(['key', 'value_encrypted', 'is_secret', 'updated_at'])
    .where('app_id', '=', app.id)
    .orderBy('key')
    .execute();
  return rows.map((v) => ({
    key: v.key,
    is_secret: v.is_secret,
    value: v.is_secret ? null : decrypt(ctx.ring, v.value_encrypted, envAad(app.id, v.key)),
    updated_at: v.updated_at,
  }));
}

/** Callers must have proved a fresh passkey assertion (console step-up or MCP approval). */
export async function revealEnv(ctx: ServiceCtx, who: Actor, slug: AppRef, key: string) {
  const app = await getApp(ctx, slug);
  if (!isValidEnvKey(key)) fail(404, 'not_found');
  const row = await ctx.db
    .selectFrom('app_env_vars')
    .select(['value_encrypted', 'is_secret'])
    .where('app_id', '=', app.id)
    .where('key', '=', key)
    .executeTakeFirst();
  if (!row) fail(404, 'not_found');
  const value = decrypt(ctx.ring, row.value_encrypted, envAad(app.id, key));
  await auditAs(ctx, who, 'env.reveal', { key }, app);
  return { key, value, is_secret: row.is_secret };
}

/**
 * Variables that make the runtime (or the build) load or run other code, or reroute its traffic:
 * setting one is as powerful as reading every secret of the app (e.g.
 * NODE_OPTIONS=--import=data:..., BASH_ENV=$(...), HTTPS_PROXY=attacker). Through MCP they need
 * the owner's approval, like a secret.
 */
export const RUNTIME_ENV_KEYS: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'IFS',
  'PATH',
  'HOME',
  'TMPDIR',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PYTHONHOME',
  'PYTHONINSPECT',
  'PYTHONWARNINGS',
  'PYTHONBREAKPOINT',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'PERL5DB',
  'RUBYOPT',
  'RUBYLIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'JAVA_OPTS',
  'CLASSPATH',
  'DOTNET_STARTUP_HOOKS',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'GCONV_PATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'BUN_OPTIONS',
  'DENO_DIR',
]);
const RUNTIME_ENV_PREFIXES = ['LD_', 'DYLD_', 'GIT_', 'NPM_CONFIG_', 'YARN_', 'CORECLR_', 'DOTNET_'];

export function isRuntimeEnvKey(key: string): boolean {
  return RUNTIME_ENV_KEYS.has(key) || RUNTIME_ENV_PREFIXES.some((p) => key.startsWith(p));
}

/** True when the change sets a secret, overwrites a secret or deletes a secret. */
export async function envChangeTouchesSecret(
  ctx: ServiceCtx,
  appId: string,
  input: EnvChangeInput,
): Promise<boolean> {
  const existing = await ctx.db
    .selectFrom('app_env_vars')
    .select(['key', 'is_secret'])
    .where('app_id', '=', appId)
    .execute();
  const secretNow = new Map(existing.map((e) => [e.key, e.is_secret]));
  return (
    input.set.some((s) => s.is_secret || secretNow.get(s.key) === true) ||
    input.delete.some((k) => secretNow.get(k) === true)
  );
}

/**
 * Batch save: one transaction, one audit row, one (deduplicated) config deploy. Touching a
 * secret requires `confirmed` (fresh passkey assertion), otherwise 403 step_up_required.
 */
export async function changeEnv(
  ctx: ServiceCtx,
  who: Actor,
  slug: AppRef,
  input: EnvChangeInput,
  opts: { confirmed: boolean },
) {
  const app = await getMutableApp(ctx, slug);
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
  if (touchesSecret && !opts.confirmed) fail(403, 'step_up_required');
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
  const job = await enqueueJob(ctx, 'deploy', { app_id: app.id, reason: 'config' }, who.actor, {
    dedupeOnApp: true,
  });
  await auditAs(
    ctx,
    who,
    'env.update',
    {
      set: input.set.map((s) => ({ key: s.key, is_secret: s.is_secret, created: !secretNow.has(s.key) })),
      deleted: input.delete,
      job: job.id,
    },
    app,
  );
  return { ok: true as const, job_id: job.id, deduped: job.deduped };
}
