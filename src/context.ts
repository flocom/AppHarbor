import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Env } from './config/env.js';
import type { AppRegistry } from './config/registry.js';
import type { DB } from './db/client.js';
import type { KeyRing } from './lib/crypto.js';

/** Shared dependencies, created once per process and passed explicitly (easy to test). */
export interface Ctx {
  env: Env;
  db: DB;
  pool: pg.Pool;
  redis: Redis;
  registry: AppRegistry;
  ring: KeyRing;
  /** Injected for tests; defaults to global fetch. */
  fetch: typeof fetch;
  now: () => Date;
}
