import { Kysely, PostgresDialect, sql, type PostgresPool } from 'kysely';
import pg from 'pg';
import { ResilientPool, type RetryOptions } from './retry.js';
import type { Database } from './types.js';

// Return BIGINT as string (exact) and DATE as 'YYYY-MM-DD' (no timezone shifts).
pg.types.setTypeParser(1082, (v) => v);

export type DB = Kysely<Database>;

export interface CreateDbOptions {
  /** How long connects/statements keep retrying across a failover. Env PG_RETRY_WINDOW_MS. */
  retryWindowMs?: number;
  onRetry?: RetryOptions['onRetry'];
  /**
   * Server-side statement_timeout for every session of this pool (0/undefined = none). Bounds a
   * statement stuck on a lock so it cannot pin one of the few pooled connections forever.
   * Migrations clear it on their own session.
   */
  statementTimeoutMs?: number;
  /** Server-side idle_in_transaction_session_timeout (a transaction left open is aborted). */
  idleInTransactionTimeoutMs?: number;
}

/**
 * `db` (Kysely) goes through the failover-tolerant pool (see retry.ts).
 * `pool` is the raw pg.Pool, for code that manages its own session (migrations hold an
 * advisory lock on one connection and must not be transparently moved to another one).
 */
export function createDb(
  databaseUrl: string,
  poolMax: number,
  opts: CreateDbOptions = {},
): { db: DB; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    // Detect a vanished primary on idle connections (HAProxy also cuts them on failover).
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    application_name: process.env.SERVICE_NAME ?? 'app-host',
    ...(opts.statementTimeoutMs ? { statement_timeout: opts.statementTimeoutMs } : {}),
    ...(opts.idleInTransactionTimeoutMs
      ? { idle_in_transaction_session_timeout: opts.idleInTransactionTimeoutMs }
      : {}),
  });
  // An idle client whose server went away emits 'error' on the pool; without a listener this
  // would crash the process. The client is already removed from the pool by pg.
  pool.on('error', () => {});
  const envWindow = Number(process.env.PG_RETRY_WINDOW_MS);
  const resilient = new ResilientPool(pool, {
    retryWindowMs: opts.retryWindowMs ?? (Number.isFinite(envWindow) && envWindow > 0 ? envWindow : 30_000),
    onRetry: opts.onRetry,
  });
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: resilient as unknown as PostgresPool }),
  });
  return { db, pool };
}

export async function pingDb(db: DB): Promise<void> {
  await sql`select 1`.execute(db);
}
