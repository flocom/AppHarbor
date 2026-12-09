import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import {
  backoffDelay,
  classifyPgError,
  isIdempotentStatement,
  ResilientPool,
  type RawPool,
} from '../../src/db/retry.js';
import { isRedisFailoverError, redisOptions, redisRetryDelay } from '../../src/lib/redis.js';

const pgErr = (code: string, message = 'x') => Object.assign(new Error(message), { code });

describe('classifyPgError', () => {
  it('treats server-side "not executed" errors as safe', () => {
    for (const code of ['57P01', '57P02', '57P03', '25006', '08000', '08001', '08004']) {
      expect(classifyPgError(pgErr(code))).toBe('safe');
    }
  });
  it('treats broken connections as ambiguous', () => {
    expect(classifyPgError(pgErr('08006'))).toBe('ambiguous');
    expect(classifyPgError(pgErr('08003'))).toBe('ambiguous');
    expect(classifyPgError(pgErr('ECONNRESET'))).toBe('ambiguous');
    expect(classifyPgError(new Error('Connection terminated unexpectedly'))).toBe('ambiguous');
  });
  it('treats connect-phase errors as safe', () => {
    expect(classifyPgError(pgErr('ECONNREFUSED'))).toBe('safe');
    expect(classifyPgError(pgErr('EAI_AGAIN'))).toBe('safe');
    expect(classifyPgError(new Error('timeout exceeded when trying to connect'))).toBe('safe');
  });
  it('never retries application errors', () => {
    expect(classifyPgError(pgErr('23505'))).toBe(false); // unique_violation
    expect(classifyPgError(pgErr('40001'))).toBe(false); // serialization_failure: caller decides
    expect(classifyPgError(pgErr('42P01'))).toBe(false);
    expect(classifyPgError(new Error('boom'))).toBe(false);
    expect(classifyPgError(null)).toBe(false);
    expect(classifyPgError('57P01')).toBe(false);
  });
});

describe('isIdempotentStatement', () => {
  it('accepts reads and upserts', () => {
    expect(isIdempotentStatement('select 1')).toBe(true);
    expect(isIdempotentStatement('  /* kysely */ SELECT * from apps where slug = $1')).toBe(true);
    expect(isIdempotentStatement('-- c\nshow server_version')).toBe(true);
    expect(isIdempotentStatement('with x as (select 1) select * from x')).toBe(true);
    expect(
      isIdempotentStatement('insert into webhook_events (a) values ($1) on conflict (a) do nothing'),
    ).toBe(true);
  });
  it('rejects writes and side-effecting reads', () => {
    expect(isIdempotentStatement('insert into t values (1)')).toBe(false);
    expect(isIdempotentStatement('update t set a = a + 1')).toBe(false);
    expect(isIdempotentStatement('delete from t')).toBe(false);
    expect(isIdempotentStatement('with d as (delete from t returning *) select * from d')).toBe(false);
    expect(isIdempotentStatement("select nextval('s')")).toBe(false);
    expect(isIdempotentStatement('select pg_advisory_lock(1)')).toBe(false);
  });
});

describe('backoff', () => {
  it('grows exponentially, is capped and jittered', () => {
    expect(backoffDelay(0, 100, 2000, () => 0.5)).toBe(100);
    expect(backoffDelay(3, 100, 2000, () => 0.5)).toBe(800);
    expect(backoffDelay(10, 100, 2000, () => 0.5)).toBe(2000);
    expect(backoffDelay(10, 100, 2000, () => 0)).toBe(1500);
    expect(backoffDelay(10, 100, 2000, () => 1)).toBe(2500);
  });
});

/** Fake pg.Pool whose clients fail according to a script. */
function fakePool(script: Array<Error | 'ok'>, connectFailures: Error[] = []) {
  const released: Array<boolean | Error | undefined> = [];
  const queries: string[] = [];
  let connects = 0;
  const raw: RawPool = {
    async connect() {
      connects++;
      const f = connectFailures.shift();
      if (f) throw f;
      return {
        async query(text: string) {
          queries.push(text);
          const step = script.shift() ?? 'ok';
          if (step !== 'ok') throw step;
          return { rows: [{ ok: 1 }], rowCount: 1 } as unknown as pg.QueryResult;
        },
        release(d?: boolean | Error) {
          released.push(d);
        },
      } as unknown as pg.PoolClient;
    },
    async end() {},
  };
  const pool = new ResilientPool(raw, { sleep: async () => {}, retryWindowMs: 10_000 });
  return { pool, released, queries, connects: () => connects };
}

