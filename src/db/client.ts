import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import type { Database } from './types.js';

// Return BIGINT as string (exact) and DATE as 'YYYY-MM-DD' (no timezone shifts).
pg.types.setTypeParser(1082, (v) => v);

export type DB = Kysely<Database>;

export function createDb(databaseUrl: string, poolMax: number): { db: DB; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: process.env.SERVICE_NAME ?? 'app-host',
  });
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  return { db, pool };
}

export async function pingDb(db: DB): Promise<void> {
  await sql`select 1`.execute(db);
}
