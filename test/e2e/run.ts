/**
 * Deployer end-to-end scenario on a real Docker daemon (driven by test/e2e/deployer-e2e.sh).
 *
 * Plays the console's part (rows in deployed_apps / app_env_vars / platform_settings, jobs in
 * platform_jobs), pushes commits to the fake GitHub, and checks what the real stack does:
 * build, blue/green switch under load, failed deploys, rollback / restart / delete, network
 * isolation, Redis ACL confinement, secret redaction, orphan cleanup and the memory budget.
 *
 * Usage: E2E_ENV_FILE=... E2E_PROJECT=deployer-test npx tsx test/e2e/run.ts
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { sql } from 'kysely';
import { createDb } from '../../src/db/client.js';
import { keyRingFrom } from '../../src/lib/crypto.js';
import { encryptEnvValue, enqueueJob, putSetting } from '../../src/platform/shared/index.js';

const ENV_FILE = process.env.E2E_ENV_FILE ?? '';
const PROJECT = process.env.E2E_PROJECT ?? 'deployer-test';
const ROOT = join(import.meta.dirname, '..', '..');
const FIX = join(ROOT, 'test', 'fixtures', 'apps');

const cfg: Record<string, string> = Object.fromEntries(
  readFileSync(ENV_FILE, 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const ip = (container: string, network: string) =>
  docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, container);
const svc = (s: string) => `${PROJECT}-${s}-1`;

const PROXY = ip(svc('proxy'), `${PROJECT}_edge`);
const GITHUB = ip(svc('fake-github'), `${PROJECT}_deployer-egress`);
// The HA data layer is reached the way the platform services reach it: through HAProxy
// (pg:5432 = Patroni primary, redis:6379 = Sentinel master).
const PG = ip(svc('haproxy-1'), `${PROJECT}_platform`);
const REDIS = PG;

const { db, pool } = createDb(`postgres://apphost:${cfg.POSTGRES_PASSWORD}@${PG}:5432/apphost`, 4);
const redis = new Redis({ host: REDIS, port: 6379, password: cfg.REDIS_PASSWORD, lazyConnect: true });
const ring = keyRingFrom(cfg.TOKEN_ENCRYPTION_KEYS!);
const APP_SECRET = `s3cr3t-${Math.random().toString(36).slice(2, 12)}`;

const results: Record<string, unknown> = {};
const failures: string[] = [];
function check(cond: unknown, what: string) {
  if (cond) console.log(`  ok   ${what}`);
  else {
    console.log(`  FAIL ${what}`);
    failures.push(what);
  }
}

interface Res {
  status: number;
  body: string;
  ms: number;
}
function get(host: string, path: string, timeoutMs = 5000): Promise<Res> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const req = http.get(
      { host: PROXY, port: 8080, path, headers: { host }, timeout: timeoutMs, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
            ms: performance.now() - t0,
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, body: e.message, ms: performance.now() - t0 }));
  });
}
const json = async (host: string, path: string) => {
  const r = await get(host, path);
  try {
    return JSON.parse(r.body) as Record<string, unknown>;
  } catch {
    return { status: r.status, raw: r.body };
  }
};

async function waitFor<T>(
  what: string,
  fn: () => Promise<T | undefined | null | false>,
  timeoutMs = 300_000,
) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return { value: v as T, seconds: (Date.now() - t0) / 1000 };
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await sleep(500);
  }
}

async function control(path: string, body: unknown) {
  const r = await fetch(`http://${GITHUB}:8080${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await r.json()) as { sha: string };
}

const fixture = (dir: string) => {
  const files: Record<string, string> = { 'server.js': readFileSync(join(FIX, 'server.js'), 'utf8') };
  const names = execFileSync('ls', ['-A', join(FIX, dir)], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  for (const n of names) files[n] = readFileSync(join(FIX, dir, n), 'utf8');
  return files;
};
const push = (repo: string, files: Record<string, string>, message: string) =>
  control('/_control/push', { repo, branch: 'main', message, files });

const appRow = (slug: string) =>
  db.selectFrom('deployed_apps').selectAll().where('slug', '=', slug).executeTakeFirst();
const lastDeployment = (appId: string) =>
  db
    .selectFrom('deployments')
    .selectAll()
    .where('app_id', '=', appId)
    .orderBy('created_at', 'desc')
    .executeTakeFirst();
const deploymentBySha = (appId: string, sha: string) =>
  db
    .selectFrom('deployments')
    .selectAll()
    .where('app_id', '=', appId)
    .where('commit_sha', '=', sha)
    .executeTakeFirst();

/** Concurrent request loop against one host until stopped. */
function loadLoop(host: string, workers = 4, path = '/') {
  let running = true;
  const stats = {
    total: 0,
    failed: 0,
    errors: [] as string[],
    latencies: [] as number[],
    versions: new Set<string>(),
  };
  const loops = Array.from({ length: workers }, async () => {
    while (running) {
      const r = await get(host, path, 10_000);
      stats.total++;
      stats.latencies.push(r.ms);
      if (r.status !== 200) {
        stats.failed++;
        if (stats.errors.length < 10) stats.errors.push(`${r.status} ${r.body.slice(0, 80)}`);
      } else {
        try {
          stats.versions.add(String((JSON.parse(r.body) as { version?: string }).version));
        } catch {
          /* ignore */
        }
      }
      await sleep(20);
    }
  });
  return {
    async stop() {
      running = false;
      await Promise.all(loops);
      const sorted = [...stats.latencies].sort((a, b) => a - b);
      const pct = (p: number) =>
        Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0);
      return {
        total: stats.total,
        failed: stats.failed,
        errors: stats.errors,
        p50_ms: pct(0.5),
        p99_ms: pct(0.99),
        max_ms: Math.round(sorted.at(-1) ?? 0),
        versions: [...stats.versions],
      };
    },
  };
}

