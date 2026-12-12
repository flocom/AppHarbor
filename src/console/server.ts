import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createDb } from '../db/client.js';
import { keyRingFrom } from '../lib/crypto.js';
import { sleep, startDraining } from '../lib/lifecycle.js';
import { logger } from '../lib/logger.js';
import { createRedis } from '../lib/redis.js';
import { buildConsoleApp, buildUnconfiguredApp } from './app.js';
import type { ConsoleCtx } from './context.js';
import { loadConsoleEnv, type ConsoleEnv } from './env.js';
import { createAccessVerifier, insecureDevVerifier } from './lib/access-jwt.js';
import { CLOUDFLARE_API, CloudflareApi } from '../platform/shared/cloudflare.js';
import { GITHUB_API, GithubClient } from './lib/github.js';
import { loadStatic } from './static.js';
import { sweepSessions } from './routes/auth.js';
import { sweepApprovals } from './services/approvals.js';

export function createConsoleContext(env: ConsoleEnv, overrides: Partial<ConsoleCtx> = {}): ConsoleCtx {
  const { db, pool } =
    overrides.db && overrides.pool
      ? { db: overrides.db, pool: overrides.pool }
      : createDb(env.DATABASE_URL, env.PG_POOL_MAX);
  const log = logger.child({ service: 'console' });
  const access =
    overrides.access ??
    (env.accessDisabled
      ? insecureDevVerifier(env.CONSOLE_DEV_ACCESS_EMAIL!)
      : createAccessVerifier({
          teamDomain: env.CF_ACCESS_TEAM_DOMAIN!,
          audience: env.CF_ACCESS_AUD!,
          onError: (reason) =>
            reason.startsWith('jwks')
              ? log.warn({ reason }, 'cloudflare access keys unavailable (last good keys kept)')
              : log.debug({ reason }, 'access jwt rejected'),
        }));
  return {
    env,
    db,
    pool,
    redis: overrides.redis ?? createRedis(env.REDIS_URL),
    ring: keyRingFrom(env.TOKEN_ENCRYPTION_KEYS),
    access,
    github:
      overrides.github ??
      new GithubClient(globalThis.fetch.bind(globalThis), env.GITHUB_API_BASE ?? GITHUB_API),
    cloudflare:
      overrides.cloudflare ??
      new CloudflareApi(globalThis.fetch.bind(globalThis), env.CLOUDFLARE_API_BASE ?? CLOUDFLARE_API, {
        userAgent: 'appharbor-console',
      }),
    now: overrides.now ?? (() => new Date()),
  };
}

export function defaultStaticDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), 'public');
}

/**
 * Invalid configuration: keep the container healthy but refuse everything (see
 * buildUnconfiguredApp), and keep saying why in the logs until the operator fixes `.env`.
 */
function serveUnconfigured(reason: string): void {
  const log = logger.child({ service: 'console' });
  const port = Number(process.env.CONSOLE_PORT);
  const message =
    'console NOT CONFIGURED: every request is refused (503) until .env is fixed and the console restarted';
  log.error({ reason }, message);
  setInterval(() => log.error({ reason }, message), 5 * 60_000).unref();
  const server = serve({
    fetch: buildUnconfiguredApp().fetch,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 3100,
    hostname: '0.0.0.0',
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

async function main(): Promise<void> {
  let env: ConsoleEnv;
  try {
    env = loadConsoleEnv();
  } catch (e) {
    serveUnconfigured((e as Error).message);
    return;
  }
  const log = logger.child({ service: 'console' });
  if (env.accessDisabled)
    log.warn(
      { email: env.CONSOLE_DEV_ACCESS_EMAIL },
      'INSECURE: Cloudflare Access verification is DISABLED (CONSOLE_DEV_INSECURE_NO_ACCESS=1). Development only.',
    );
  const ctx = createConsoleContext(env);
  const staticDir = env.CONSOLE_STATIC_DIR ?? defaultStaticDir();
  const bundle = loadStatic(staticDir);
  if (!bundle.index) log.error({ staticDir }, 'console front-end not found; run npm run build');
  const app = buildConsoleApp(ctx, bundle);
  const server = serve({ fetch: app.fetch, port: env.CONSOLE_PORT, hostname: '0.0.0.0' }, (info) =>
    log.info(
      { port: info.port, hostname: env.CONSOLE_HOSTNAME, origin: env.origin, access: !env.accessDisabled },
      'console listening',
    ),
  );
  // Hourly cleanup of dead sessions (never blocks requests; errors only logged).
  const sweep = () =>
    void sweepSessions(ctx)
      .then((n) => n && log.info({ deleted: n }, 'expired console sessions removed'))
      .then(() => sweepApprovals(ctx))
      .catch((e: unknown) => log.warn({ err: (e as Error).message }, 'session cleanup failed'));
  setTimeout(sweep, 60_000).unref();
  setInterval(sweep, 3600_000).unref();
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), env.DRAIN_DELAY_MS + env.SHUTDOWN_TIMEOUT_MS).unref();
    startDraining();
    await sleep(env.DRAIN_DELAY_MS);
    await new Promise<void>((done) => {
      server.close(() => done());
      (server as unknown as { closeIdleConnections?: () => void }).closeIdleConnections?.();
    });
    ctx.redis.disconnect();
    await ctx.db.destroy().catch(() => undefined);
    log.info('console stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    logger.fatal({ err: err instanceof Error ? err.message : err }, 'console failed to start');
    process.exit(1);
  });
}
