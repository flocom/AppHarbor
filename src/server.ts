import cluster from 'node:cluster';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { closeContext, createContext, mirrorApps } from './bootstrap.js';
import { buildHttpApp } from './http/app.js';
import { migrate } from './db/migrate.js';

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
  cluster.on('exit', (w, code, signal) => {
    if (shuttingDown) return;
    logger.error({ pid: w.process.pid, code, signal }, 'http worker died; restarting');
    setTimeout(() => cluster.fork(), 1000);
  });
  let shuttingDown = false;
  const stop = () => {
    shuttingDown = true;
    for (const w of Object.values(cluster.workers ?? {})) w?.process.kill('SIGTERM');
    setTimeout(() => process.exit(0), 10_000).unref();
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
  const shutdown = () => {
    logger.info({ pid: process.pid }, 'shutting down http server');
    server.close(() => void closeContext(ctx).then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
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
