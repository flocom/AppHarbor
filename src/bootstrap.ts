import { resolve } from 'node:path';
import type { Ctx } from './context.js';
import { env as loadEnv } from './config/env.js';
import { AppRegistry } from './config/registry.js';
import { createDb } from './db/client.js';
import { createRedis } from './lib/redis.js';
import { keyRingFrom } from './lib/crypto.js';
import { logger } from './lib/logger.js';
import type { LoadedApp } from './config/app-schema.js';

export async function createContext(overrides: Partial<Ctx> = {}): Promise<Ctx> {
  const env = overrides.env ?? loadEnv();
  const { db, pool } =
    overrides.db && overrides.pool
      ? { db: overrides.db, pool: overrides.pool }
      : createDb(env.DATABASE_URL, env.PG_POOL_MAX, {
          onRetry: (info) => logger.warn(info, 'postgres unavailable, retrying (failover?)'),
          statementTimeoutMs: env.PG_STATEMENT_TIMEOUT_MS,
          idleInTransactionTimeoutMs: env.PG_IDLE_IN_TX_TIMEOUT_MS,
        });
  const redis =
    overrides.redis ??
    createRedis(env.REDIS_URL, {
      onReconnect: (info) => logger.warn(info, 'redis connection lost, reconnecting'),
    });
  const registry = overrides.registry ?? new AppRegistry(resolve(env.APPS_DIR));
  return {
    env,
    db,
    pool,
    redis,
    registry,
    ring: keyRingFrom(env.TOKEN_ENCRYPTION_KEYS),
    fetch: overrides.fetch ?? globalThis.fetch.bind(globalThis),
    now: overrides.now ?? (() => new Date()),
  };
}

/** Mirror loaded configs into the `apps` table (informational / for SQL reporting). */
export async function mirrorApps(ctx: Ctx, apps: Iterable<LoadedApp>): Promise<void> {
  const slugs: string[] = [];
  for (const a of apps) {
    slugs.push(a.config.slug);
    const row = {
      name: a.config.name,
      client_id: a.config.client_id,
      api_version: a.config.api_version,
      config: JSON.stringify(a.config),
      config_hash: a.hash,
      active: true,
      updated_at: new Date(),
    };
    await ctx.db
      .insertInto('apps')
      .values({ slug: a.config.slug, ...row })
      .onConflict((oc) => oc.column('slug').doUpdateSet(row))
      .execute();
  }
  let q = ctx.db.updateTable('apps').set({ active: false, updated_at: new Date() });
  if (slugs.length) q = q.where('slug', 'not in', slugs);
  await q.execute();
}

export async function closeContext(ctx: Ctx): Promise<void> {
  await ctx.registry.close().catch(() => undefined);
  ctx.redis.disconnect();
  await ctx.db.destroy().catch((e) => logger.warn({ err: e }, 'db close failed'));
}
