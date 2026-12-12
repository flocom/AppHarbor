/**
 * Slug reuse after a deletion (migration 0006): console + MCP server + deployer (in-memory runtime)
 * on the real test PostgreSQL / Redis.
 *
 * - A deletion that drops the data releases the slug once nothing named after it is left; a new
 *   app can then take the same slug (and hostname), with nothing inherited from the old one.
 * - A deletion that keeps the data keeps the slug reserved until the data is purged (console:
 *   passkey step-up; MCP: owner approval).
 * - Nothing decided for the old app (a replayed delete job, a pending approval) can reach the new one.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../../src/console/lib/session.js';
import * as apps from '../../src/console/services/apps.js';
import { setGithubToken } from '../../src/console/services/settings.js';
import { logger } from '../../src/lib/logger.js';
import { Deployer } from '../../src/platform/deployer/deployer.js';
import type { PgProvisioner, RedisProvisioner } from '../../src/platform/deployer/provision.js';
import { enqueueJob } from '../../src/platform/shared/index.js';
import { FakeGithub, FakeProxy, FakeRuntime } from '../helpers/fake-runtime.js';
import { GH_TOKEN, RESOURCE, setupMcp } from './mcp/setup.js';

type S = Awaited<ReturnType<typeof setupMcp>>;
let s: S;
let rt: FakeRuntime;
let proxy: FakeProxy;
let gh: FakeGithub;
let d: Deployer;
let client: Client;

/** In-memory data services that record what exists, named after the slug like the real ones. */
class FakePg implements PgProvisioner {
  databases = new Set<string>();
  ensured: string[] = [];
  async ensure(appId: string, slug: string) {
    this.ensured.push(appId);
    this.databases.add(slug);
    await s.console.ctx.db
      .insertInto('app_databases')
      .values({
        app_id: appId,
        db_name: `app_${slug.replace(/-/g, '_')}`,
        role_name: `app_${slug.replace(/-/g, '_')}`,
        password_encrypted: `pw-${appId}`,
      })
      .onConflict((oc) => oc.column('app_id').doNothing())
      .execute();
    return { url: `postgres://app_${slug}:pw-${appId}@pg:5432/app_${slug}` };
  }
  async drop(appId: string, slug: string) {
    this.databases.delete(slug);
    await s.console.ctx.db.deleteFrom('app_databases').where('app_id', '=', appId).execute();
  }
  async exists(slug: string) {
    return this.databases.has(slug);
  }
  async audit() {
    return [];
  }
  async close() {}
}

class FakeRedisAcl implements RedisProvisioner {
  keys = new Set<string>();
  async ensure(appId: string, slug: string) {
    await s.console.ctx.db
      .insertInto('app_redis_users')
      .values({ app_id: appId, username: `app_${slug}`, password_encrypted: `pw-${appId}` })
      .onConflict((oc) => oc.column('app_id').doNothing())
      .execute();
    return { url: `redis://app_${slug}:pw@redis:6379/0`, prefix: `app:${slug}:` };
  }
  async remove(appId: string, slug: string, deleteKeys: boolean) {
    if (deleteKeys) this.keys.delete(slug);
    await s.console.ctx.db.deleteFrom('app_redis_users').where('app_id', '=', appId).execute();
  }
  async hasKeys(slug: string) {
    return this.keys.has(slug);
  }
  async reapplyAll() {}
  async close() {}
}

let fakePg: FakePg;
let fakeAcl: FakeRedisAcl;

const files = () => ({
  Dockerfile: 'FROM node:22-bookworm-slim\nCOPY . .\nCMD ["node","server.js"]\n',
  'server.js': 'require("http").createServer((q,s)=>s.end("ok")).listen(process.env.PORT)',
  BEHAVIOUR: 'BEHAVIOUR=healthy',
});

