import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type pg from 'pg';
import type { DB } from '../db/client.js';
import type { KeyRing } from '../lib/crypto.js';
import { GITHUB_API, GithubClient } from '../console/lib/github.js';
import { createDb } from '../db/client.js';
import { keyRingFrom } from '../lib/crypto.js';
import { createRedis } from '../lib/redis.js';
import type { McpEnv } from './env.js';
import type { Principal } from './oauth/grants.js';

export interface McpCtx {
  env: McpEnv;
  db: DB;
  pool: pg.Pool;
  redis: Redis;
  ring: KeyRing;
  github: GithubClient;
  now: () => Date;
}

export interface McpHonoEnv {
  Variables: {
    log: Logger;
    requestId: string;
    ip: string;
    principal: Principal;
  };
}

export function createMcpContext(env: McpEnv, overrides: Partial<McpCtx> = {}): McpCtx {
  const { db, pool } =
    overrides.db && overrides.pool
      ? { db: overrides.db, pool: overrides.pool }
      : createDb(env.DATABASE_URL, env.PG_POOL_MAX);
  return {
    env,
    db,
    pool,
    redis: overrides.redis ?? createRedis(env.REDIS_URL),
    ring: overrides.ring ?? keyRingFrom(env.TOKEN_ENCRYPTION_KEYS),
    github:
      overrides.github ??
      new GithubClient(globalThis.fetch.bind(globalThis), env.GITHUB_API_BASE ?? GITHUB_API),
    now: overrides.now ?? (() => new Date()),
  };
}
