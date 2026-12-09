import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type pg from 'pg';
import { logger } from '../lib/logger.js';
import { ResilientPool } from './retry.js';

/**
 * Minimal versioned SQL migration runner: applies migrations/NNNN_name.sql in order,
 * each in its own transaction, under a Postgres advisory lock (safe when several
 * processes boot at once). Applied files are recorded with their checksum; editing an
 * applied migration is refused.
 */
const LOCK_KEY = 727_272_001;

export async function migrate(pool: pg.Pool, dir: string): Promise<string[]> {
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  // Wait for the primary across a failover / first boot, but keep ONE session for the whole run
  // (the advisory lock belongs to it): statements are never moved to another connection.
  const client = await new ResilientPool(pool, {
    onRetry: (i) => logger.warn(i, 'postgres unavailable for migrations, retrying'),
  }).rawConnect(Date.now() + 60_000);
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations',
    );
    const done = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const file of files) {
      const sqlText = readFileSync(join(dir, file), 'utf8');
      const checksum = createHash('sha256').update(sqlText).digest('hex');
      const prev = done.get(file);
      if (prev) {
        if (prev !== checksum) throw new Error(`Migration ${file} was modified after being applied`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sqlText);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(e as Error).message}`, { cause: e });
      }
      applied.push(file);
      logger.info({ migration: file }, 'migration applied');
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
  return applied;
}
