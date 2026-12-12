/**
 * MCP server entry point (compose service `mcp`, role `mcp`): remote MCP endpoint and OAuth
 * authorization server for claude.ai. Like the console it never touches Docker: actions are
 * `platform_jobs` rows, state is read from `platform_status`.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { sweepApprovals } from '../console/services/approvals.js';
import { sleep, startDraining } from '../lib/lifecycle.js';
import { logger } from '../lib/logger.js';
import { buildMcpApp } from '../mcp/app.js';
import { createMcpContext } from '../mcp/context.js';
import { loadMcpEnv, type McpEnv } from '../mcp/env.js';
import { sweepOAuth } from '../mcp/oauth/grants.js';

process.env.SERVICE_NAME ??= 'mcp';

async function main(): Promise<void> {
  const log = logger.child({ service: 'mcp' });
  let env: McpEnv;
  try {
    env = loadMcpEnv();
  } catch (e) {
    // Fail closed and loudly: a misconfigured MCP server must not serve anything.
    log.fatal({ reason: (e as Error).message }, 'mcp NOT CONFIGURED: refusing to start');
    await sleep(30_000); // avoid a tight restart loop
    process.exit(1);
  }
  const ctx = createMcpContext(env);
  const { app, close } = buildMcpApp(ctx);
  const server = serve({ fetch: app.fetch, port: env.MCP_PORT, hostname: '0.0.0.0' }, (info) =>
    log.info({ port: info.port, issuer: env.issuer, resource: env.resource }, 'mcp listening'),
  );
  const sweep = () =>
    void Promise.all([sweepOAuth(ctx.db, ctx.now()), sweepApprovals(ctx)]).catch((e: unknown) =>
      log.warn({ err: (e as Error).message }, 'mcp cleanup failed'),
    );
  setTimeout(sweep, 60_000).unref();
  setInterval(sweep, 600_000).unref();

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
    await close().catch(() => undefined);
    ctx.redis.disconnect();
    await ctx.db.destroy().catch(() => undefined);
    log.info('mcp stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    logger.fatal({ err: err instanceof Error ? err.message : err }, 'mcp failed to start');
    process.exit(1);
  });
}
