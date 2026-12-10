import { writeFileSync } from 'node:fs';
import { Cron } from 'croner';

import { logger } from './lib/logger.js';
import { sleep } from './lib/lifecycle.js';
import { closeContext, createContext, mirrorApps } from './bootstrap.js';
import { createJobRunner } from './jobs/runner.js';
import { consolidateJob, maintenanceJob, monthlyResetJob, quotaJob, retentionJob } from './jobs/index.js';

process.env.SERVICE_NAME ??= 'worker';
const HEARTBEAT = '/tmp/worker-heartbeat';

async function main() {
  const ctx = await createContext();
  const runner = createJobRunner(ctx.redis);
  const { running } = runner;
  let shuttingDown = false;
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
        runner.runLocked('consolidate', 14 * 60_000, () => consolidateJob(ctx)),
      ),
      new Cron('5 * * * *', opts, () => runner.runLocked('quota', 55 * 60_000, () => quotaJob(ctx))),
      new Cron('1 0 1 * *', opts, () =>
        runner.runLocked('monthly-reset', 60 * 60_000, () => monthlyResetJob(ctx)),
      ),
      new Cron('*/5 * * * *', opts, () =>
        runner.runLocked('maintenance', 4 * 60_000, () => maintenanceJob(ctx)),
      ),
      new Cron('30 3 * * *', opts, () => runner.runLocked('retention', 30 * 60_000, () => retentionJob(ctx))),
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
    if (shuttingDown) return;
    shuttingDown = true;
    runner.stop();
    // Hard cap: closing the pool waits for checked-out connections; never hang a deploy on it.
    setTimeout(() => {
      logger.warn('worker shutdown timed out; exiting');
      process.exit(0);
    }, ctx.env.SHUTDOWN_TIMEOUT_MS + 5_000).unref();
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
