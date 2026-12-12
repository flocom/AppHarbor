/**
 * Deployer entry point (compose service `deployer`). One active instance: a PostgreSQL advisory
 * lock is held for the life of the process; a second instance waits as a standby.
 */
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { sql } from 'kysely';
import { env } from '../config/env.js';
import { createDb } from '../db/client.js';
import { keyRingFrom } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import { createRedis } from '../lib/redis.js';
import { adminSocketsFrom, CaddyAdminProxy } from '../platform/deployer/caddy.js';
import { Deployer } from '../platform/deployer/deployer.js';
import { DnsManager } from '../platform/deployer/dns.js';
import {
  CLOUDFLARE_API,
  CloudflareApi,
  parseTunnelToken,
  type TunnelRef,
} from '../platform/shared/cloudflare.js';
import { DockerRuntime } from '../platform/deployer/docker-runtime.js';
import { GithubClient } from '../platform/deployer/github.js';
import { httpProber } from '../platform/deployer/prober.js';
import { PostgresProvisioner, RedisAclProvisioner } from '../platform/deployer/provision.js';

process.env.SERVICE_NAME ??= 'deployer';
const HEARTBEAT = '/tmp/deployer-heartbeat';
const LOCK_KEY = 7_202_604_181; // arbitrary, constant

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const e = env();
  const { db } = createDb(e.DATABASE_URL, 6);
  const beat = () => {
    try {
      writeFileSync(HEARTBEAT, new Date().toISOString());
    } catch {
      /* ignore */
    }
  };
  beat();
  const hb = setInterval(beat, 15_000);

  // Wait for the schema (migrations are applied by app-host at startup).
  for (let i = 0; ; i++) {
    const r = await sql<{ t: string | null }>`select to_regclass('public.app_redis_users')::text as t`
      .execute(db)
      .catch(() => null);
    if (r?.rows[0]?.t) break;
    if (i % 12 === 0) logger.info('waiting for database migrations (0004_deployer)');
    await sleep(5000);
  }

  // The advisory lock lives as long as its session. A failover (Patroni switchover) or a network
  // blip ends the session: without an 'error' listener the process would crash on an uncaught
  // 'error' event, and a standby could take the lock while this instance keeps working. So the
  // lock is re-taken on a new session; if another instance got it in between, this one exits
  // (its running work is failed/requeued by the new holder's startup reconciliation).
  const lockSession = async (): Promise<pg.Client> => {
    const c = new pg.Client({
      connectionString: e.DATABASE_URL,
      application_name: 'appharbor-deployer-lock',
      keepAlive: true,
      connectionTimeoutMillis: 10_000,
    });
    c.on('error', () => undefined); // handled through 'end' below
    await c.connect();
    return c;
  };
  const tryLock = async (c: pg.Client) =>
    (await c.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [LOCK_KEY])).rows[0]?.ok ===
    true;
  let lockClient: pg.Client;
  for (let i = 0; ; i++) {
    try {
      lockClient = await lockSession();
      if (await tryLock(lockClient)) break;
      await lockClient.end().catch(() => undefined);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'lock session failed; retrying');
    }
    if (i % 6 === 0) logger.info('another deployer holds the lock; standing by');
    await sleep(10_000);
  }
  let stoppingLock = false;
  const keepLock = (c: pg.Client) =>
    c.once('end', () => {
      if (stoppingLock) return;
      logger.warn('advisory lock session ended; taking the lock again');
      void (async () => {
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline && !stoppingLock) {
          try {
            const n = await lockSession();
            if (await tryLock(n)) {
              lockClient = n;
              keepLock(n);
              logger.info('advisory lock taken again');
              return;
            }
            await n.end().catch(() => undefined);
            logger.fatal('another deployer took the advisory lock; exiting');
            process.exit(1);
          } catch {
            await sleep(2000);
          }
        }
        if (stoppingLock) return;
        logger.fatal('could not take the advisory lock again; exiting');
        process.exit(1);
      })();
    });
  keepLock(lockClient!);

  const ring = keyRingFrom(e.TOKEN_ENCRYPTION_KEYS);
  const redis = createRedis(e.REDIS_URL);
  const dbUrl = new URL(e.DATABASE_URL);
  const pgProv = e.PG_PLATFORM_ADMIN_PASSWORD
    ? new PostgresProvisioner(db, ring, {
        host: dbUrl.hostname,
        port: Number(dbUrl.port || 5432),
        adminUser: e.PG_PLATFORM_ADMIN_USER,
        adminPassword: e.PG_PLATFORM_ADMIN_PASSWORD,
        adminDatabase: e.PG_PLATFORM_ADMIN_DATABASE,
        platformDatabase: decodeURIComponent(dbUrl.pathname.slice(1)),
        appsHost: e.APPS_PG_HOST,
        appsPort: e.APPS_PG_PORT,
      })
    : null;
  if (!pgProv) logger.warn('PG_PLATFORM_ADMIN_PASSWORD not set: apps cannot get a database');
  const redisAcl = new RedisAclProvisioner(db, ring, {
    redisUrl: e.REDIS_URL,
    nodes: e.REDIS_NODES,
    appsHost: e.APPS_REDIS_HOST,
    appsPort: e.APPS_REDIS_PORT,
  });

  // Cloudflare DNS automation: only the account and tunnel ids of the tunnel token are kept (its
  // secret is never stored nor logged); both tokens are removed from this process's environment.
  let tunnel: TunnelRef | null = null;
  let tunnelError: string | null = null;
  if (e.CLOUDFLARE_TUNNEL_TOKEN) {
    try {
      tunnel = parseTunnelToken(e.CLOUDFLARE_TUNNEL_TOKEN);
    } catch (err) {
      tunnelError = (err as Error).message;
      logger.warn(tunnelError);
    }
  } else tunnelError = 'CLOUDFLARE_TUNNEL_TOKEN is not set: DNS automation is off';
  delete process.env.CLOUDFLARE_TUNNEL_TOKEN;
  delete process.env.CLOUDFLARE_API_TOKEN;
  const reservedHostnames = [
    new URL(e.PUBLIC_URL).hostname,
    // The console, which also serves the MCP server under /mcp (OAuth codes, bearer tokens).
    ...(e.CONSOLE_HOSTNAME ? [e.CONSOLE_HOSTNAME] : []),
  ];
  const dns = new DnsManager({
    db,
    ring,
    api: new CloudflareApi(globalThis.fetch.bind(globalThis), e.CLOUDFLARE_API_BASE ?? CLOUDFLARE_API, {
      userAgent: 'appharbor-deployer',
    }),
    log: logger,
    config: { tunnel, tunnelError, envToken: e.CLOUDFLARE_API_TOKEN || null, reservedHostnames },
  });

  const deployer = new Deployer({
    db,
    redis,
    ring,
    runtime: new DockerRuntime(e.DOCKER_HOST, e.APPHARBOR_STACK_PROJECT),
    proxy: new CaddyAdminProxy({
      appsFile: e.DEPLOYER_CADDY_APPS_FILE,
      caddyfile: e.DEPLOYER_CADDYFILE,
      adminSockets: adminSocketsFrom(e.DEPLOYER_CADDY_ADMIN_SOCKETS, e.DEPLOYER_CADDY_ADMIN_SOCKET),
    }),
    github: new GithubClient(e.GITHUB_API_BASE),
    pg: pgProv,
    redisAcl,
    prober: httpProber,
    log: logger,
    config: {
      version: process.env.APP_VERSION ?? 'dev',
      pollSeconds: e.DEPLOYER_POLL_SECONDS,
      buildTimeoutMs: e.DEPLOYER_BUILD_TIMEOUT_SECONDS * 1000,
      buildConcurrency: e.DEPLOYER_BUILD_CONCURRENCY,
      jobConcurrency: e.DEPLOYER_JOB_CONCURRENCY,
      healthTimeoutMs: e.DEPLOYER_HEALTH_TIMEOUT_SECONDS * 1000,
      drainMs: e.DEPLOYER_DRAIN_SECONDS * 1000,
      stopGraceSeconds: e.DEPLOYER_STOP_GRACE_SECONDS,
      keepImages: e.DEPLOYER_KEEP_IMAGES,
      maxTarballBytes: e.DEPLOYER_MAX_TARBALL_MB * 1024 * 1024,
      maxSourceBytes: e.DEPLOYER_MAX_SOURCE_MB * 1024 * 1024,
      workDir: e.DEPLOYER_WORK_DIR,
      nodeImage: e.DEPLOYER_NODE_IMAGE,
      appsCgroupParent: e.DEPLOYER_APPS_CGROUP_PARENT,
      buildCgroupParent: e.DEPLOYER_BUILD_CGROUP_PARENT,
      pidsLimit: e.DEPLOYER_APP_PIDS_LIMIT,
      tmpfsMb: e.DEPLOYER_APP_TMPFS_MB,
      logsIntervalMs: e.DEPLOYER_LOGS_INTERVAL_SECONDS * 1000,
      logsLines: e.DEPLOYER_LOGS_LINES,
      networkPool: e.APPS_NETWORK_POOL,
      networkPrefix: e.APPS_NETWORK_PREFIX,
      memBudgetMb: e.APPS_MEM_BUDGET_MB ?? 2048,
      selfContainer: process.env.DEPLOYER_SELF_CONTAINER || process.env.HOSTNAME || null,
      reservedHostnames,
    },
    dns,
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ running_jobs: deployer.busy }, 'deployer shutting down');
    clearInterval(hb);
    await deployer.stop(50_000);
    stoppingLock = true;
    await Promise.allSettled([pgProv?.close(), lockClient.end(), db.destroy(), redis.quit()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  await deployer.start();
  logger.info({ version: process.env.APP_VERSION ?? 'dev' }, 'deployer started');
}

main().catch((err) => {
  logger.fatal({ err: err instanceof Error ? err.message : err }, 'deployer failed');
  process.exit(1);
});
