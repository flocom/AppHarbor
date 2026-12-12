/**
 * Deploy state machine against a real PostgreSQL / Redis, with an in-memory container runtime,
 * proxy and GitHub (test/helpers/fake-runtime.ts). The real Docker path is covered by
 * test/e2e/deployer-e2e.sh.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type DB } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { keyRingFrom } from '../../src/lib/crypto.js';
import { logger } from '../../src/lib/logger.js';
import { createRedis, type Redis } from '../../src/lib/redis.js';
import { Deployer, type DeployerConfig } from '../../src/platform/deployer/deployer.js';
import { GithubError } from '../../src/platform/deployer/github.js';
import { PostgresProvisioner, RedisAclProvisioner } from '../../src/platform/deployer/provision.js';
import {
  encryptEnvValue,
  putSetting,
  readAppLogs,
  readDeployerStatus,
  enqueueJob,
} from '../../src/platform/shared/index.js';
import { FakeGithub, FakeProxy, FakeRuntime } from '../helpers/fake-runtime.js';

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://apphost:apphost@127.0.0.1:55432/apphost_test';
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/0';
const TOKEN = `github_pat_${'X'.repeat(40)}`;
const SECRET = 'shpss_super-secret-value-123';

let db: DB;
let pool: pg.Pool;
let redis: Redis;
const ring = keyRingFrom(`k1:${randomBytes(32).toString('base64')}`);
let rt: FakeRuntime;
let proxy: FakeProxy;
let gh: FakeGithub;
let d: Deployer;

async function config(): Promise<DeployerConfig> {
  return {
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
    workDir: await mkdtemp(join(tmpdir(), 'deployer-work-')),
    nodeImage: 'node:22-bookworm-slim',
    appsCgroupParent: '',
    buildCgroupParent: '',
    pidsLimit: 256,
    tmpfsMb: 64,
    logsIntervalMs: 0,
    logsLines: 100,
    networkPool: '10.213.0.0/16',
    networkPrefix: 26,
    memBudgetMb: 1024,
    selfContainer: null,
  };
}

async function newDeployer(extra: Partial<ConstructorParameters<typeof Deployer>[0]> = {}) {
  return new Deployer({
    db,
    redis,
    ring,
    runtime: rt,
    proxy,
    github: gh,
    pg: null,
    redisAcl: null,
    prober: rt.prober(),
    log: logger,
    config: await config(),
    ...extra,
  });
}

/** Claim and run jobs until the queue is empty. */
async function drain(dep = d) {
  for (let i = 0; i < 400; i++) {
    await dep.claimJobs();
    const q = await db
      .selectFrom('platform_jobs')
      .select('id')
      .where('status', 'in', ['queued', 'running'])
      .execute();
    if (!q.length && dep.busy === 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('jobs did not finish');
}

async function addApp(
  slug: string,
  opts: Partial<{ memory_mb: number; wants_database: boolean; wants_redis: boolean }> = {},
) {
  return db
    .insertInto('deployed_apps')
    .values({
      slug,
      name: slug,
      repo_full_name: `acme/${slug}`,
      hostname: `${slug}.apps.test`,
      memory_mb: opts.memory_mb ?? 256,
      wants_database: opts.wants_database ?? false,
      wants_redis: opts.wants_redis ?? false,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

const files = (behaviour = 'healthy', extra: Record<string, string> = {}) => ({
  Dockerfile: 'FROM node:22-bookworm-slim\nCOPY . .\nCMD ["node","server.js"]\n',
  'server.js': 'require("http").createServer((q,s)=>s.end("ok")).listen(process.env.PORT)',
  BEHAVIOUR: `BEHAVIOUR=${behaviour}`,
  ...extra,
});

const app = (id: string) =>
  db.selectFrom('deployed_apps').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const deployments = (id: string) =>
  db
    .selectFrom('deployments')
    .selectAll()
    .where('app_id', '=', id)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
const logsOf = async (depId: string) =>
  (
    await db
      .selectFrom('deployment_logs')
      .select('line')
      .where('deployment_id', '=', depId)
      .orderBy('seq')
      .execute()
  ).map((r) => r.line);

beforeAll(async () => {
  ({ db, pool } = createDb(DATABASE_URL, 4));
  await sql`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`.execute(db);
  await migrate(pool, resolve('migrations'));
  redis = createRedis(REDIS_URL);
  await redis.flushdb();
  rt = new FakeRuntime();
  proxy = new FakeProxy();
  gh = new FakeGithub();
  d = await newDeployer();
});

afterAll(async () => {
  redis.disconnect();
  await db.destroy();
});

describe('deployer state machine', () => {
  let a: Awaited<ReturnType<typeof addApp>>;
  let firstDep: string;

  it('reports a missing GitHub token', async () => {
    a = await addApp('shop-a');
    const r = await d.pollRepos();
    expect(r).toMatchObject({ skipped: 'missing_token' });
    expect(d.status.github.state).toBe('missing_token');
  });

  it('deploys a new app from its branch head (auto deploy)', async () => {
    await putSetting(db, ring, 'github_token', TOKEN, 'test');
    await db
      .insertInto('app_env_vars')
      .values([
        {
          app_id: a.id,
          key: 'SHOPIFY_API_SECRET',
          value_encrypted: encryptEnvValue(ring, a.id, 'SHOPIFY_API_SECRET', SECRET),
          is_secret: true,
        },
        {
          app_id: a.id,
          key: 'PORT',
          value_encrypted: encryptEnvValue(ring, a.id, 'PORT', '1'),
          is_secret: false,
        },
      ])
      .execute();
    rt.buildEcho = [`echo token=${TOKEN} secret=${SECRET}`];
    const sha = gh.push('acme/shop-a', 'main', files());
    expect((await d.pollRepos()).triggered).toBe(1);
    expect(gh.tokens.at(-1)).toBe(TOKEN);
    await drain();
    const fresh = await app(a.id);
    expect(fresh.status).toBe('live');
    expect(fresh.last_seen_sha).toBe(sha);
    const [dep] = await deployments(a.id);
    expect(dep).toMatchObject({
      status: 'live',
      trigger: 'auto',
      commit_sha: sha,
      image_ref: `appharbor-app/shop-a:${sha.slice(0, 12)}`,
    });
    firstDep = dep!.id;
    expect(fresh.current_deployment_id).toBe(dep!.id);
    const cs = await rt.listAppContainers();
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({
      name: 'appharbor-app-shop-a-blue',
      state: 'running',
      deploymentId: dep!.id,
    });
    const spec = [...rt.containers.values()][0]!.spec;
    expect(spec.env).toMatchObject({
      PORT: '3000',
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      SHOPIFY_APP_URL: 'https://shop-a.apps.test',
      SHOPIFY_API_SECRET: SECRET,
    });
    expect(spec.user).toBe('10001:10001');
    expect(spec.readOnlyRootfs).toBe(true);
    expect(spec.network).toBe('appnet-shop-a');
    expect(proxy.text).toContain(
      'http://shop-a.apps.test:8080 {\n\timport appharbor_app appharbor-app-shop-a-blue:3000',
    );
    expect(rt.networks.get('appnet-shop-a')!.members.has('proxy-id')).toBe(true);
    expect(rt.networks.get('appnet-shop-a')!.members.has('pg-id')).toBe(false); // no database wanted
    // Logs: streamed, with every secret redacted.
    const lines = await logsOf(dep!.id);
    expect(lines.some((l) => l.includes('built in'))).toBe(true);
    expect(lines.some((l) => l.includes('ignored reserved or invalid variables: PORT'))).toBe(true);
    const all = lines.join('\n');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(TOKEN);
    expect(all).toContain('[redacted]');
    const job = await db
      .selectFrom('platform_jobs')
      .selectAll()
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(job).toMatchObject({ kind: 'deploy', status: 'done' });
  });

  it('redeploys a new commit blue -> green and stops the old color', async () => {
    const sha = gh.push('acme/shop-a', 'main', files('healthy', { 'v2.txt': '2' }));
    await d.pollRepos();
    await drain();
    const deps = await deployments(a.id);
    expect(deps.map((x) => x.status)).toEqual(['superseded', 'live']);
    expect(deps[1]!.commit_sha).toBe(sha);
    const cs = await rt.listAppContainers();
    expect(cs.map((c) => c.name)).toEqual(['appharbor-app-shop-a-green']);
    expect(proxy.text).toContain('appharbor-app-shop-a-green:3000');
    // Unchanged head: nothing new.
    expect((await d.pollRepos()).triggered).toBe(0);
  });

  it('keeps the old version live when the new container crashes', async () => {
    const before = await app(a.id);
    const proxyBefore = proxy.text;
    gh.push('acme/shop-a', 'main', files('crash'));
    await d.pollRepos();
    await drain();
    const deps = await deployments(a.id);
    const last = deps.at(-1)!;
    expect(last.status).toBe('failed');
    expect(last.error).toMatch(/exited/);
    const lines = (await logsOf(last.id)).join('\n');
    expect(lines).toContain('Error: boom'); // container output captured
    expect(lines).not.toContain(SECRET);
    const after = await app(a.id);
    expect(after.status).toBe('live');
    expect(after.current_deployment_id).toBe(before.current_deployment_id);
    expect(proxy.text).toBe(proxyBefore);
    expect((await rt.listAppContainers()).map((c) => c.name)).toEqual(['appharbor-app-shop-a-green']);
    // A failed SHA is not retried by the poller.
    expect((await d.pollRepos()).triggered).toBe(0);
  });

  it('fails an unhealthy (HTTP 503) and a broken build without touching the live version', async () => {
    gh.push('acme/shop-a', 'main', files('unhealthy'));
    await d.pollRepos();
    await drain();
    expect((await deployments(a.id)).at(-1)).toMatchObject({ status: 'failed' });
    expect((await deployments(a.id)).at(-1)!.error).toMatch(/not healthy/);
    gh.push('acme/shop-a', 'main', files('healthy', { BUILDFLAG: 'BUILD=fail' }));
    await d.pollRepos();
    await drain();
    const last = (await deployments(a.id)).at(-1)!;
    expect(last.status).toBe('failed');
    expect(last.error).toMatch(/build failed/);
    expect((await app(a.id)).status).toBe('live');
    expect(proxy.text).toContain('appharbor-app-shop-a-green:3000');
  });

  it('rolls back to a previous deployment by reusing its image', async () => {
    const buildsBefore = rt.builds.length;
    await enqueueJob(db, 'rollback', { app_id: a.id, deployment_id: firstDep }, 'admin@test');
    await drain();
    expect(rt.builds.length).toBe(buildsBefore);
    const last = (await deployments(a.id)).at(-1)!;
    expect(last).toMatchObject({
      status: 'live',
      trigger: 'rollback',
      rollback_of: firstDep,
      requested_by: 'admin@test',
    });
    expect((await logsOf(last.id)).join('\n')).toContain('reusing image');
    expect((await rt.listAppContainers()).map((c) => c.name)).toEqual(['appharbor-app-shop-a-blue']);
  });

  it('restart_app is a blue/green restart on the current image', async () => {
    const buildsBefore = rt.builds.length;
    const cur = (await app(a.id)).current_deployment_id;
    await enqueueJob(db, 'restart_app', { app_id: a.id }, 'admin@test');
    await drain();
    expect(rt.builds.length).toBe(buildsBefore);
    const fresh = await app(a.id);
    expect(fresh.current_deployment_id).not.toBe(cur);
    expect((await deployments(a.id)).at(-1)).toMatchObject({ status: 'live', trigger: 'config' });
    expect((await rt.listAppContainers()).map((c) => c.name)).toEqual(['appharbor-app-shop-a-green']);
  });

  it('manual deploy of a branch ref and image retention (keep 3)', async () => {
    gh.push('acme/shop-a', 'main', files('healthy', { 'v9.txt': '9' }));
    await enqueueJob(db, 'deploy', { app_id: a.id, ref: 'main' }, 'admin@test');
    await drain();
    expect((await deployments(a.id)).at(-1)).toMatchObject({ status: 'live', trigger: 'manual' });
    expect((await rt.listAppImages('shop-a')).length).toBeLessThanOrEqual(3);
  });

  it('refuses a deploy over the memory budget', async () => {
    const big = await addApp('shop-big', { memory_mb: 900 });
    gh.push('acme/shop-big', 'main', files());
    await d.pollRepos();
    await drain();
    const dep = (await deployments(big.id)).at(-1)!;
    expect(dep.status).toBe('failed');
    expect(dep.error).toMatch(/memory budget exceeded/);
    expect((await app(big.id)).status).toBe('failed');
    expect((await rt.listAppContainers()).some((c) => c.slug === 'shop-big')).toBe(false);
    expect(proxy.text).toContain('http://shop-big.apps.test:8080 {\n\timport appharbor_unavailable');
    await db.updateTable('deployed_apps').set({ auto_deploy: false }).where('id', '=', big.id).execute();
  });

  it('records repository and token errors for the console', async () => {
    const lost = await addApp('shop-lost');
    await d.pollRepos();
    expect(d.status.apps[lost.id]!.repo_error).toMatchObject({ code: 'not_found' });
    gh.error = new GithubError('invalid_token', 'GitHub rejected the token');
    await d.pollRepos();
    expect(d.status.github.state).toBe('invalid_token');
    gh.error = new GithubError('rate_limited', 'rate limit', new Date(Date.now() + 60_000));
    await d.pollRepos();
    expect(d.status.github).toMatchObject({ state: 'rate_limited' });
    expect(await d.pollRepos()).toMatchObject({ skipped: 'rate_limited' });
    gh.error = null;
    d.status.github.retry_at = null;
    await db.updateTable('deployed_apps').set({ auto_deploy: false }).where('id', '=', lost.id).execute();
    await d.tick();
    const st = await readDeployerStatus(db);
    expect(st?.state.apps[a.id]?.container?.state).toBe('running');
    expect(st?.state.budget.total_mb).toBe(1024);
  });

  it('ships redacted runtime logs to Redis', async () => {
    await d.shipLogs();
    const { lines, meta } = await readAppLogs(redis, 'shop-a');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toMatch(/^2026-12-08T10:00:00.000Z stdout listening on 3000$/);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(meta?.container).toBe('appharbor-app-shop-a-green');
    expect(await redis.ttl('applogs:shop-a')).toBeGreaterThan(0);
  });

  it('reconciles on startup: orphans removed, live container kept, interrupted work failed', async () => {
    rt.addContainer('appharbor-app-ghost-blue', {
      'appharbor.app': 'ghost',
      'appharbor.color': 'blue',
      'appharbor.deployment': 'x',
    });
    rt.addContainer('appharbor-app-shop-a-blue', {
      'appharbor.app': 'shop-a',
      'appharbor.color': 'blue',
      'appharbor.deployment': 'stale',
    });
    await rt.ensureAppNetwork('ghost', '10.213.200.0/26');
    const job = await db
      .insertInto('platform_jobs')
      .values({
        kind: 'deploy',
        payload: JSON.stringify({ app_id: a.id }),
        requested_by: 'x',
        status: 'running',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    // Interrupted mid-switch: the proxy already routes to the container being removed.
    proxy.text = proxy.text.replace('appharbor-app-shop-a-green', 'appharbor-app-shop-a-blue');
    const routedAtRemoval: string[] = [];
    const realRemove = rt.removeContainer.bind(rt);
    rt.removeContainer = async (id) => {
      routedAtRemoval.push(proxy.text);
      return realRemove(id);
    };
    const d2 = await newDeployer();
    await d2.reconcile();
    rt.removeContainer = realRemove;
    for (const t of routedAtRemoval) expect(t).toContain('appharbor-app-shop-a-green:3000');
    expect((await rt.listAppContainers()).map((c) => c.name)).toEqual(['appharbor-app-shop-a-green']);
    expect(rt.networks.has('appnet-ghost')).toBe(false);
    expect(
      await db.selectFrom('platform_jobs').select('status').where('id', '=', job.id).executeTakeFirst(),
    ).toEqual({ status: 'failed' });
  });

  it('gives up on a source download that stalls (no job left running forever)', async () => {
    gh.push('acme/shop-a', 'main', files());
    const realTarball = gh.tarball.bind(gh);
    let stalled: Readable | null = null;
    gh.tarball = async () => {
      // Headers arrived, then the body stops flowing (no socket timeout ever fires).
      stalled = new Readable({ read() {} });
      return stalled;
    };
    const dt = await newDeployer({ config: { ...(await config()), sourceTimeoutMs: 300 } });
    await dt.pollRepos();
    await drain(dt);
    gh.tarball = realTarball;
    const last = (await deployments(a.id)).at(-1)!;
    expect(last.status).toBe('failed');
    expect(last.error).toMatch(/source download/);
    expect(stalled!.destroyed).toBe(true);
    expect((await app(a.id)).status).toBe('live');
  });

  it('fails jobs / deployments left running by a lost update without a restart', async () => {
    const job = await db
      .insertInto('platform_jobs')
      .values({
        kind: 'deploy',
        payload: JSON.stringify({ app_id: a.id }),
        requested_by: 'x',
        status: 'running',
        started_at: sql<Date>`now() - interval '1 hour'`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const dep = await db
      .insertInto('deployments')
      .values({
        app_id: a.id,
        commit_sha: 'f'.repeat(40),
        trigger: 'manual',
        requested_by: 'x',
        status: 'building',
        started_at: sql<Date>`now() - interval '1 hour'`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await d.tick();
    expect(
      await db.selectFrom('platform_jobs').select('status').where('id', '=', job.id).executeTakeFirst(),
    ).toEqual({ status: 'failed' });
    expect(
      await db.selectFrom('deployments').select('status').where('id', '=', dep.id).executeTakeFirst(),
    ).toEqual({ status: 'failed' });
    expect((await app(a.id)).status).toBe('live');
  });

  it('keeps deployment logs of the most recent deployments only (bounded table)', async () => {
    const b = await addApp('logs-b');
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const dep = await db
        .insertInto('deployments')
        .values({
          app_id: b.id,
          commit_sha: 'e'.repeat(40),
          trigger: 'auto',
          requested_by: 'x',
          status: 'failed',
          created_at: sql<Date>`now() - make_interval(mins => ${60 - i})`,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      ids.push(dep.id);
      await db
        .insertInto('deployment_logs')
        .values({ deployment_id: dep.id, seq: 1, stream: 'system', line: `l${i}` })
        .execute();
    }
    // The oldest one is live: its logs are always kept.
    await db
      .updateTable('deployed_apps')
      .set({ current_deployment_id: ids[0]! })
      .where('id', '=', b.id)
      .execute();
    await d.pruneDeploymentLogs(25);
    const kept = await db
      .selectFrom('deployment_logs')
      .select('deployment_id')
      .where('deployment_id', 'in', ids)
      .execute();
    expect(kept.length).toBe(26);
    expect(kept.map((k) => k.deployment_id)).toContain(ids[0]);
    expect(kept.map((k) => k.deployment_id)).not.toContain(ids[1]);
    await db
      .updateTable('deployed_apps')
      .set({ current_deployment_id: null })
      .where('id', '=', b.id)
      .execute();
    await db.deleteFrom('deployments').where('app_id', '=', b.id).execute();
    await db.deleteFrom('deployed_apps').where('id', '=', b.id).execute();
  });

  it('never routes a platform hostname (console / app-host) to an app', async () => {
    const evil = await db
      .insertInto('deployed_apps')
      .values({ slug: 'hijack', name: 'hijack', repo_full_name: 'acme/hijack', hostname: 'host.apps.test' })
      .returningAll()
      .executeTakeFirstOrThrow();
    const dr = await newDeployer({
      config: { ...(await config()), reservedHostnames: ['HOST.apps.test', 'console.apps.test'] },
    });
    await dr.syncProxy();
    expect(proxy.text).not.toContain('host.apps.test');
    expect(proxy.text).toContain('shop-a.apps.test'); // the other apps keep their routes
    await db.deleteFrom('deployed_apps').where('id', '=', evil.id).execute();
    await d.syncProxy();
  });

  it('cancels and requeues a running build on shutdown', async () => {
    gh.push('acme/shop-a', 'main', files());
    const slowBuild = rt.build.bind(rt);
    rt.build = async (req) => {
      await new Promise((r, j) =>
        req.signal?.addEventListener('abort', () => j(new Error('aborted')), { once: true }),
      );
      return slowBuild(req);
    };
    await d.pollRepos();
    await d.claimJobs();
    await new Promise((r) => setTimeout(r, 200));
    await d.stop(5000);
    rt.build = slowBuild;
    const job = await db
      .selectFrom('platform_jobs')
      .selectAll()
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(job.status).toBe('queued');
    expect((await deployments(a.id)).at(-1)!.status).toBe('cancelled');
    expect((await app(a.id)).status).toBe('live');
    d = await newDeployer();
    await drain();
    expect((await deployments(a.id)).at(-1)!.status).toBe('live');
  });

  it('deletes an app (keeping its database unless asked)', async () => {
    await enqueueJob(db, 'delete_app', { app_id: a.id }, 'admin@test');
    await drain();
    const gone = await app(a.id);
    expect(gone.status).toBe('deleting');
    expect(gone.deleted_at).not.toBeNull();
    expect(gone.current_deployment_id).toBeNull();
    expect((await rt.listAppContainers()).some((c) => c.slug === 'shop-a')).toBe(false);
    expect(rt.networks.has('appnet-shop-a')).toBe(false);
    expect(await rt.listAppImages('shop-a')).toEqual([]);
    expect(proxy.text).not.toContain('shop-a.apps.test');
    const job = await db
      .selectFrom('platform_jobs')
      .selectAll()
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(job.result).toMatchObject({ deleted: true, database_dropped: false });
  });
});

describe('data provisioning (real PostgreSQL / Redis)', () => {
  it('creates an isolated database + role and a Redis ACL user, then drops them', async () => {
    const adminPw = randomBytes(16).toString('hex');
    const adminRole = 'appharbor_test_admin';
    try {
      // Leftovers of an interrupted run belong to a previous admin role: clean as superuser.
      for (const n of ['app_prov_x', 'app_prov_y']) {
        await sql
          .raw(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`)
          .execute(db)
          .catch(() => undefined);
        await sql
          .raw(`DROP ROLE IF EXISTS ${n}`)
          .execute(db)
          .catch(() => undefined);
      }
      await sql
        .raw(`DROP ROLE IF EXISTS appharbor_apps`)
        .execute(db)
        .catch(() => undefined);
      await sql
        .raw(`DROP ROLE IF EXISTS ${adminRole}`)
        .execute(db)
        .catch(() => undefined);
      await sql.raw(`CREATE ROLE ${adminRole} LOGIN CREATEDB CREATEROLE PASSWORD '${adminPw}'`).execute(db);
    } catch {
      console.warn('cannot create a CREATEROLE test role: skipping provisioning test');
      return;
    }
    const u = new URL(DATABASE_URL);
    const prov = new PostgresProvisioner(db, ring, {
      host: u.hostname,
      port: Number(u.port || 5432),
      adminUser: adminRole,
      adminPassword: adminPw,
      adminDatabase: decodeURIComponent(u.pathname.slice(1)),
      platformDatabase: decodeURIComponent(u.pathname.slice(1)),
      appsHost: u.hostname,
      appsPort: Number(u.port || 5432),
    });
    const x = await addApp('prov-x', { wants_database: true });
    const y = await addApp('prov-y', { wants_database: true });
    try {
      const ux = (await prov.ensure(x.id, x.slug)).url;
      const uy = (await prov.ensure(y.id, y.slug)).url;
      expect(ux).toMatch(/^postgres:\/\/app_prov_x:[A-Za-z0-9_-]+@/);
      expect(await prov.ensure(x.id, x.slug)).toEqual({ url: ux }); // idempotent, same password
      const cx = new pg.Client({ connectionString: ux });
      await cx.connect();
      await cx.query('create table t (v int)');
      // Cannot connect to another app's database.
      const other = new URL(ux);
      other.pathname = '/app_prov_y';
      const cbad = new pg.Client({ connectionString: other.toString() });
      await expect(cbad.connect()).rejects.toThrow(/permission denied|not permitted/);
      await cbad.end().catch(() => undefined);
      await cx.end();
      // Password encrypted at rest.
      const row = await db
        .selectFrom('app_databases')
        .selectAll()
        .where('app_id', '=', x.id)
        .executeTakeFirstOrThrow();
      expect(row.password_encrypted).not.toContain(new URL(ux).password);
      // exists() is what decides whether a deleted app's slug may be released.
      expect(await prov.exists('prov-x')).toBe(true);
      expect(await prov.exists('prov-nope')).toBe(false);
      await prov.drop(x.id, x.slug);
      await prov.drop(y.id, y.slug);
      expect(await prov.exists('prov-x')).toBe(false);
      expect(await prov.exists('prov-y')).toBe(false);
      const left = await sql<{
        n: number;
      }>`select count(*)::int as n from pg_database where datname in ('app_prov_x','app_prov_y')`.execute(db);
      expect(left.rows[0]!.n).toBe(0);
      void uy;
    } finally {
      await prov.close();
      await sql
        .raw(`DROP OWNED BY ${adminRole}`)
        .execute(db)
        .catch(() => undefined);
      await sql
        .raw(`DROP ROLE IF EXISTS ${adminRole}`)
        .execute(db)
        .catch(() => undefined);
    }
  });

  it('redis ACL user is confined to its key prefix', async () => {
    const acl = new RedisAclProvisioner(db, ring, {
      redisUrl: REDIS_URL,
      nodes: undefined,
      appsHost: new URL(REDIS_URL).hostname,
      appsPort: Number(new URL(REDIS_URL).port || 6379),
    });
    const z = await addApp('acl-z', { wants_redis: true });
    const { url, prefix } = await acl.ensure(z.id, z.slug);
    expect(prefix).toBe('app:acl-z:');
    await redis.set('app:other:secret', '1');
    const r = createRedis(url);
    try {
      await r.set(`${prefix}k`, 'v');
      expect(await r.get(`${prefix}k`)).toBe('v');
      await expect(r.get('app:other:secret')).rejects.toThrow(/NOPERM/);
      await expect(r.keys('*')).rejects.toThrow(/NOPERM/);
      await expect(r.scan('0')).rejects.toThrow(/NOPERM/);
      await expect(r.flushall()).rejects.toThrow(/NOPERM/);
      await expect(r.call('CONFIG', 'GET', '*')).rejects.toThrow(/NOPERM/);
      // Broadcast tracking would push other tenants' key names on every write.
      await expect(r.call('CLIENT', 'TRACKING', 'on', 'BCAST', 'PREFIX', 'app:other:')).rejects.toThrow(
        /NOPERM/,
      );
    } finally {
      r.disconnect();
    }
    // Keys survive a removal that keeps the data (the slug then stays reserved).
    expect(await acl.hasKeys('acl-z')).toBe(true);
    expect(await acl.hasKeys('acl-y')).toBe(false);
    await acl.remove(z.id, z.slug, false);
    expect(await acl.hasKeys('acl-z')).toBe(true);
    await acl.remove(z.id, z.slug, true);
    expect(await acl.hasKeys('acl-z')).toBe(false);
    // Apps write to database 0 (their URL names none, SELECT is denied), whatever the platform uses.
    const u0 = new URL(REDIS_URL);
    u0.pathname = '/0';
    const r0 = createRedis(u0.toString());
    try {
      expect(await r0.exists(`${prefix}k`)).toBe(0);
    } finally {
      r0.disconnect();
    }
    expect(await redis.call('ACL', 'GETUSER', 'app_acl-z')).toBeNull();
  });
});
