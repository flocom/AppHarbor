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

export interface MigrateOptions {
  /**
   * lock_timeout of each migration transaction. An ALTER TABLE waiting for its ACCESS EXCLUSIVE
   * lock behind a long transaction would otherwise make every later query on that table wait
   * behind it (users blocked) for as long as that transaction lasts. Default 5 s.
   */
  lockTimeoutMs?: number;
  /** Attempts per migration when its lock could not be taken in time (55P03). Default 12. */
  attempts?: number;
  /** First delay between attempts (doubled, capped at 30 s). Default 1 s. */
  retryDelayMs?: number;
  /** Maximum wait for the migration advisory lock held by another booting process. Default 10 min. */
  advisoryLockWaitMs?: number;
}

const LOCK_NOT_AVAILABLE = '55P03';

export async function migrate(pool: pg.Pool, dir: string, opts: MigrateOptions = {}): Promise<string[]> {
  const lockTimeoutMs = Math.max(1, Math.floor(opts.lockTimeoutMs ?? 5_000));
  const attempts = Math.max(1, opts.attempts ?? 12);
  const retryDelayMs = opts.retryDelayMs ?? 1_000;
  const advisoryLockWaitMs = opts.advisoryLockWaitMs ?? 10 * 60_000;
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  // Wait for the primary across a failover / first boot, but keep ONE session for the whole run
  // (the advisory lock belongs to it): statements are never moved to another connection.
  const client = await new ResilientPool(pool, {
    onRetry: (i) => logger.warn(i, 'postgres unavailable for migrations, retrying'),
  }).rawConnect(Date.now() + 60_000);
  const applied: string[] = [];
  let locked = false;
  let broken = false;
  try {
    // Migrations may legitimately run long: never inherit a pool-wide statement timeout.
    await client.query('SET statement_timeout = 0');
    // Bounded wait for the other booting colour (never hang a deploy forever).
    const lockDeadline = Date.now() + advisoryLockWaitMs;
    for (;;) {
      const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [
        LOCK_KEY,
      ]);
      if (rows[0]?.ok) break;
      if (Date.now() >= lockDeadline) throw new Error('timed out waiting for the migration lock');
      await sleep(Math.min(250, Math.max(0, lockDeadline - Date.now())));
    }
    locked = true;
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
      for (let attempt = 1; ; attempt++) {
        await client.query('BEGIN');
        try {
          await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
          await client.query(sqlText);
          await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
            file,
            checksum,
          ]);
          await client.query('COMMIT');
          break;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {
            broken = true;
          });
          const code = (e as { code?: unknown }).code;
          if (code === LOCK_NOT_AVAILABLE && attempt < attempts && !broken) {
            const wait = Math.min(30_000, retryDelayMs * 2 ** (attempt - 1));
            logger.warn({ migration: file, attempt, wait_ms: wait }, 'migration lock busy; retrying');
            await sleep(wait);
            continue;
          }
          throw new Error(`Migration ${file} failed: ${(e as Error).message}`, { cause: e });
        }
      }
      applied.push(file);
      logger.info({ migration: file }, 'migration applied');
    }
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    // A connection whose ROLLBACK failed is in an unknown state: never return it to the pool.
    client.release(broken ? true : undefined);
  }
  return applied;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
