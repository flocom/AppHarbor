import { describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { createDb } from '../../src/db/client.js';

const URL = process.env.TEST_DATABASE_URL ?? 'postgres://apphost:apphost@127.0.0.1:55432/apphost_test';

/**
 * A statement stuck on a lock (or a runaway query) must not hold one of the few pooled
 * connections forever: with PG_POOL_MAX=5 a handful of them exhausts the pool and every request
 * fails. Same for a transaction left idle.
 */
describe('database timeouts', () => {
  it('cancels a statement running longer than statementTimeoutMs (not retried)', async () => {
    const { db } = createDb(URL, 1, { statementTimeoutMs: 300 });
    try {
      const start = Date.now();
      await expect(sql`select pg_sleep(3)`.execute(db)).rejects.toMatchObject({ code: '57014' });
      expect(Date.now() - start).toBeLessThan(2000);
      // the connection is still usable afterwards
      expect((await sql<{ x: number }>`select 1 as x`.execute(db)).rows[0]?.x).toBe(1);
    } finally {
      await db.destroy();
    }
  });

  it('sets idle_in_transaction_session_timeout on application sessions', async () => {
    const { db } = createDb(URL, 1, { statementTimeoutMs: 30_000, idleInTransactionTimeoutMs: 60_000 });
    try {
      const r = await sql<{
        v: string;
      }>`select current_setting('idle_in_transaction_session_timeout') as v`.execute(db);
      expect(r.rows[0]?.v).toBe('1min');
    } finally {
      await db.destroy();
    }
  });
});
