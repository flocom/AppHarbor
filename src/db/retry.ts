/**
 * Failover-tolerant PostgreSQL access.
 *
 * The app talks to `pg:5432`, an HAProxy that always points at the current Patroni primary.
 * During a switchover / failover / rolling update the primary goes away for a few seconds
 * (planned switchover) up to ~TTL seconds (crash). This module makes those windows invisible
 * to callers whenever that is provably safe:
 *
 *  - Opening a connection is always retried (with exponential backoff and jitter) while the
 *    error is a connectivity error, until `retryWindowMs` elapses.
 *  - A statement that fails is retried on a fresh connection only OUTSIDE a transaction, and
 *    only when re-running it cannot apply a write twice:
 *      * `safe` errors: the server tells us the statement was not executed or was rolled back
 *        (57P01/57P02/57P03 shutdown, 25006 read-only replica, 08000/08001/08004 connect, …).
 *      * `ambiguous` errors: the socket died mid-flight (ECONNRESET, "Connection terminated
 *        unexpectedly", 08003/08006); the statement may or may not have been committed. These
 *        are retried only for idempotent statements (SELECT/SHOW/VALUES, WITH without DML, or
 *        any statement using ON CONFLICT, which the code base uses for every webhook/state upsert).
 *  - Inside a transaction nothing is retried except BEGIN itself (nothing has happened yet); the
 *    broken connection is destroyed instead of being returned to the pool.
 */
import type pg from 'pg';

export type RetryKind = 'safe' | 'ambiguous';

/** SQLSTATEs meaning "this statement did not take effect; the session is unusable or read-only". */
const SAFE_SQLSTATES = new Set([
  '57P01', // admin_shutdown (Patroni restart/demote, pg_terminate_backend by a switchover)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (starting up / shutting down / in recovery)
  '25006', // read_only_sql_transaction (we reached a demoted primary / replica)
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
]);
/** SQLSTATEs where the connection broke and the outcome of the statement is unknown. */
const AMBIGUOUS_SQLSTATES = new Set([
  '08003', // connection_does_not_exist
  '08006', // connection_failure
]);
/** Node socket errors raised before anything was sent (connect phase). */
const CONNECT_ERRNOS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
/** Node socket errors raised mid-flight. */
const SOCKET_ERRNOS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED']);
const SOCKET_MESSAGES = [
  /connection terminated unexpectedly/i,
  /connection terminated/i,
  /client has encountered a connection error and is not queryable/i,
  /server closed the connection unexpectedly/i,
];
const CONNECT_MESSAGES = [/timeout exceeded when trying to connect/i, /connection timeout/i];

/** Classifies an error thrown by `pg`. Returns false when the error must not be retried. */
export function classifyPgError(err: unknown): RetryKind | false {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  if (SAFE_SQLSTATES.has(code)) return 'safe';
  if (AMBIGUOUS_SQLSTATES.has(code)) return 'ambiguous';
  if (CONNECT_ERRNOS.has(code)) return 'safe';
  if (SOCKET_ERRNOS.has(code)) return 'ambiguous';
  if (CONNECT_MESSAGES.some((r) => r.test(message))) return 'safe';
  if (SOCKET_MESSAGES.some((r) => r.test(message))) return 'ambiguous';
  return false;
}

const DML =
  /\b(insert|update|delete|merge|truncate|copy|call|do|lock|alter|create|drop|grant|revoke|vacuum|refresh|notify|set|reset|discard)\b/i;

/** True when running the statement twice has the same effect as running it once. */
export function isIdempotentStatement(text: string): boolean {
  const sql = stripLeadingComments(text);
  if (/\bon\s+conflict\b/i.test(sql)) return true;
  if (/^(select|show|values|explain|table)\b/i.test(sql)) {
    // SELECT … FOR UPDATE outside a transaction only takes a lock for its own duration.
    return !/\b(nextval|setval|pg_advisory_lock|pg_advisory_xact_lock|pg_terminate_backend|set_config)\s*\(/i.test(
      sql,
    );
  }
  if (/^with\b/i.test(sql)) return !DML.test(sql);
  return false;
}

type TxVerb = 'begin' | 'end' | null;
function txVerb(text: string): TxVerb {
  const sql = stripLeadingComments(text).toLowerCase();
  if (/^(begin|start\s+transaction)\b/.test(sql)) return 'begin';
  if (/^(commit|rollback|end|abort)\b/.test(sql) && !/^rollback\s+to\b/.test(sql)) return 'end';
  return null;
}

function stripLeadingComments(text: string): string {
  let s = text.trimStart();
  for (;;) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl < 0 ? '' : s.slice(nl + 1).trimStart();
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end < 0 ? '' : s.slice(end + 2).trimStart();
    } else return s;
  }
}

