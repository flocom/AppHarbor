import { writeFileSync } from 'node:fs';
import { Cron } from 'croner';
import type { Ctx } from './context.js';
import { logger } from './lib/logger.js';
import { acquireLock } from './lib/redis.js';
import { sleep } from './lib/lifecycle.js';
import { closeContext, createContext, mirrorApps } from './bootstrap.js';
import { consolidateJob, maintenanceJob, monthlyResetJob, quotaJob, retentionJob } from './jobs/index.js';

process.env.SERVICE_NAME ??= 'worker';
const HEARTBEAT = '/tmp/worker-heartbeat';

/** Run a job under a cluster-wide Redis lock so two workers never run it concurrently. */
const running = new Set<Promise<void>>();
let stopping = false;

async function runLocked(ctx: Ctx, name: string, ttlMs: number, fn: () => Promise<unknown>) {
  if (stopping) return;
  const p = runLockedInner(ctx, name, ttlMs, fn);
  running.add(p);
  try {
    await p;
  } finally {
    running.delete(p);
  }
}

async function runLockedInner(ctx: Ctx, name: string, ttlMs: number, fn: () => Promise<unknown>) {
  const release = await acquireLock(ctx.redis, `lock:job:${name}`, ttlMs);
  if (!release) {
    logger.info({ job: name }, 'job already running elsewhere; skipped');
    return;
  }
  const start = Date.now();
  try {
    const result = await fn();
    logger.info({ job: name, ms: Date.now() - start, result }, 'job finished');
  } catch (e) {
    logger.error({ job: name, err: (e as Error).message }, 'job failed');
  } finally {
    await release();
  }
}

async function main() {
  const ctx = await createContext();
  ctx.registry.reload();
  await mirrorApps(ctx, ctx.registry.all());
  ctx.registry.onChange(
    (apps) => void mirrorApps(ctx, apps.values()).catch((err) => logger.error({ err }, 'apps mirror failed')),
  );
  if (ctx.env.APPS_WATCH) await ctx.registry.watch();
  logger.info(
    {
      heap_mb: process.env.WORKER_MAX_OLD_SPACE_MB ?? null,
      budget_mem_mb: process.env.BUDGET_MEM_MB ?? null,
    },
    'worker starting',
  );

  const beat = () => {
    try {
      writeFileSync(HEARTBEAT, new Date().toISOString());
    } catch {
      /* ignore */
    }
  };
  beat();
  const hb = setInterval(beat, 30_000);

  const jobs: Cron[] = [];
  if (ctx.env.CRON_ENABLED) {
    const opts = { timezone: 'UTC', protect: true } as const;
    jobs.push(
      new Cron('*/15 * * * *', opts, () =>
        runLocked(ctx, 'consolidate', 14 * 60_000, () => consolidateJob(ctx)),
      ),
      new Cron('5 * * * *', opts, () => runLocked(ctx, 'quota', 55 * 60_000, () => quotaJob(ctx))),
      new Cron('1 0 1 * *', opts, () =>
        runLocked(ctx, 'monthly-reset', 60 * 60_000, () => monthlyResetJob(ctx)),
      ),
      new Cron('*/5 * * * *', opts, () =>
        runLocked(ctx, 'maintenance', 4 * 60_000, () => maintenanceJob(ctx)),
      ),
      new Cron('30 3 * * *', opts, () => runLocked(ctx, 'retention', 30 * 60_000, () => retentionJob(ctx))),
    );
    logger.info(
      {
        jobs: [
          'consolidate */15',
          'quota hourly',
          'monthly-reset 1st 00:01 UTC',
          'maintenance */5',
          'retention daily',
        ],
      },
      'crons scheduled',
    );
  }

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ running_jobs: running.size }, 'worker shutting down');
    jobs.forEach((j) => j.stop());
    clearInterval(hb);
    // Let running jobs finish (they are idempotent, but finishing avoids redoing work).
    const timeout = sleep(ctx.env.SHUTDOWN_TIMEOUT_MS).then(() => 'timeout' as const);
    const outcome = await Promise.race([
      Promise.allSettled([...running]).then(() => 'done' as const),
      timeout,
    ]);
    if (outcome === 'timeout') logger.warn({ running_jobs: running.size }, 'jobs still running at shutdown');
    await closeContext(ctx).catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  logger.fatal({ err: err instanceof Error ? err.message : err }, 'worker failed to start');
  process.exit(1);
});