async function main() {
  await redis.connect();
  console.log(`proxy ${PROXY}  github ${GITHUB}  pg ${PG}  redis ${REDIS}`);
  await waitFor('migration 0004', async () => {
    const r = await sql<{
      t: string | null;
    }>`select to_regclass('public.app_redis_users')::text as t`.execute(db);
    return r.rows[0]?.t;
  });

  // ── Console's part: platform admin role (data agent's job in production), token, apps ──
  await sql
    .raw(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_admin') THEN
         CREATE ROLE platform_admin LOGIN CREATEDB CREATEROLE PASSWORD '${cfg.PG_PLATFORM_ADMIN_PASSWORD}';
       END IF; END $$`,
    )
    .execute(db);
  await putSetting(db, ring, 'github_token', cfg.FAKE_GITHUB_TOKEN!, 'e2e');

  const tplFiles = (version: string, extra: Record<string, string> = {}) => ({
    ...fixture('shopify-template'),
    'version.txt': version,
    ...extra,
  });
  const nodeFiles = (version: string) => ({ ...fixture('node-app'), 'version.txt': version });
  const shaA1 = (await push('acme/shop-a', tplFiles('a1'), 'a1')).sha;
  await push('acme/shop-b', nodeFiles('b1'), 'b1');

  const t0 = Date.now();
  const [a, b] = await db
    .insertInto('deployed_apps')
    .values([
      {
        slug: 'shop-a',
        name: 'Shop A',
        repo_full_name: 'acme/shop-a',
        hostname: 'shop-a.apps.e2e.test',
        memory_mb: 256,
        wants_database: true,
        wants_redis: true,
      },
      {
        slug: 'shop-b',
        name: 'Shop B',
        repo_full_name: 'acme/shop-b',
        hostname: 'shop-b.apps.e2e.test',
        memory_mb: 256,
        wants_redis: true,
      },
    ])
    .returningAll()
    .execute();
  await db
    .insertInto('app_env_vars')
    .values({
      app_id: a!.id,
      key: 'APP_SECRET',
      value_encrypted: encryptEnvValue(ring, a!.id, 'APP_SECRET', APP_SECRET),
    })
    .execute();
  const A = 'shop-a.apps.e2e.test';
  const B = 'shop-b.apps.e2e.test';

  console.log('\n[1] first deploy of A (Shopify-template Dockerfile) and B (platform Node build)');
  const liveA = await waitFor('A live', async () => (await appRow('shop-a'))?.status === 'live');
  const liveB = await waitFor('B live', async () => (await appRow('shop-b'))?.status === 'live');
  results.first_deploy_seconds = { a: liveA.seconds, b: liveB.seconds, both: (Date.now() - t0) / 1000 };
  const ra = await json(A, '/');
  const rb = await json(B, '/');
  check(
    ra.version === 'a1' && ra.built === 'template-build',
    `A serves a1 built by its own Dockerfile (${JSON.stringify(ra)})`,
  );
  check(
    rb.version === 'b1' && rb.built === 'platform-build',
    `B serves b1 built by the platform Dockerfile (${JSON.stringify(rb)})`,
  );
  const envA = await json(A, '/env');
  check(
    ['PORT', 'HOST', 'NODE_ENV', 'SHOPIFY_APP_URL', 'DATABASE_URL', 'REDIS_URL', 'APP_SECRET'].every((k) =>
      (envA.keys as string[]).includes(k),
    ),
    `A gets PORT/HOST/NODE_ENV/SHOPIFY_APP_URL/DATABASE_URL/REDIS_URL/APP_SECRET`,
  );
  check(envA.shopifyAppUrl === `https://${A}`, 'SHOPIFY_APP_URL = https://<hostname>');
  check(envA.uid === 10001, `A runs as uid 10001 (got ${String(envA.uid)})`);
  check((await get('unknown.apps.e2e.test', '/')).status === 404, 'unknown hostname -> 404');

  console.log('\n[2] zero-downtime redeploy of A under load');
  const load1 = loadLoop(A);
  await sleep(2000);
  const tPush = Date.now();
  const shaA2 = (await push('acme/shop-a', tplFiles('a2'), 'a2')).sha;
  const sw = await waitFor('A serves a2', async () => (await json(A, '/')).version === 'a2');
  await waitFor('a2 live', async () => (await deploymentBySha(a!.id, shaA2))?.status === 'live');
  await sleep(4000);
  const l1 = await load1.stop();
  results.redeploy_under_load = {
    ...l1,
    push_to_switch_seconds: (Date.now() - tPush) / 1000 - 4,
    switch_wait: sw.seconds,
  };
  check(l1.failed === 0, `no failed request during the redeploy (${l1.total} requests, p99 ${l1.p99_ms} ms)`);
  check(
    l1.versions.includes('a1') && l1.versions.includes('a2'),
    `load saw a1 then a2 (${l1.versions.join(',')})`,
  );
  // The old colour drains for DEPLOYER_DRAIN_SECONDS (10 s) after the switch, then is removed.
  const oneLeft = await waitFor(
    'old colour removed',
    async () =>
      docker('ps', '-a', '--filter', 'label=appharbor.app=shop-a', '--format', '{{.Names}}').split('\n')
        .length === 1,
    60_000,
  ).catch(() => null);
  check(
    oneLeft,
    `old colour of A removed after its drain (${oneLeft?.seconds ?? '-'} s after the check started)`,
  );

  console.log('\n[3] broken commits keep the previous version');
  const load2 = loadLoop(A);
  const shaCrash = (await push('acme/shop-a', tplFiles('a3', { BEHAVIOUR: 'crash' }), 'crash at boot')).sha;
  const crash = await waitFor('crash deploy failed', async () => {
    const d = await deploymentBySha(a!.id, shaCrash);
    return d?.status === 'failed' ? d : undefined;
  });
  const shaBuild = (
    await push(
      'acme/shop-a',
      tplFiles('a4', { Dockerfile: 'FROM node:22-bookworm-slim\nRUN exit 3\n' }),
      'broken build',
    )
  ).sha;
  const bfail = await waitFor('build failure', async () => {
    const d = await deploymentBySha(a!.id, shaBuild);
    return d?.status === 'failed' ? d : undefined;
  });
  const l2 = await load2.stop();
  results.broken_commits = {
    crash_error: crash.value.error,
    crash_seconds: crash.seconds,
    build_error: bfail.value.error,
    load: l2,
  };
  check(
    (await json(A, '/')).version === 'a2',
    'A still serves a2 after a crashing and a non-building commit',
  );
  check(l2.failed === 0, `no failed request while the broken commits were tried (${l2.total} requests)`);
  check((await appRow('shop-a'))?.status === 'live', 'A status stays live');

  console.log('\n[4] rollback, restart');
  const dep1 = await deploymentBySha(a!.id, shaA1);
  const load3 = loadLoop(A);
  await enqueueJob(db, 'rollback', { app_id: a!.id, deployment_id: dep1!.id }, 'e2e');
  const rb1 = await waitFor('rollback to a1', async () => (await json(A, '/')).version === 'a1');
  await sleep(3000);
  const tr = Date.now();
  const restartJob = await enqueueJob(db, 'restart_app', { app_id: a!.id }, 'e2e');
  await waitFor('restart done', async () => {
    const j = await db
      .selectFrom('platform_jobs')
      .select('status')
      .where('id', '=', restartJob.id)
      .executeTakeFirst();
    return j?.status === 'done';
  });
  await sleep(3000);
  const l3 = await load3.stop();
  results.rollback_restart = {
    rollback_seconds: rb1.seconds,
    restart_seconds: (Date.now() - tr) / 1000 - 3,
    load: l3,
  };
  check((await json(A, '/')).version === 'a1', 'A serves a1 after rollback + restart');
  check(l3.failed === 0, `no failed request during rollback + restart (${l3.total} requests)`);

  console.log('\n[5] isolation (probes run from inside A)');
  const bName = docker('ps', '--filter', 'label=appharbor.app=shop-b', '--format', '{{.Names}}');
  const bIp = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', bName);
  const proxyInA = ip(svc('proxy'), 'appnet-shop-a');
  const probe = async (t: string) => String((await json(A, `/probe?target=${encodeURIComponent(t)}`)).result);
  const probeHttp = async (u: string) =>
    String((await json(A, `/probe-http?url=${encodeURIComponent(u)}`)).result);
  const iso = {
    other_app_by_name: await probe(`${bName}:3000`),
    other_app_by_ip: await probe(`${bIp}:3000`),
    postgres_service_name: await probe('postgres:5432'),
    app_host: await probe('app-host-blue:3000'),
    console: await probe('console:3100'),
    fake_github: await probe('github.e2e:8080'),
    proxy_http_from_app: await probeHttp(`http://${proxyInA}:8080/`),
    pg_alias: await probe('pg:5432'),
    redis_alias: await probe('redis:6379'),
    redis_own_prefix: String((await json(A, '/redis?key=app:shop-a:k')).result),
    redis_other_prefix: String((await json(A, '/redis?key=app:shop-b:k')).result),
    redis_unprefixed: String((await json(A, '/redis?key=sess:1')).result),
  };
  results.isolation = iso;
  const blocked = (v: string) => v !== 'open';
  check(blocked(iso.other_app_by_name), `A cannot reach B by name (${iso.other_app_by_name})`);
  check(blocked(iso.other_app_by_ip), `A cannot reach B by IP (${iso.other_app_by_ip})`);
  check(
    blocked(iso.postgres_service_name),
    `A cannot reach the platform database by service name (${iso.postgres_service_name})`,
  );
  check(blocked(iso.app_host) && blocked(iso.console), 'A cannot reach app-host / console');
  check(blocked(iso.fake_github), 'A cannot reach the deployer egress network');
  check(
    !/^\d+$/.test(iso.proxy_http_from_app),
    `the proxy refuses requests coming from app networks (${iso.proxy_http_from_app})`,
  );
  check(iso.pg_alias === 'open' && iso.redis_alias === 'open', 'A reaches its data fronts pg / redis');
  check(iso.redis_own_prefix === '+OK', 'Redis: own prefix app:shop-a:* writable');
  check(
    /NOPERM/.test(iso.redis_other_prefix) && /NOPERM/.test(iso.redis_unprefixed),
    'Redis: other prefixes denied (NOPERM)',
  );

  console.log('\n[6] secrets never reach the logs');
  await sleep(1000);
  await get(A, '/'); // the fixture logs APP_SECRET on each request
  const logs = await db
    .selectFrom('deployment_logs')
    .innerJoin('deployments', 'deployments.id', 'deployment_logs.deployment_id')
    .select('deployment_logs.line')
    .where('deployments.app_id', '=', a!.id)
    .execute();
  const allLines = logs.map((l) => l.line).join('\n');
  check(logs.length > 20, `deployment logs recorded (${logs.length} lines)`);
  check(
    !allLines.includes(cfg.FAKE_GITHUB_TOKEN!) && !allLines.includes(APP_SECRET),
    'no token / app secret in deployment_logs',
  );
  const rt = await waitFor(
    'runtime logs shipped',
    async () => {
      const lines = await redis.lrange('applogs:shop-a', 0, -1);
      return lines.some((l) => l.includes('request /')) ? lines : undefined;
    },
    60_000,
  );
  check(
    !rt.value.join('\n').includes(APP_SECRET) && rt.value.join('\n').includes('[redacted]'),
    'runtime logs redact APP_SECRET',
  );
  const gh = (await (await fetch(`http://${GITHUB}:8080/_control/stats`)).json()) as Record<string, number>;
  results.github = gh;
  check(gh.unauthorized === 0, 'every GitHub API call carried the token');
  check(gh.tokenOnCodeload === 0, 'the token is never sent to the tarball download URL');
  check((gh.notModified ?? 0) > 0, 'polling uses conditional requests (304)');

  console.log('\n[7] orphan cleanup when the deployer restarts');
  docker('network', 'create', '--label', 'appharbor.app=ghost', 'appnet-ghost');
  docker(
    'create',
    '--name',
    'appharbor-app-ghost-blue',
    '--label',
    'appharbor.app=ghost',
    '--label',
    'appharbor.color=blue',
    'node:22-bookworm-slim',
    'sleep',
    '1',
  );
  const load4 = loadLoop(B);
  const tRestart = Date.now();
  docker('restart', '-t', '60', svc('deployer'));
  await waitFor('orphans removed', async () => {
    const c = docker('ps', '-a', '--filter', 'name=appharbor-app-ghost', '--format', '{{.Names}}');
    const n = docker('network', 'ls', '--filter', 'name=appnet-ghost', '--format', '{{.Name}}');
    return !c && !n;
  });
  results.orphan_cleanup_seconds = (Date.now() - tRestart) / 1000;
  const l4 = await load4.stop();
  check(
    true,
    `orphan container + network removed ${results.orphan_cleanup_seconds as number}s after the restart`,
  );
  check(l4.failed === 0, `apps keep serving while the deployer restarts (${l4.total} requests on B)`);

  // The effective budget is the deployer's (budget.env, computed from the host, wins over the
  // compose environment): read it from its status row and size C just over what is left.
  const budget = await waitFor('deployer budget status', async () => {
    const row = await db
      .selectFrom('platform_status')
      .select('state')
      .where('component', '=', 'deployer')
      .executeTakeFirst();
    const b = (row?.state as { budget?: { total_mb: number; used_mb: number } } | undefined)?.budget;
    return b && b.used_mb >= 512 ? b : undefined;
  });
  const cMemory = Math.min(16_384, budget.value.total_mb - budget.value.used_mb + 64);
  console.log(
    `\n[8] memory budget (budget ${budget.value.total_mb} MB, ${budget.value.used_mb} MB live; C asks ${cMemory} MB)`,
  );
  await push('acme/shop-c', nodeFiles('c1'), 'c1');
  const [c] = await db
    .insertInto('deployed_apps')
    .values({
      slug: 'shop-c',
      name: 'Shop C',
      repo_full_name: 'acme/shop-c',
      hostname: 'shop-c.apps.e2e.test',
      memory_mb: cMemory,
    })
    .returningAll()
    .execute();
  const cdep = await waitFor('C refused', async () => {
    const d = await lastDeployment(c!.id);
    return d?.status === 'failed' ? d : undefined;
  });
  results.budget_refusal = { error: cdep.value.error };
  check(
    /budget/i.test(cdep.value.error ?? ''),
    `C (${cMemory} MB) refused by the budget: ${cdep.value.error}`,
  );
  check(
    !docker('ps', '-a', '--filter', 'label=appharbor.app=shop-c', '--format', '{{.Names}}'),
    'no container for C',
  );

  console.log('\n[9] delete B');
  const delB = await enqueueJob(db, 'delete_app', { app_id: b!.id, drop_database: true }, 'e2e');
  const delC = await enqueueJob(db, 'delete_app', { app_id: c!.id }, 'e2e');
  const jobDone = (id: string) =>
    waitFor(`job ${id}`, async () => {
      const j = await db
        .selectFrom('platform_jobs')
        .select(['status', 'result'])
        .where('id', '=', id)
        .executeTakeFirst();
      return j && j.status !== 'queued' && j.status !== 'running' ? j : undefined;
    });
  const [jb, jc] = [await jobDone(delB.id), await jobDone(delC.id)];
  results.delete = { b: jb.value, c: jc.value, seconds: jb.seconds };
  check(jb.value.status === 'done', `delete of B succeeded (${JSON.stringify(jb.value.result)})`);
  check(
    jc.value.status === 'done',
    `delete of C (never had a network) succeeded (${JSON.stringify(jc.value.result)})`,
  );
  check((await get(B, '/')).status === 404, 'B hostname answers 404 after the deletion');
  const leftovers = {
    containers: docker('ps', '-a', '--filter', 'label=appharbor.app=shop-b', '--format', '{{.Names}}'),
    networks: docker('network', 'ls', '--filter', 'name=appnet-shop-b', '--format', '{{.Name}}'),
    images: docker(
      'images',
      '--filter',
      'label=appharbor.app=shop-b',
      '--format',
      '{{.Repository}}:{{.Tag}}',
    ),
    redis_user: (await redis.call('ACL', 'LIST')) as string[],
  };
  check(!leftovers.containers && !leftovers.networks, 'B containers and network removed');
  check(!leftovers.images, `B images removed (${leftovers.images})`);
  check(!leftovers.redis_user.some((u) => u.startsWith('user app_shop_b ')), 'B Redis ACL user removed');
  check((await json(A, '/')).version === 'a1', 'A unaffected by the deletion of B');
  const st = await db
    .selectFrom('platform_status')
    .selectAll()
    .where('component', '=', 'deployer')
    .executeTakeFirst();
  results.platform_status = st?.state;

  console.log('\n' + JSON.stringify(results, null, 2));
  if (failures.length) {
    console.log(`\n${failures.length} check(s) failed:\n - ${failures.join('\n - ')}`);
    process.exitCode = 1;
  } else console.log('\nall checks passed');
}

main()
  .catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    redis.disconnect();
    await db.destroy();
    await pool.end().catch(() => undefined);
  });