async function newDeployer() {
  return new Deployer({
    db: s.console.ctx.db,
    redis: s.console.ctx.redis,
    ring: s.console.ctx.ring,
    runtime: rt,
    proxy,
    github: gh,
    pg: fakePg,
    redisAcl: fakeAcl,
    prober: rt.prober(),
    log: logger,
    config: {
      version: 'test',
      pollSeconds: 3600,
      buildTimeoutMs: 10_000,
      buildConcurrency: 1,
      jobConcurrency: 2,
      healthTimeoutMs: 1500,
      healthIntervalMs: 50,
      jobPollMs: 50,
      drainMs: 0,
      stopGraceSeconds: 1,
      keepImages: 3,
      maxTarballBytes: 10 << 20,
      maxSourceBytes: 10 << 20,
      workDir: await mkdtemp(join(tmpdir(), 'slug-reuse-work-')),
      nodeImage: 'node:22-bookworm-slim',
      appsCgroupParent: '',
      buildCgroupParent: '',
      pidsLimit: 256,
      tmpfsMb: 64,
      logsIntervalMs: 0,
      logsLines: 100,
      networkPool: '10.214.0.0/16',
      networkPrefix: 26,
      memBudgetMb: 4096,
      selfContainer: null,
    },
  });
}

const db = () => s.console.ctx.db;