describe('ResilientPool', () => {
  it('retries connect on connectivity errors', async () => {
    const f = fakePool([], [pgErr('ECONNREFUSED'), pgErr('57P03')]);
    const c = await f.pool.connect();
    expect(f.connects()).toBe(3);
    await c.query('select 1');
    c.release();
    expect(f.released.at(-1)).toBeUndefined();
  });

  it('gives up connecting after the retry window', async () => {
    let t = 0;
    const raw: RawPool = {
      connect: async () => {
        t += 6_000;
        throw pgErr('ECONNREFUSED');
      },
      end: async () => {},
    };
    const pool = new ResilientPool(raw, { sleep: async () => {}, now: () => t, retryWindowMs: 10_000 });
    await expect(pool.connect()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('does not retry connect on auth errors', async () => {
    const f = fakePool([], [pgErr('28P01')]);
    await expect(f.pool.connect()).rejects.toMatchObject({ code: '28P01' });
  });

  it('re-runs a write on a fresh connection after a safe error (57P01, 25006)', async () => {
    const f = fakePool([pgErr('57P01'), pgErr('25006'), 'ok']);
    const c = await f.pool.connect();
    await expect(c.query('insert into t values (1)', [])).resolves.toMatchObject({ rowCount: 1 });
    expect(f.queries).toHaveLength(3);
    expect(f.connects()).toBe(3);
    // the two dead clients were destroyed
    expect(f.released.filter((r) => r instanceof Error)).toHaveLength(2);
  });

  it('re-runs an idempotent statement after an ambiguous error but not a plain write', async () => {
    const a = fakePool([new Error('Connection terminated unexpectedly'), 'ok']);
    const ca = await a.pool.connect();
    await expect(ca.query('select 1')).resolves.toBeTruthy();

    const b = fakePool([new Error('Connection terminated unexpectedly')]);
    const cb = await b.pool.connect();
    await expect(cb.query('insert into t values (1)')).rejects.toThrow(/terminated/);
    cb.release();
    expect(b.released.at(-1)).toBe(true); // broken connection destroyed
  });

  it('never retries inside a transaction, but retries BEGIN itself', async () => {
    const f = fakePool([pgErr('57P01'), 'ok', 'ok', pgErr('57P01')]);
    const c = await f.pool.connect();
    await c.query('begin'); // first attempt fails, retried on a new connection
    await c.query('select 1');
    await expect(c.query('update t set a = 1')).rejects.toMatchObject({ code: '57P01' });
    c.release();
    expect(f.released.at(-1)).toBe(true);
    expect(f.queries).toEqual(['begin', 'begin', 'select 1', 'update t set a = 1']);
  });

  it('leaves application errors untouched and keeps the connection', async () => {
    const f = fakePool([pgErr('23505')]);
    const c = await f.pool.connect();
    await expect(c.query('insert into t values (1)')).rejects.toMatchObject({ code: '23505' });
    c.release();
    expect(f.released.at(-1)).toBeUndefined();
    expect(f.connects()).toBe(1);
  });

  it('reports retries without SQL parameters', async () => {
    const onRetry = vi.fn();
    const raw = fakePool([pgErr('57P01'), 'ok']);
    const pool = new ResilientPool(raw.pool.raw, { sleep: async () => {}, onRetry });
    const c = await pool.connect();
    await c.query('insert into t values ($1)', ['secret']);
    expect(onRetry).toHaveBeenCalledWith({ phase: 'query', attempt: 0, kind: 'safe', code: '57P01' });
    expect(JSON.stringify(onRetry.mock.calls)).not.toContain('secret');
  });
});

describe('checked-out client errors', () => {
  it('attaches an error listener so a dying server cannot crash the process', async () => {
    const listeners: string[] = [];
    const client = {
      on: (ev: string) => listeners.push(ev),
      query: async () => ({ rows: [] }),
      release: () => {},
    } as unknown as pg.PoolClient;
    const pool = new ResilientPool({ connect: async () => client, end: async () => {} });
    await pool.connect();
    await pool.connect(); // same client again (pooled): only one listener
    expect(listeners).toEqual(['error']);
  });
});

describe('redis failover options', () => {
  it('reconnects on READONLY and friends, not on other errors', () => {
    const o = redisOptions();
    expect(isRedisFailoverError(new Error("READONLY You can't write against a read only replica."))).toBe(
      true,
    );
    expect(isRedisFailoverError(new Error('LOADING Redis is loading the dataset in memory'))).toBe(true);
    expect(isRedisFailoverError(new Error('WRONGTYPE Operation against a key'))).toBe(false);
    expect(o.reconnectOnError?.(new Error('READONLY x'))).toBe(2);
    expect(o.reconnectOnError?.(new Error('ERR syntax'))).toBe(false);
    expect(o.enableOfflineQueue).toBe(true);
    expect(o.maxRetriesPerRequest).toBe(20);
  });
  it('backs off exponentially up to 1 s and never gives up', () => {
    expect(redisRetryDelay(1, () => 0.5)).toBe(50);
    expect(redisRetryDelay(4, () => 0.5)).toBe(400);
    expect(redisRetryDelay(50, () => 0.5)).toBe(1000);
    const o = redisOptions();
    expect(typeof o.retryStrategy?.(1000)).toBe('number');
  });
});
