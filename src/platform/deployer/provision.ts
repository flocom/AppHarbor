/**
 * Per-app data provisioning: one PostgreSQL database + role (app_<slug>) and one Redis ACL user
 * (app_<slug>, keys ~app:<slug>:*). Passwords are random, stored encrypted (app_databases,
 * app_redis_users) and only ever handed to the app container through its environment.
 */
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { Redis } from 'ioredis';
import type { DB } from '../../db/client.js';
import { decrypt, encrypt, type KeyRing } from '../../lib/crypto.js';
import { appDbAad, appRedisAad } from '../shared/secrets.js';
import { appDbIdentifier, appRedisKeyPrefix, appRedisUser } from '../shared/validation.js';

const IDENT_RE = /^app_[a-z0-9_]{1,59}$/;
export const APPS_GROUP_ROLE = 'appharbor_apps';

const newPassword = () => randomBytes(32).toString('base64url');

export interface PgProvisioner {
  ensure(appId: string, slug: string): Promise<{ url: string }>;
  drop(appId: string, slug: string): Promise<void>;
  /** True while a database or a role named after the slug exists in the cluster. */
  exists(slug: string): Promise<boolean>;
  /** Warnings about the cluster configuration (shown on the console). */
  audit(): Promise<string[]>;
  close(): Promise<void>;
}

export interface RedisProvisioner {
  ensure(appId: string, slug: string): Promise<{ url: string; prefix: string }>;
  /** Remove the ACL user everywhere; optionally delete the app's keys. */
  remove(appId: string, slug: string, deleteKeys: boolean): Promise<void>;
  /** True while at least one key under the app prefix (app:<slug>:) exists. */
  hasKeys(slug: string): Promise<boolean>;
  /** Re-apply every stored ACL user on every node (nodes restart / failover). */
  reapplyAll(): Promise<void>;
  close(): Promise<void>;
}

/** The ACL rules of an app user. Exported for tests. */
export function redisAclRules(slug: string, password: string): string[] {
  const prefix = appRedisKeyPrefix(slug);
  return [
    'reset',
    'on',
    `#${createHash('sha256').update(password).digest('hex')}`,
    `~${prefix}*`,
    `&${prefix}*`,
    '+@all',
    '-@dangerous',
    '-@admin',
    '+info', // client libraries' ready checks; INFO exposes server stats only
    // Commands that would reveal other tenants' key or channel names, or touch shared state.
    '-keys',
    '-scan',
    '-randomkey',
    '-pubsub',
    '-function',
    '-select',
    '-move',
    '-script|flush',
    '-script|kill',
    // CLIENT TRACKING ... BCAST PREFIX <other>: Redis does not check broadcast prefixes against
    // the key patterns, so it would stream every tenant's (and the platform's) key names.
    '-client|tracking',
  ];
}

export class PostgresProvisioner implements PgProvisioner {
  private readonly pool: pg.Pool;

  constructor(
    private readonly db: DB,
    private readonly ring: KeyRing,
    private readonly opts: {
      host: string;
      port: number;
      adminUser: string;
      adminPassword: string;
      adminDatabase: string;
      platformDatabase: string;
      appsHost: string;
      appsPort: number;
      connectionLimit?: number;
    },
  ) {
    this.pool = new pg.Pool({
      host: opts.host,
      port: opts.port,
      user: opts.adminUser,
      password: opts.adminPassword,
      database: opts.adminDatabase,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      application_name: 'appharbor-deployer-provisioner',
    });
  }