/** Claim and run jobs until the queue is empty. */
async function drain() {
  for (let i = 0; i < 400; i++) {
    await d.claimJobs();
    const q = await db()
      .selectFrom('platform_jobs')
      .select('id')
      .where('status', 'in', ['queued', 'running'])
      .execute();
    if (!q.length && d.busy === 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('jobs did not finish');
}

const row = (id: string) =>
  db().selectFrom('deployed_apps').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const lastJob = (kind: 'delete_app' | 'deploy') =>
  db()
    .selectFrom('platform_jobs')
    .selectAll()
    .where('kind', '=', kind)
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow();

async function stepUp() {
  const o = await s.owner.post('/api/auth/stepup/options');
  const v = await s.owner.post('/api/auth/stepup/verify', { response: s.key.authenticate(o.json as never) });
  expect(v.status).toBe(200);
}
/** Forget the owner's last passkey assertion (as if the 5-minute window had passed). */
async function staleStepUp() {
  await s.console.ctx.redis.del(`console:stepup:${hashToken(s.owner.cookie.split('=')[1]!)}`);
}

/** Create through the console API and deploy it (live, data provisioned when asked). */
async function createLive(slug: string, opts: { wants_database?: boolean; wants_redis?: boolean } = {}) {
  gh.push(`octo/${slug}`, 'main', files());
  const r = await s.owner.post('/api/apps', { name: slug, slug, repo_full_name: `octo/${slug}`, ...opts });
  expect(r.status).toBe(201);
  await drain();
  const app = await row(r.json.id as string);
  expect(app.status).toBe('live');
  return app;
}

async function consoleDelete(slug: string, drop: boolean) {
  await stepUp();
  const r = await s.owner.post(`/api/apps/${slug}/delete`, {
    confirm_slug: slug,
    drop_database: drop,
    ...(drop ? { confirm_drop: `DROP DATABASE ${slug}` } : {}),
  });
  expect(r.status).toBe(202);
  await drain();
}

type ToolOut = { structuredContent?: Record<string, unknown>; isError?: boolean; content?: unknown };
const call = async (name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolOut;

async function approveInConsole(id: string) {
  const o = await s.owner.post(`/api/approvals/${id}/options`);
  expect(o.status).toBe(200);
  return s.owner.post(`/api/approvals/${id}/approve`, { response: s.key.authenticate(o.json as never) });
}

beforeAll(async () => {
  s = await setupMcp();
  await setGithubToken(s.console.ctx, { actor: 'cli', ip: null, log: logger }, GH_TOKEN);
  rt = new FakeRuntime();
  proxy = new FakeProxy();
  gh = new FakeGithub();
  fakePg = new FakePg();
  fakeAcl = new FakeRedisAcl();
  d = await newDeployer();
  const { access } = await s.connect();
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: s.mcp.fetch,
    requestInit: { headers: { authorization: `Bearer ${access}` } },
  });
  client = new Client({ name: 'vitest', version: '1.0.0' });
  await client.connect(transport);
});

afterAll(async () => {
  await client?.close();
  await s?.close();
});

describe('delete with the data dropped: the slug is released and can be reused', () => {
  let old: Awaited<ReturnType<typeof row>>;
  let fresh: Awaited<ReturnType<typeof row>>;

  it('releases the slug once nothing named after it is left', async () => {
    old = await createLive('blog', { wants_database: true, wants_redis: true });
    fakeAcl.keys.add('blog'); // the app wrote Redis keys
    await s.console.ctx.redis.rpush('applogs:blog', 'old runtime line');
    // A secret of the old app: the new one must not inherit it.
    await stepUp();
    const env = await s.owner.put('/api/apps/blog/env', {
      set: [{ key: 'OLD_SECRET', value: 'old-secret-value-123', is_secret: true }],
      delete: [],
    });
    expect(env.status).toBe(200);
    await drain();

    await consoleDelete('blog', true);
    const gone = await row(old.id);
    expect(gone.deleted_at).not.toBeNull();
    expect(gone.released_at).not.toBeNull();
    expect(fakePg.databases.has('blog')).toBe(false);
    expect(fakeAcl.keys.has('blog')).toBe(false);
    expect((await rt.listAppContainers()).some((c) => c.slug === 'blog')).toBe(false);
    const job = await lastJob('delete_app');
    expect(job.status).toBe('done');
    expect(job.result).toMatchObject({
      deleted: true,
      database_dropped: true,
      slug_released: true,
      note: expect.stringContaining('slug blog released'),
    });
    // Neither in the live list nor in the deleted (reserved) list.
    expect(((await s.owner.get('/api/apps')).json as { slug: string }[]).map((a) => a.slug)).not.toContain(
      'blog',
    );
    expect((await s.owner.get('/api/apps?deleted=1')).json).toEqual([]);
    expect((await s.owner.get('/api/apps/blog')).status).toBe(404);
  });

  it('creates a new app with the same slug through the console, with nothing inherited', async () => {
    fresh = await createLive('blog', { wants_database: true, wants_redis: true });
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.hostname).toBe(old.hostname);
    const view = await s.owner.get('/api/apps/blog');
    expect(view.json.app).toMatchObject({ id: fresh.id, status: 'live' });
    // Deployments, env vars, runtime logs of the old app stay with the old id.
    const deps = await s.owner.get('/api/apps/blog/deployments');
    const depIds = (deps.json as unknown as { items?: { id: string }[] }).items ?? (deps.json as never);
    const oldDeps = await db().selectFrom('deployments').select('id').where('app_id', '=', old.id).execute();
    expect(oldDeps.length).toBeGreaterThan(0);
    for (const o of oldDeps) expect(JSON.stringify(depIds)).not.toContain(o.id);
    expect((await s.owner.get('/api/apps/blog/env')).json).toEqual([]);
    expect((await s.owner.get('/api/apps/blog/runtime-logs')).json).not.toContain('old runtime line');
    // Fresh credentials: provisioned again, for the new id only.
    expect(fakePg.ensured.filter((x) => x === fresh.id)).toHaveLength(1);
    const dbRows = await db().selectFrom('app_databases').select('app_id').execute();
    expect(dbRows.map((r) => r.app_id)).toEqual([fresh.id]);
    const spec = [...rt.containers.values()].find((c) => c.spec.labels['appharbor.app'] === 'blog')?.spec;
    expect(JSON.stringify(spec?.env ?? {})).not.toContain('old-secret-value-123');
    expect(JSON.stringify(spec?.env ?? {})).toContain(`pw-${fresh.id}`);
    // Audit rows carry the id of the app instance they are about.
    const audit = await s.owner.get(`/api/audit?app_id=${fresh.id}`);
    const actions = (audit.json as unknown as { action: string }[]).map((a) => a.action);
    expect(actions).toContain('app.create');
    expect(actions).not.toContain('app.delete');
    const oldAudit = await s.owner.get(`/api/audit?app_id=${old.id}`);
    expect((oldAudit.json as unknown as { action: string }[]).map((a) => a.action)).toContain('app.delete');
  });

  it('a replayed delete job of the released app touches nothing of the new app', async () => {
    await enqueueJob(db(), 'delete_app', { app_id: old.id, drop_database: true }, 'replay@test');
    await drain();
    const job = await lastJob('delete_app');
    expect(job.status).toBe('failed');
    expect(JSON.stringify(job.result)).toMatch(/refused/);
    const now = await row(fresh.id);
    expect(now.status).toBe('live');
    expect(now.deleted_at).toBeNull();
    expect(fakePg.databases.has('blog')).toBe(true);
    expect((await rt.listAppContainers()).some((c) => c.slug === 'blog' && c.state === 'running')).toBe(true);
    expect(proxy.text).toContain('blog.apps.example.com');
    expect(
      await db().selectFrom('app_redis_users').select('app_id').where('app_id', '=', fresh.id).execute(),
    ).toHaveLength(1);
  });

  it('every slug lookup resolves to the live app, never the released row', async () => {
    expect((await apps.getApp(s.console.ctx as never, 'blog')).id).toBe(fresh.id);
    await expect(apps.getApp(s.console.ctx as never, { slug: 'blog', id: old.id })).rejects.toMatchObject({
      status: 409,
    });
    await expect(apps.getDeletedApp(s.console.ctx as never, 'blog')).rejects.toMatchObject({ status: 404 });
    const listed = (await s.owner.get('/api/apps')).json as { slug: string; id: string }[];
    expect(listed.filter((a) => a.slug === 'blog').map((a) => a.id)).toEqual([fresh.id]);
    const got = await call('get_app', { slug: 'blog' });
    expect(JSON.stringify(got.structuredContent)).toContain(fresh.id);
    expect(JSON.stringify(got.structuredContent)).not.toContain(old.id);
  });
});

