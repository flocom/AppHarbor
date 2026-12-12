import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { DB } from '../db/client.js';
import type { KeyRing } from '../lib/crypto.js';
import type { ConsoleEnv } from './env.js';
import type { AccessVerifier } from './lib/access-jwt.js';
import type { CloudflareApi } from '../platform/shared/cloudflare.js';
import type { GithubClient } from './lib/github.js';

export interface ConsoleCtx {
  env: ConsoleEnv;
  db: DB;
  pool: pg.Pool;
  redis: Redis;
  ring: KeyRing;
  access: AccessVerifier;
  github: GithubClient;
  cloudflare: CloudflareApi;
  now: () => Date;
}