  private async password(appId: string, name: string): Promise<string> {
    const existing = await this.db
      .selectFrom('app_databases')
      .select(['password_encrypted'])
      .where('app_id', '=', appId)
      .executeTakeFirst();
    if (existing) return decrypt(this.ring, existing.password_encrypted, appDbAad(appId));
    const pw = newPassword();
    await this.db
      .insertInto('app_databases')
      .values({
        app_id: appId,
        db_name: name,
        role_name: name,
        password_encrypted: encrypt(this.ring, pw, appDbAad(appId)),
      })
      .onConflict((oc) => oc.column('app_id').doNothing())
      .execute();
    const row = await this.db
      .selectFrom('app_databases')
      .select(['password_encrypted'])
      .where('app_id', '=', appId)
      .executeTakeFirstOrThrow();
    return decrypt(this.ring, row.password_encrypted, appDbAad(appId));
  }

  /** Last failure to add an app role to the group (surfaced by audit()). */
  groupWarning: string | null = null;

  async ensure(appId: string, slug: string): Promise<{ url: string }> {
    const name = appDbIdentifier(slug);
    if (!IDENT_RE.test(name)) throw new Error('invalid database identifier');
    const pw = await this.password(appId, name);
    const ident = pg.escapeIdentifier(name);
    const group = pg.escapeIdentifier(APPS_GROUP_ROLE);
    const c = await this.pool.connect();
    try {
      const v = await c.query<{ v: string }>('SHOW server_version_num');
      const pg16 = Number(v.rows[0]?.v ?? 0) >= 160000;
      const hasGroup = await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APPS_GROUP_ROLE]);
      if (!hasGroup.rowCount) await c.query(`CREATE ROLE ${group} NOLOGIN`);
      const limit = this.opts.connectionLimit ?? 20;
      const attrs = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT ${limit} PASSWORD ${pg.escapeLiteral(pw)}`;
      const hasRole = await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
      if (!hasRole.rowCount) {
        await c.query(`CREATE ROLE ${ident} ${attrs}`);
        // The group only feeds the pg_hba rules; a group created by another admin
        // cannot be granted (no ADMIN OPTION): warn instead of failing the deploy.
        try {
          await c.query(`GRANT ${group} TO ${ident}`);
        } catch (e) {
          this.groupWarning = `cannot add ${name} to ${APPS_GROUP_ROLE}: ${(e as Error).message}`;
        }
      }
      // A CREATEROLE admin (not superuser) may not restate REPLICATION/BYPASSRLS on
      // PG16, and those were fixed at creation anyway: only rotate the password/limit.
      else
        await c.query(`ALTER ROLE ${ident} LOGIN CONNECTION LIMIT ${limit} PASSWORD ${pg.escapeLiteral(pw)}`);
      // CREATE DATABASE ... OWNER needs membership in the owner role (PG16: with SET).
      await c.query(
        pg16
          ? `GRANT ${ident} TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`
          : `GRANT ${ident} TO CURRENT_USER`,
      );
      const hasDb = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      if (!hasDb.rowCount) await c.query(`CREATE DATABASE ${ident} OWNER ${ident}`);
      await c.query(`REVOKE ALL ON DATABASE ${ident} FROM PUBLIC`);
      await c.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${ident} TO ${ident}`);
    } finally {
      c.release();
    }
    const url = `postgres://${name}:${encodeURIComponent(pw)}@${this.opts.appsHost}:${this.opts.appsPort}/${name}`;
    return { url };
  }

  async drop(appId: string, slug: string): Promise<void> {
    const name = appDbIdentifier(slug);
    if (!IDENT_RE.test(name)) throw new Error('invalid database identifier');
    const ident = pg.escapeIdentifier(name);
    const c = await this.pool.connect();
    try {
      const hasDb = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      if (hasDb.rowCount) await c.query(`DROP DATABASE ${ident} WITH (FORCE)`);
      const hasRole = await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
      if (hasRole.rowCount) await c.query(`DROP ROLE ${ident}`);
    } finally {
      c.release();
    }
    await this.db.deleteFrom('app_databases').where('app_id', '=', appId).execute();
  }

  async exists(slug: string): Promise<boolean> {
    const name = appDbIdentifier(slug);
    if (!IDENT_RE.test(name)) throw new Error('invalid database identifier');
    const r = await this.pool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1 UNION ALL SELECT 1 FROM pg_roles WHERE rolname = $1',
      [name],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async audit(): Promise<string[]> {
    const warnings: string[] = [];
    if (this.groupWarning) warnings.push(this.groupWarning);
    try {
      const r = await this.pool.query<{ datname: string }>(
        `SELECT datname FROM pg_database
          WHERE datallowconn AND has_database_privilege('public', datname, 'CONNECT')
            AND datname = ANY($1)`,
        [[this.opts.platformDatabase, 'postgres']],
      );
      for (const row of r.rows)
        warnings.push(
          `database "${row.datname}" accepts connections from every role (PUBLIC CONNECT): add pg_hba rules restricting role group ${APPS_GROUP_ROLE} to its own database (see README)`,
        );
    } catch (e) {
      warnings.push(`postgres audit failed: ${(e as Error).message}`);
    }
    return warnings;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

interface RedisTarget {
  host: string;
  port: number;
}

export function parseRedisNodes(nodes: string | undefined, fallbackUrl: string): RedisTarget[] {
  const list = (nodes ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = /^(?:redis:\/\/)?([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(s);
      if (!m) throw new Error(`invalid REDIS_NODES entry: ${s}`);
      return { host: m[1]!.replace(/^\[|\]$/g, ''), port: Number(m[2]) };
    });
  if (list.length) return list;
  const u = new URL(fallbackUrl);
  return [{ host: u.hostname, port: Number(u.port || 6379) }];
}

export class RedisAclProvisioner implements RedisProvisioner {
  private readonly targets: RedisTarget[];
  private readonly username: string | undefined;
  private readonly password: string | undefined;
  private readonly tls: boolean;
  private readonly master: { host: string; port: number };

  constructor(
    private readonly db: DB,
    private readonly ring: KeyRing,
    private readonly opts: {
      redisUrl: string;
      nodes: string | undefined;
      appsHost: string;
      appsPort: number;
    },
  ) {
    const u = new URL(opts.redisUrl);
    this.username = u.username ? decodeURIComponent(u.username) : undefined;
    this.password = u.password ? decodeURIComponent(u.password) : undefined;
    this.tls = u.protocol === 'rediss:';
    // Apps' keys always live in database 0 (their REDIS_URL names no database and SELECT / MOVE
    // are denied by their ACL), whatever database the platform itself uses: key scans run there.
    this.master = { host: u.hostname, port: Number(u.port || 6379) };
    this.targets = parseRedisNodes(opts.nodes, opts.redisUrl);
  }

  private connect(t: RedisTarget): Redis {
    const r = new Redis({
      host: t.host,
      port: t.port,
      username: this.username,
      password: this.password,
      lazyConnect: true,
      enableReadyCheck: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 5000,
      retryStrategy: () => null,
      connectionName: 'appharbor-deployer-acl',
      ...(this.tls ? { tls: {} } : {}),
    });
    // Errors surface through the awaited commands; without a listener ioredis logs
    // "Unhandled error event" (and a future ioredis could crash the process on it).
    r.on('error', () => {});
    return r;
  }

  private async onEachNode(fn: (r: Redis) => Promise<unknown>): Promise<string[]> {
    const errors: string[] = [];
    await Promise.all(
      this.targets.map(async (t) => {
        const r = this.connect(t);
        try {
          await r.connect();
          await fn(r);
        } catch (e) {
          errors.push(`${t.host}:${t.port}: ${(e as Error).message}`);
        } finally {
          r.disconnect();
        }
      }),
    );
    return errors;
  }

  private async passwordFor(appId: string, user: string): Promise<string> {
    const row = await this.db
      .selectFrom('app_redis_users')
      .select('password_encrypted')
      .where('app_id', '=', appId)
      .executeTakeFirst();
    if (row) return decrypt(this.ring, row.password_encrypted, appRedisAad(appId));
    const pw = newPassword();
    await this.db
      .insertInto('app_redis_users')
      .values({
        app_id: appId,
        username: user,
        password_encrypted: encrypt(this.ring, pw, appRedisAad(appId)),
      })
      .onConflict((oc) => oc.column('app_id').doNothing())
      .execute();
    const again = await this.db
      .selectFrom('app_redis_users')
      .select('password_encrypted')
      .where('app_id', '=', appId)
      .executeTakeFirstOrThrow();
    return decrypt(this.ring, again.password_encrypted, appRedisAad(appId));
  }

  private async apply(slug: string, pw: string): Promise<string[]> {
    const user = appRedisUser(slug);
    return this.onEachNode(async (r) => {
      await r.call('ACL', 'SETUSER', user, ...redisAclRules(slug, pw));
      await r.call('ACL', 'SAVE').catch(() => undefined); // only when an aclfile is configured
    });
  }

  async ensure(appId: string, slug: string): Promise<{ url: string; prefix: string }> {
    const user = appRedisUser(slug);
    const pw = await this.passwordFor(appId, user);
    const errors = await this.apply(slug, pw);
    if (errors.length === this.targets.length)
      throw new Error(`redis ACL setup failed: ${errors.join('; ')}`);
    return {
      url: `redis://${user}:${encodeURIComponent(pw)}@${this.opts.appsHost}:${this.opts.appsPort}`,
      prefix: appRedisKeyPrefix(slug),
    };
  }

  async remove(appId: string, slug: string, deleteKeys: boolean): Promise<void> {
    const user = appRedisUser(slug);
    if (deleteKeys) {
      const r = this.connect({ host: this.master.host, port: this.master.port });
      try {
        await r.connect();
        let cursor = '0';
        do {
          const [next, keys] = (await r.scan(
            cursor,
            'MATCH',
            `${appRedisKeyPrefix(slug)}*`,
            'COUNT',
            500,
          )) as [string, string[]];
          cursor = next;
          if (keys.length) await r.unlink(...keys);
        } while (cursor !== '0');
      } finally {
        r.disconnect();
      }
    }
    const errors = await this.onEachNode(async (r) => {
      await r.call('ACL', 'DELUSER', user);
      await r.call('ACL', 'SAVE').catch(() => undefined);
    });
    if (errors.length === this.targets.length)
      throw new Error(`redis ACL removal failed: ${errors.join('; ')}`);
    await this.db.deleteFrom('app_redis_users').where('app_id', '=', appId).execute();
  }

  async hasKeys(slug: string): Promise<boolean> {
    const r = this.connect({ host: this.master.host, port: this.master.port });
    try {
      await r.connect();
      let cursor = '0';
      do {
        const [next, keys] = (await r.scan(
          cursor,
          'MATCH',
          `${appRedisKeyPrefix(slug)}*`,
          'COUNT',
          1000,
        )) as [string, string[]];
        if (keys.length) return true;
        cursor = next;
      } while (cursor !== '0');
      return false;
    } finally {
      r.disconnect();
    }
  }

  /**
   * Only apps that are not deleted: a deleted app's ACL user must never come back (its slug may
   * even belong to another app once released; the username is derived from the slug).
   */
  async reapplyAll(): Promise<void> {
    const rows = await this.db
      .selectFrom('app_redis_users')
      .innerJoin('deployed_apps', 'deployed_apps.id', 'app_redis_users.app_id')
      .select(['app_redis_users.app_id', 'app_redis_users.password_encrypted', 'deployed_apps.slug'])
      .where('deployed_apps.deleted_at', 'is', null)
      .where('deployed_apps.released_at', 'is', null)
      .execute();
    for (const row of rows)
      await this.apply(row.slug, decrypt(this.ring, row.password_encrypted, appRedisAad(row.app_id)));
  }

  async close(): Promise<void> {
    /* connections are per call */
  }
}
