import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from '../../src/db/migrate.js';

const BASE = process.env.TEST_DATABASE_URL ?? 'postgres://apphost:apphost@127.0.0.1:55432/apphost_test';
const SCHEMA = `migtest_${process.pid}`;
const url = (schema: string) =>
  `${BASE}${BASE.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`;

/**
 * Blue and green both run migrations at boot, while the live colour keeps serving. A migration
 * must never queue an ACCESS EXCLUSIVE lock behind a long transaction indefinitely: every query
 * on that table would wait behind it (users blocked), and the booting colour would hang.
 */
describe('migration locking', () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let dir: string;
  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: url(SCHEMA), max: 4 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    await admin.query(`CREATE TABLE ${SCHEMA}.big (id int)`);
    pool = new pg.Pool({ connectionString: url(SCHEMA), max: 2 });
    dir = mkdtempSync(join(tmpdir(), 'mig-'));
    writeFileSync(join(dir, '0001_add_column.sql'), 'ALTER TABLE big ADD COLUMN c int;');
  });
  afterAll(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
    await admin.end();
  });

  it('gives up on a table lock instead of blocking readers behind it, then succeeds later', async () => {
    const holder = await admin.connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT * FROM ${SCHEMA}.big`); // long-running reader holds ACCESS SHARE
    const start = Date.now();
    const run = migrate(pool, dir, { lockTimeoutMs: 300, attempts: 2, retryDelayMs: 50 });
    run.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    // A reader arriving while the migration waits must not be stuck behind it.
    const reader = await admin.connect();
    await reader.query("SET statement_timeout = '3s'");
    const readStart = Date.now();
    await reader.query(`SELECT * FROM ${SCHEMA}.big`);
    expect(Date.now() - readStart).toBeLessThan(2000);
    reader.release();
    await expect(run).rejects.toThrow(/lock/i);
    expect(Date.now() - start).toBeLessThan(5000);
    await holder.query('COMMIT');
    holder.release();
    expect(await migrate(pool, dir, { lockTimeoutMs: 300 })).toEqual(['0001_add_column.sql']);
  });

  it('bounds the wait for the migration advisory lock', async () => {
    const other = await admin.connect();
    await other.query('SELECT pg_advisory_lock(727272001)');
    try {
      const start = Date.now();
      await expect(migrate(pool, dir, { advisoryLockWaitMs: 500 })).rejects.toThrow(/migration lock/);
      expect(Date.now() - start).toBeLessThan(3000);
    } finally {
      await other.query('SELECT pg_advisory_unlock(727272001)');
      other.release();
    }
  });
});