export interface RetryOptions {
  /** Total time a connect or a statement may keep retrying. Default 30 s (Patroni TTL 20 s + margin). */
  retryWindowMs?: number;
  /** First backoff delay. Default 100 ms, doubled up to `maxDelayMs`, with ±25 % jitter. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Called on each retry (for logging; never receives SQL parameters). */
  onRetry?: (info: { phase: 'connect' | 'query'; attempt: number; kind: RetryKind; code?: string }) => void;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function backoffDelay(attempt: number, base: number, max: number, rand = Math.random): number {
  const d = Math.min(max, base * 2 ** attempt);
  return Math.round(d * (0.75 + rand() * 0.5));
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Minimal subset of pg.Pool used here (lets tests inject a fake). */
export interface RawPool {
  connect(): Promise<pg.PoolClient>;
  end(): Promise<void>;
  options?: object;
  Client?: unknown;
}

/**
 * Pool facade for Kysely's PostgresDialect: `connect()` retries, and the returned client retries
 * statements as described above. Use the raw pool for code that manages sessions itself
 * (advisory locks in migrations, LISTEN).
 */
export class ResilientPool {
  readonly retryWindowMs: number;
  private readonly base: number;
  private readonly max: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    readonly raw: RawPool,
    private readonly opts: RetryOptions = {},
  ) {
    this.retryWindowMs = opts.retryWindowMs ?? 30_000;
    this.base = opts.baseDelayMs ?? 100;
    this.max = opts.maxDelayMs ?? 2_000;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  /** Exposed for Kysely (query cancellation uses a control client built from these). */
  get options(): object {
    return this.raw.options ?? {};
  }

  async connect(): Promise<ResilientClient> {
    return new ResilientClient(this, await this.rawConnect(this.now() + this.retryWindowMs));
  }

  end(): Promise<void> {
    return this.raw.end();
  }

  /** @internal */
  async rawConnect(deadline: number): Promise<pg.PoolClient> {
    for (let attempt = 0; ; attempt++) {
      try {
        return guard(await this.raw.connect());
      } catch (err) {
        // Any connectivity error while connecting is safe: nothing was sent.
        if (!classifyPgError(err) || this.now() >= deadline) throw err;
        this.opts.onRetry?.({ phase: 'connect', attempt, kind: 'safe', code: codeOf(err) });
        await this.backoff(attempt, deadline);
      }
    }
  }

  /** @internal */
  async backoff(attempt: number, deadline: number): Promise<void> {
    const wait = Math.max(0, Math.min(backoffDelay(attempt, this.base, this.max), deadline - this.now()));
    await this.sleep(wait);
  }

  /** @internal */
  retryHook(info: Parameters<NonNullable<RetryOptions['onRetry']>>[0]): void {
    this.opts.onRetry?.(info);
  }

  /** @internal */
  clock(): number {
    return this.now();
  }
}

type QueryArgs = [text: string, values?: readonly unknown[]];

export class ResilientClient {
  private inTransaction = false;
  private broken = false;

  constructor(
    private readonly pool: ResilientPool,
    private client: pg.PoolClient,
  ) {}

  /** Backend PID of the current underlying connection (used by Kysely to cancel queries). */
  get processID(): number | undefined {
    return (this.client as unknown as { processID?: number }).processID;
  }

  // Kysely calls query(text, values) for statements and query(cursor) for streaming.
  query(...args: QueryArgs | [cursor: unknown]): Promise<pg.QueryResult> {
    if (typeof args[0] !== 'string') {
      return (this.client.query as (c: unknown) => Promise<pg.QueryResult>)(args[0]);
    }
    return this.run(args[0], (args as QueryArgs)[1]);
  }

  private async run(text: string, values: readonly unknown[] | undefined): Promise<pg.QueryResult> {
    const verb = txVerb(text);
    const deadline = this.pool.clock() + this.pool.retryWindowMs;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.client.query(text, values as unknown[] | undefined);
        if (verb === 'begin') this.inTransaction = true;
        else if (verb === 'end') this.inTransaction = false;
        return res;
      } catch (err) {
        const kind = classifyPgError(err);
        if (!kind) {
          if (verb === 'end') this.inTransaction = false;
          throw err;
        }
        const retryable =
          !this.inTransaction &&
          verb !== 'end' &&
          (kind === 'safe' || isIdempotentStatement(text)) &&
          this.pool.clock() < deadline;
        if (!retryable) {
          // Connection is dead (or points at a replica): never hand it back to the pool.
          this.broken = true;
          this.inTransaction = false;
          throw err;
        }
        this.pool.retryHook({ phase: 'query', attempt, kind, code: codeOf(err) });
        this.client.release(err instanceof Error ? err : true);
        await this.pool.backoff(attempt, deadline);
        this.client = await this.pool.rawConnect(deadline);
      }
    }
  }

  release(destroy?: boolean | Error): void {
    this.client.release(destroy || (this.broken ? true : undefined));
  }
}

/**
 * pg.Pool only listens for 'error' on IDLE clients. A checked-out client whose server dies
 * between two statements emits 'error' with no listener, which crashes the process
 * ("Unhandled 'error' event"). The next query on it fails and is handled (retried) above.
 */
const guarded = new WeakSet<object>();
const ignore = () => {};
function guard(client: pg.PoolClient): pg.PoolClient {
  if (!guarded.has(client) && typeof (client as { on?: unknown }).on === 'function') {
    client.on('error', ignore);
    guarded.add(client);
  }
  return client;
}

function codeOf(err: unknown): string | undefined {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : undefined;
}