describe('delete keeping the data: the slug stays reserved until purged', () => {
  let kept: Awaited<ReturnType<typeof row>>;

  it('reports the reservation in the job result and the deleted list', async () => {
    kept = await createLive('notes', { wants_database: true, wants_redis: true });
    fakeAcl.keys.add('notes');
    await consoleDelete('notes', false);
    const r = await row(kept.id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.released_at).toBeNull();
    const job = await lastJob('delete_app');
    expect(job.result).toMatchObject({
      deleted: true,
      database_dropped: false,
      database_kept: 'app_notes',
      redis_keys_kept: true,
      slug_released: false,
      reserved_by: expect.arrayContaining(['database', 'redis_keys']),
      note: expect.stringContaining('data kept: slug notes stays reserved until the data is purged'),
    });
    // Default list is clean; the deleted list shows it.
    expect(((await s.owner.get('/api/apps')).json as { slug: string }[]).map((a) => a.slug)).not.toContain(
      'notes',
    );
    const deleted = (await s.owner.get('/api/apps?deleted=1')).json as unknown as Record<string, unknown>[];
    expect(deleted).toEqual([
      expect.objectContaining({
        id: kept.id,
        slug: 'notes',
        status: 'deleted',
        slug_reserved: true,
        data_kept: { database: 'app_notes', redis_keys: true },
        purge_available: true,
        note: expect.stringContaining('data kept'),
      }),
    ]);
  });

  it('refuses to create the slug with an explanation pointing to the purge', async () => {
    const r = await s.owner.post('/api/apps', { name: 'n2', slug: 'notes', repo_full_name: 'octo/notes' });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({
      error: 'slug_taken',
      held_by: 'deleted_app_data_kept',
      reason: expect.stringMatching(/Purge that data to free the slug.*purge_deleted_app/),
    });
    // A live app holding the slug says so too.
    const live = await s.owner.post('/api/apps', { name: 'b2', slug: 'blog', repo_full_name: 'octo/blog' });
    expect(live.json).toMatchObject({ error: 'slug_taken', held_by: 'app' });
  });

  it('purge needs a passkey step-up and an exact confirmation', async () => {
    await staleStepUp();
    const r = await s.owner.post('/api/apps/notes/purge', { confirm_slug: 'notes' });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('step_up_required');
    await stepUp();
    expect((await s.owner.post('/api/apps/notes/purge', { confirm_slug: 'nope' })).status).toBe(400);
    expect((await s.owner.post('/api/apps/blog/purge', { confirm_slug: 'blog' })).status).toBe(404); // live app
    expect((await s.owner.post('/api/apps/zzz-none/purge', { confirm_slug: 'zzz-none' })).status).toBe(404);
    expect(
      await db().selectFrom('platform_jobs').select('id').where('status', '=', 'queued').execute(),
    ).toEqual([]);
  });

  it('purges the data, releases the slug, then the slug can be created again', async () => {
    await stepUp();
    const r = await s.owner.post('/api/apps/notes/purge', { confirm_slug: 'notes' });
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ app_id: kept.id, slug: 'notes' });
    await drain();
    expect(fakePg.databases.has('notes')).toBe(false);
    expect(fakeAcl.keys.has('notes')).toBe(false);
    expect((await row(kept.id)).released_at).not.toBeNull();
    expect((await lastJob('delete_app')).result).toMatchObject({
      slug_released: true,
      database_dropped: true,
    });
    expect((await s.owner.get('/api/apps?deleted=1')).json).toEqual([]);
    const audit = await db()
      .selectFrom('audit_log')
      .select('details')
      .where('action', '=', 'app.purge')
      .execute();
    expect(audit[0]!.details).toMatchObject({ app_id: kept.id });
    // Purging a released app is refused.
    await stepUp();
    expect((await s.owner.post('/api/apps/notes/purge', { confirm_slug: 'notes' })).status).toBe(404);
    const again = await createLive('notes');
    expect(again.id).not.toBe(kept.id);
  });
});

