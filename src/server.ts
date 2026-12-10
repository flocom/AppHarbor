import cluster from 'node:cluster';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { closeContext, createContext, mirrorApps } from './bootstrap.js';
import { buildHttpApp } from './http/app.js';
import { migrate } from './db/migrate.js';
import { sleep, startDraining, workerRestartDelay } from './lib/lifecycle.js';

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

function workerCount(): number {
  const e = env();
  if (e.APP_HOST_WORKERS > 0) return e.APP_HOST_WORKERS;
  return Math.max(1, Math.min(8, Math.floor(e.BUDGET_CPU ?? 1)));
}

async function primary(): Promise<void> {
  const e = env();
  logger.info(
    {
      budget: {
        BUDGET_MEM_MB: process.env.BUDGET_MEM_MB ?? null,
        BUDGET_CPU: e.BUDGET_CPU ?? null,
        workers: workerCount(),
        heap_mb: process.env.APP_HOST_MAX_OLD_SPACE_MB ?? null,
        pg_pool_max: e.PG_POOL_MAX,
      },
    },
    'app-host starting',
  );
  // Migrations run once, in the primary, under an advisory lock.
  const ctx = await createContext();
  await migrate(ctx.pool, MIGRATIONS_DIR);
  const loaded = ctx.registry.reload();
  await mirrorApps(ctx, loaded.apps.values());
  await closeContext(ctx);

  const n = workerCount();
  if (n === 1) return serveHttp();
  for (let i = 0; i < n; i++) cluster.fork();
  const deaths: number[] = [];
  cluster.on('exit', (w, code, signal) => {
    if (shuttingDown) return;
    deaths.push(Date.now());
    const delay = workerRestartDelay(deaths);
    logger.error({ pid: w.process.pid, code, signal, restart_in_ms: delay }, 'http worker died; restarting');
    setTimeout(() => {
      if (!shuttingDown) cluster.fork();
    }, delay);
  });
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('primary: draining http workers');
    // Every worker drains on its own (healthz 503, then close); exit once they are all gone.
    for (const w of Object.values(cluster.workers ?? {})) w?.process.kill('SIGTERM');
    const check = setInterval(() => {
      if (Object.keys(cluster.workers ?? {}).length === 0) process.exit(0);
    }, 200);
    check.unref();
    setTimeout(() => process.exit(0), e.DRAIN_DELAY_MS + e.SHUTDOWN_TIMEOUT_MS + 2000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

async function serveHttp(): Promise<void> {
  const ctx = await createContext();
  ctx.registry.reload();
  if (cluster.isPrimary)
    ctx.registry.onChange(
      (apps) =>
        void mirrorApps(ctx, apps.values()).catch((err) => logger.error({ err }, 'apps mirror failed')),
    );
  if (ctx.env.APPS_WATCH) await ctx.registry.watch();
  const app = buildHttpApp(ctx);
  const server = serve({ fetch: app.fetch, port: ctx.env.PORT, hostname: '0.0.0.0' }, (info) =>
    logger.info(
      { port: info.port, pid: process.pid, apps: ctx.registry.all().map((a) => a.config.slug) },
      'http server listening',
    ),
  );
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const { DRAIN_DELAY_MS, SHUTDOWN_TIMEOUT_MS } = ctx.env;
    // Hard cap: never hang a deploy.
    setTimeout(() => {
      logger.warn({ pid: process.pid }, 'graceful shutdown timed out; exiting');
      process.exit(0);
    }, DRAIN_DELAY_MS + SHUTDOWN_TIMEOUT_MS).unref();
    // 1. Drain: /healthz -> 503, keep serving while the proxy takes us out of rotation.
    startDraining();
    logger.info({ pid: process.pid, drain_ms: DRAIN_DELAY_MS }, 'draining http server');
    await sleep(DRAIN_DELAY_MS);
    // 2. Stop accepting connections, let in-flight requests finish, drop idle keep-alives.
    await new Promise<void>((done) => {
      server.close(() => done());
      const s = server as unknown as { closeIdleConnections?: () => void };
      s.closeIdleConnections?.();
    });
    await closeContext(ctx).catch(() => undefined);
    logger.info({ pid: process.pid }, 'http server stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

if (cluster.isPrimary) {
  primary().catch((err) => {
    logger.fatal({ err: err instanceof Error ? err.message : err }, 'app-host failed to start');
    process.exit(1);
  });
} else {
  serveHttp().catch((err) => {
    logger.fatal({ err: err instanceof Error ? err.message : err }, 'http worker failed to start');
    process.exit(1);
  });
}