describe('MCP', () => {
  it('lists deleted apps only on request; get_app shows the reservation', async () => {
    const a = await createLive('kept-mcp', { wants_database: true });
    const req = await call('delete_app', { slug: 'kept-mcp', drop_database: false });
    expect(req.structuredContent).toMatchObject({ status: 'approval_required' });
    expect((await approveInConsole(req.structuredContent!.approval_id as string)).json.status).toBe(
      'executed',
    );
    await drain();
    const live = await call('list_apps');
    expect(JSON.stringify(live.structuredContent)).not.toContain('kept-mcp');
    const deleted = await call('list_apps', { deleted: true });
    expect(deleted.structuredContent).toMatchObject({
      deleted_apps: [expect.objectContaining({ slug: 'kept-mcp', id: a.id, purge_available: true })],
    });
    const got = await call('get_app', { slug: 'kept-mcp' });
    expect(got.structuredContent).toMatchObject({
      deleted_app: expect.objectContaining({ slug: 'kept-mcp', slug_reserved: true }),
    });
    const create = await call('create_app', { name: 'x', slug: 'kept-mcp', repo_full_name: 'octo/kept-mcp' });
    expect(create.isError).toBe(true);
    expect(JSON.stringify(create)).toMatch(/purge_deleted_app/);
  });

  it('purge_deleted_app needs owner approval, then frees the slug for create_app', async () => {
    const before = await row(
      (
        await db()
          .selectFrom('deployed_apps')
          .select('id')
          .where('slug', '=', 'kept-mcp')
          .executeTakeFirstOrThrow()
      ).id,
    );
    expect((await call('purge_deleted_app', { slug: 'blog' })).isError).toBe(true); // live, not deleted
    const req = await call('purge_deleted_app', { slug: 'kept-mcp' });
    expect(req.structuredContent).toMatchObject({ status: 'approval_required' });
    // Nothing happens before the approval.
    expect(
      await db().selectFrom('platform_jobs').select('id').where('status', '=', 'queued').execute(),
    ).toEqual([]);
    const ok = await approveInConsole(req.structuredContent!.approval_id as string);
    expect(ok.json.status).toBe('executed');
    await drain();
    expect((await row(before.id)).released_at).not.toBeNull();
    expect(fakePg.databases.has('kept-mcp')).toBe(false);
    gh.push('octo/kept-mcp', 'main', files());
    const created = await call('create_app', {
      name: 'again',
      slug: 'kept-mcp',
      repo_full_name: 'octo/kept-mcp',
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent!.id).not.toBe(before.id);
    await drain();
  });

  it('delete_app with drop releases the slug; create_app reuses it', async () => {
    const a = await createLive('mcp-drop', { wants_database: true });
    const req = await call('delete_app', { slug: 'mcp-drop', drop_database: true });
    expect((await approveInConsole(req.structuredContent!.approval_id as string)).json.status).toBe(
      'executed',
    );
    await drain();
    expect((await row(a.id)).released_at).not.toBeNull();
    const created = await call('create_app', {
      name: 'n',
      slug: 'mcp-drop',
      repo_full_name: 'octo/mcp-drop',
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent!.id).not.toBe(a.id);
    await drain();
  });

  it('an approval made for the old app fails after the slug is reused, and the new app is untouched', async () => {
    const old = await createLive('stale', { wants_database: true });
    // Pending approvals: delete the app, change a secret.
    const delReq = await call('delete_app', { slug: 'stale', drop_database: true });
    const envReq = await call('change_env_vars', {
      slug: 'stale',
      change: { set: [{ key: 'TOKEN', value: 'secret-for-old-app', is_secret: true }], delete: [] },
    });
    const stored = await db()
      .selectFrom('mcp_approvals')
      .select(['app_id', 'app_slug'])
      .where('id', '=', delReq.structuredContent!.approval_id as string)
      .executeTakeFirstOrThrow();
    expect(stored).toEqual({ app_id: old.id, app_slug: 'stale' });
    // Meanwhile the owner deletes it (data dropped) in the console and creates a new "stale".
    await consoleDelete('stale', true);
    const fresh = await createLive('stale', { wants_database: true });

    for (const req of [delReq, envReq]) {
      const r = await approveInConsole(req.structuredContent!.approval_id as string);
      expect(r.json).toMatchObject({ status: 'failed', result: { error: 'app_changed', http_status: 409 } });
    }
    const res = await call('get_approval_result', { approval_id: delReq.structuredContent!.approval_id });
    expect(JSON.stringify(res.structuredContent)).toContain('app_changed');
    const now = await row(fresh.id);
    expect(now.status).toBe('live');
    expect(now.deleted_at).toBeNull();
    expect(
      await db().selectFrom('app_env_vars').select('key').where('app_id', '=', fresh.id).execute(),
    ).toEqual([]);
    expect(
      await db()
        .selectFrom('platform_jobs')
        .select('id')
        .where('kind', '=', 'delete_app')
        .where('status', '=', 'queued')
        .execute(),
    ).toEqual([]);
  });

  it('an approval with no app id (made before this version) cannot run', async () => {
    const req = await call('delete_app', { slug: 'stale', drop_database: false });
    const id = req.structuredContent!.approval_id as string;
    await db().updateTable('mcp_approvals').set({ app_id: null }).where('id', '=', id).execute();
    const r = await approveInConsole(id);
    expect(r.json).toMatchObject({ status: 'failed', result: { error: 'app_changed' } });
    const app = await db()
      .selectFrom('deployed_apps')
      .select('status')
      .where('slug', '=', 'stale')
      .where('released_at', 'is', null)
      .executeTakeFirstOrThrow();
    expect(app.status).toBe('live');
  });
});
