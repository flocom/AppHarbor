/**
 * Cloudflare DNS + tunnel ingress automation (deployer side) against a local fake Cloudflare API
 * and the real test PostgreSQL: create, conflict, delete, slug reuse after release, replay of an
 * old delete job, reconcile drift, 429 handling, and "a DNS failure never fails a deploy".
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { logger } from '../../src/lib/logger.js';
import { Deployer } from '../../src/platform/deployer/deployer.js';
import { DnsManager } from '../../src/platform/deployer/dns.js';
import {
  appComment,
  CloudflareApi,
  parseTunnelToken,
  TUNNEL_SERVICE,
} from '../../src/platform/shared/cloudflare.js';
import { enqueueJob } from '../../src/platform/shared/index.js';
import { putSetting } from '../../src/platform/shared/secrets.js';
import { FakeCloudflare, FAKE_TUNNEL, fakeTunnelToken } from '../helpers/fake-cloudflare.js';
import { FakeGithub, FakeProxy, FakeRuntime } from '../helpers/fake-runtime.js';
import { setupConsole } from './console/setup.js';

type S = Awaited<ReturnType<typeof setupConsole>>;
let s: S;
let cf: FakeCloudflare;
let dns: DnsManager;
const TOKEN = 'cf-api-token-for-tests-0123456789';
const TARGET = `${FAKE_TUNNEL}.cfargotunnel.com`;
let zoneId: string;
const db = () => s.ctx.db;

function newDns(
  opts: { envToken?: string | null; tunnel?: boolean; probeRoute?: (h: string) => Promise<boolean> } = {},
) {
  return new DnsManager({
    probeRoute: opts.probeRoute,
    db: db(),
    ring: s.ctx.ring,
    api: new CloudflareApi(globalThis.fetch.bind(globalThis), cf.url, { sleep: async () => undefined }),
    log: logger,
    config: {
      tunnel: opts.tunnel === false ? null : parseTunnelToken(fakeTunnelToken()),
      tunnelError: opts.tunnel === false ? 'CLOUDFLARE_TUNNEL_TOKEN is not set' : null,
      envToken: opts.envToken === undefined ? null : opts.envToken,
      reservedHostnames: ['console.example.com'],
    },
  });
}

async function insertApp(slug: string, domain = 'example.com') {
  return db()
    .insertInto('deployed_apps')
    .values({ slug, name: slug, repo_full_name: `octo/${slug}`, hostname: `${slug}.${domain}` })
    .returningAll()
    .executeTakeFirstOrThrow();
}

const dnsRow = (appId: string) =>
  db().selectFrom('app_dns').selectAll().where('app_id', '=', appId).executeTakeFirst();
const audits = (action: string) =>
  db().selectFrom('audit_log').selectAll().where('action', '=', action).execute();

beforeAll(async () => {
  s = await setupConsole();
  cf = new FakeCloudflare();
  await cf.start();
  cf.tokens.add(TOKEN);
  zoneId = cf.addZone('example.com');
  await db().insertInto('cloudflare_zones').values({ zone_id: zoneId, zone_name: 'example.com' }).execute();
  await putSetting(db(), s.ctx.ring, 'cloudflare_api_token', TOKEN, 'test');
  dns = newDns();
});

afterAll(async () => {
  await cf?.close();
  await s?.close();
});

beforeEach(() => {
  cf.rateLimit.remaining = 0;
  cf.failures = 0;
  cf.afterPut = null;
});

describe('create', () => {
  it('creates a proxied CNAME with the owner comment and an ingress rule before the catch-all', async () => {
    cf.tunnel.config = {
      originRequest: { connectTimeout: 30 },
      ingress: [
        { hostname: 'console.example.com', service: TUNNEL_SERVICE, originRequest: { noTLSVerify: false } },
        { service: 'http_status:404' },
      ],
    };
    const app = await insertApp('shop1');
    expect(await dns.processDue()).toBe(1);
    const row = await dnsRow(app.id);
    expect(row).toMatchObject({ status: 'active', zone_id: zoneId, ingress_added: true, last_error: null });
    const recs = cf.recordsNamed('shop1.example.com');
    expect(recs).toEqual([
      expect.objectContaining({ type: 'CNAME', content: TARGET, proxied: true, comment: appComment(app.id) }),
    ]);
    expect(row!.record_id).toBe(recs[0]!.id);
    expect(cf.tunnel.config.originRequest).toEqual({ connectTimeout: 30 });
    expect(cf.rules()).toEqual([
      { hostname: 'console.example.com', service: TUNNEL_SERVICE, originRequest: { noTLSVerify: false } },
      { hostname: 'shop1.example.com', service: TUNNEL_SERVICE },
      { service: 'http_status:404' },
    ]);
    expect((await audits('dns.record_created')).length).toBe(1);
    expect((await audits('dns.ingress_added')).length).toBe(1);
    // Every request carried the token only as a bearer header; the audit never holds it.
    expect(cf.log.every((l) => l.auth === `Bearer ${TOKEN}` && !l.path.includes(TOKEN))).toBe(true);
    const all = await db().selectFrom('audit_log').select('details').execute();
    expect(JSON.stringify(all)).not.toContain(TOKEN);
  });

  it('is idempotent: a second sync changes nothing', async () => {
    const app = await db()
      .selectFrom('deployed_apps')
      .selectAll()
      .where('slug', '=', 'shop1')
      .executeTakeFirstOrThrow();
    const version = cf.tunnel.version;
    expect(await dns.syncApp(app.id)).toBe('active');
    expect(cf.recordsNamed('shop1.example.com')).toHaveLength(1);
    expect(cf.tunnel.version).toBe(version);
  });

  it('does not add an ingress rule when a wildcard already routes the zone to the proxy', async () => {
    const before = cf.tunnel.config;
    cf.tunnel.config = {
      ingress: [{ hostname: '*.example.com', service: TUNNEL_SERVICE }, { service: 'http_status:404' }],
    };
    const app = await insertApp('wild');
    await dns.processDue();
    expect(await dnsRow(app.id)).toMatchObject({ status: 'active', ingress_added: false });
    expect(cf.rules()).toHaveLength(2);
    cf.tunnel.config = before;
  });

  it('locally-managed tunnel: never writes the config; active when the host already reaches the proxy', async () => {
    const before = { ...cf.tunnel };
    const logStart = cf.log.length;
    cf.tunnel.source = 'local';
    try {
      const probed: string[] = [];
      let reachable = false;
      const local = newDns({
        probeRoute: async (h) => {
          probed.push(h);
          return reachable;
        },
      });
      const app = await insertApp('localtun');
      const version = cf.tunnel.version;
      expect(await local.syncApp(app.id)).toBe('error');
      const row = await dnsRow(app.id);
      expect(row?.last_error).toContain('does not reach AppHarbor yet');
      expect(row?.last_error).toContain('*.example.com');
      expect(cf.recordsNamed('localtun.example.com')).toHaveLength(1);
      reachable = true;
      expect(await local.syncApp(app.id)).toBe('active');
      expect(await dnsRow(app.id)).toMatchObject({
        status: 'active',
        ingress_added: false,
        last_error: null,
      });
      expect(probed).toEqual(['localtun.example.com', 'localtun.example.com']);
      expect(cf.tunnel.version).toBe(version);
      expect(
        cf.log.slice(logStart).some((l) => l.method === 'PUT' && l.path.includes('/configurations')),
      ).toBe(false);
    } finally {
      cf.tunnel = before;
    }
  });

  it('leaves apps outside the enabled zones alone (wildcard mode)', async () => {
    const app = await insertApp('legacy', 'apps.example.com');
    await dns.processDue();
    // apps.example.com is below the example.com zone apex: too deep for Universal SSL.
    expect(await dnsRow(app.id)).toMatchObject({ status: 'not_managed' });
    expect((await dnsRow(app.id))!.last_error).toMatch(/more than one level/);
    expect(cf.recordsNamed('legacy.apps.example.com')).toHaveLength(0);
    const other = await insertApp('elsewhere', 'other.net');
    await dns.processDue();
    expect(await dnsRow(other.id)).toMatchObject({ status: 'not_managed', last_error: null });
  });
});

describe('conflict', () => {
  it('never touches a record it did not create and marks the app conflict', async () => {
    const foreign = cf.addRecord({
      zone_id: zoneId,
      type: 'A',
      name: 'taken.example.com',
      content: '192.0.2.10',
      proxied: false,
      comment: 'managed by hand',
    });
    const app = await insertApp('taken');
    await dns.processDue();
    const row = await dnsRow(app.id);
    expect(row).toMatchObject({ status: 'conflict' });
    expect(row!.last_error).toMatch(/not created by AppHarbor/);
    expect(row!.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
    expect(cf.records.get(foreign.id)).toEqual(foreign);
    expect(cf.rules().some((r) => r.hostname === 'taken.example.com')).toBe(false);
    expect((await audits('dns.conflict')).length).toBeGreaterThan(0);
  });

  it('reports an ingress rule for the host that routes elsewhere as a conflict', async () => {
    cf.tunnel.config = {
      ingress: [
        { hostname: 'routed.example.com', service: 'http://somewhere:80' },
        ...(cf.tunnel.config.ingress ?? []),
      ],
    };
    const app = await insertApp('routed');
    await dns.processDue();
    expect(await dnsRow(app.id)).toMatchObject({ status: 'conflict' });
    expect(cf.rules()[0]).toEqual({ hostname: 'routed.example.com', service: 'http://somewhere:80' });
  });
});

describe('errors, 429 and backoff', () => {
  it('honours Retry-After and succeeds within the bounded retries', async () => {
    cf.rateLimit = { remaining: 1, retryAfter: 1 };
    const app = await insertApp('ratelim');
    await dns.processDue();
    expect(await dnsRow(app.id)).toMatchObject({ status: 'active' });
  });

  it('records an error with a backoff when the API keeps failing, then recovers', async () => {
    const app = await insertApp('flaky');
    cf.failures = 100;
    await dns.processDue();
    const row = await dnsRow(app.id);
    expect(row).toMatchObject({ status: 'error', attempts: 1 });
    expect(row!.last_error).toMatch(/Cloudflare API 500/);
    expect(row!.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 20_000);
    // Not due yet: nothing is retried in a tight loop.
    cf.failures = 0;
    const before = cf.log.length;
    await dns.processDue();
    expect(cf.log.length).toBe(before);
    // "Retry" (console) makes it due again.
    await db()
      .updateTable('app_dns')
      .set({ status: 'pending', attempts: 0, next_attempt_at: new Date() })
      .where('app_id', '=', app.id)
      .execute();
    await dns.processDue();
    expect(await dnsRow(app.id)).toMatchObject({ status: 'active', attempts: 0, last_error: null });
  });

  it('a deploy kick makes an erroring app due again, but not a conflicting one', async () => {
    const app = await insertApp('kicked');
    await db()
      .insertInto('app_dns')
      .values({
        app_id: app.id,
        hostname: app.hostname,
        status: 'error',
        next_attempt_at: new Date(Date.now() + 3600_000),
      })
      .execute();
    await dns.kick(app.id);
    expect((await dnsRow(app.id))!.next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    const taken = await db()
      .selectFrom('deployed_apps')
      .select('id')
      .where('slug', '=', 'taken')
      .executeTakeFirstOrThrow();
    const before = (await dnsRow(taken.id))!.next_attempt_at.getTime();
    await dns.kick(taken.id);
    expect((await dnsRow(taken.id))!.next_attempt_at.getTime()).toBe(before);
    await dns.processDue();
    expect(await dnsRow(app.id)).toMatchObject({ status: 'active' });
  });

  it('reports a missing token or tunnel as an error without calling the API', async () => {
    const noTunnel = newDns({ tunnel: false });
    const app = await insertApp('notunnel');
    const before = cf.log.length;
    expect(await noTunnel.syncApp(app.id)).toBe('error');
    expect((await dnsRow(app.id))!.last_error).toMatch(/CLOUDFLARE_TUNNEL_TOKEN/);
    expect(cf.log.length).toBe(before);
    await dns.syncApp(app.id);
  });
});

describe('delete, slug reuse and replays', () => {
  let rt: FakeRuntime;
  let d: Deployer;

  beforeAll(async () => {
    rt = new FakeRuntime();
    d = new Deployer({
      db: db(),
      redis: s.ctx.redis,
      ring: s.ctx.ring,
      runtime: rt,
      proxy: new FakeProxy(),
      github: new FakeGithub(),
      pg: null,
      redisAcl: null,
      prober: rt.prober(),
      log: logger,
      dns,
      config: {
        version: 'test',
        pollSeconds: 3600,
        buildTimeoutMs: 10_000,
        buildConcurrency: 1,
        jobConcurrency: 2,
        healthTimeoutMs: 1500,
        healthIntervalMs: 50,
        jobPollMs: 50,
        drainMs: 0,
        stopGraceSeconds: 1,
        keepImages: 3,
        maxTarballBytes: 10 << 20,
        maxSourceBytes: 10 << 20,
        workDir: await mkdtemp(join(tmpdir(), 'cf-dns-work-')),
        nodeImage: 'node:22-bookworm-slim',
        appsCgroupParent: '',
        buildCgroupParent: '',
        pidsLimit: 256,
        tmpfsMb: 64,
        logsIntervalMs: 0,
        logsLines: 100,
        networkPool: '10.215.0.0/16',
        networkPrefix: 26,
        memBudgetMb: 4096,
        selfContainer: null,
      },
    });
  });

  async function drain() {
    for (let i = 0; i < 400; i++) {
      await d.claimJobs();
      const q = await db()
        .selectFrom('platform_jobs')
        .select('id')
        .where('status', 'in', ['queued', 'running'])
        .execute();
      if (!q.length && d.busy === 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('jobs did not finish');
  }

  const lastDelete = () =>
    db()
      .selectFrom('platform_jobs')
      .selectAll()
      .where('kind', '=', 'delete_app')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();

  let oldId: string;
  let deleteJobPayload: { app_id: string; drop_database: boolean };

  it('deletes only the record and the rule it created, then releases the slug', async () => {
    const app = await insertApp('blog');
    oldId = app.id;
    await dns.processDue();
    expect(await dnsRow(app.id)).toMatchObject({ status: 'active', ingress_added: true });
    // A record of the same zone that is not ours, for another name: must survive.
    const keep = cf.addRecord({
      zone_id: zoneId,
      type: 'CNAME',
      name: 'www.example.com',
      content: 'x.test',
      proxied: true,
      comment: null,
    });

    deleteJobPayload = { app_id: app.id, drop_database: true };
    await enqueueJob(db(), 'delete_app', deleteJobPayload, 'test');
    await drain();
    const job = await lastDelete();
    expect(job.status).toBe('done');
    expect(job.result).toMatchObject({
      slug_released: true,
      dns: { records_deleted: 1, ingress_removed: true },
    });
    expect(cf.recordsNamed('blog.example.com')).toHaveLength(0);
    expect(cf.rules().some((r) => r.hostname === 'blog.example.com')).toBe(false);
    expect(cf.records.get(keep.id)).toBeDefined();
    expect(await dnsRow(app.id)).toBeUndefined();
    const released = await db()
      .selectFrom('deployed_apps')
      .select('released_at')
      .where('id', '=', app.id)
      .executeTakeFirstOrThrow();
    expect(released.released_at).not.toBeNull();
    expect((await audits('dns.ingress_removed')).length).toBe(1);
  });

  it('a new app reusing the slug gets its own record; a replayed old delete job touches nothing', async () => {
    const fresh = await insertApp('blog');
    await dns.processDue();
    expect(await dnsRow(fresh.id)).toMatchObject({ status: 'active' });
    const rec = cf.recordsNamed('blog.example.com');
    expect(rec).toHaveLength(1);
    expect(rec[0]!.comment).toBe(appComment(fresh.id));
    const version = cf.tunnel.version;

    await enqueueJob(db(), 'delete_app', deleteJobPayload, 'replay');
    await drain();
    const job = await lastDelete();
    expect(job.status).toBe('failed');
    expect(JSON.stringify(job.result)).toMatch(/refused/);
    expect(cf.recordsNamed('blog.example.com')).toEqual(rec);
    expect(cf.tunnel.version).toBe(version);
    expect(cf.rules().some((r) => r.hostname === 'blog.example.com')).toBe(true);
  });

  it('even a direct cleanup of the old app id spares the new app (ownership by app id)', async () => {
    const fresh = await db()
      .selectFrom('deployed_apps')
      .selectAll()
      .where('slug', '=', 'blog')
      .where('released_at', 'is', null)
      .executeTakeFirstOrThrow();
    const out = await dns.removeApp({ id: oldId, slug: 'blog', hostname: 'blog.example.com' });
    expect(out).toMatchObject({ records_deleted: 0, ingress_removed: false });
    expect(cf.recordsNamed('blog.example.com')[0]!.comment).toBe(appComment(fresh.id));
    expect(cf.rules().some((r) => r.hostname === 'blog.example.com')).toBe(true);
  });

  it('takes over a leftover record of a deleted app when its slug is reused', async () => {
    // The old app's cleanup failed (API down): its record is left behind.
    const gone = await insertApp('news');
    await dns.processDue();
    cf.failures = 1000;
    await enqueueJob(db(), 'delete_app', { app_id: gone.id, drop_database: true }, 'test');
    await drain();
    const job = await lastDelete();
    // The delete itself still completes: a DNS failure never blocks it.
    expect(job.status).toBe('done');
    expect(job.result).toMatchObject({ slug_released: true, dns: { error: expect.any(String) } });
    cf.failures = 0;
    expect(cf.recordsNamed('news.example.com')[0]!.comment).toBe(appComment(gone.id));

    const fresh = await insertApp('news');
    await dns.processDue();
    expect(await dnsRow(fresh.id)).toMatchObject({ status: 'active' });
    expect(cf.recordsNamed('news.example.com').map((r) => r.comment)).toEqual([appComment(fresh.id)]);
  });
});

describe('reconcile', () => {
  it('repairs a deleted record and a deleted ingress rule of a live app', async () => {
    const app = await db()
      .selectFrom('deployed_apps')
      .selectAll()
      .where('slug', '=', 'shop1')
      .executeTakeFirstOrThrow();
    for (const r of cf.recordsNamed('shop1.example.com')) cf.records.delete(r.id);
    cf.tunnel.config = {
      ...cf.tunnel.config,
      ingress: cf.rules().filter((r) => r.hostname !== 'shop1.example.com'),
    };
    await dns.reconcile();
    expect(cf.recordsNamed('shop1.example.com')).toHaveLength(1);
    expect(cf.rules().some((r) => r.hostname === 'shop1.example.com')).toBe(true);
    expect(await dnsRow(app.id)).toMatchObject({ status: 'active' });
    expect(dns.status).toMatchObject({ configured: true, token_source: 'settings', tunnel_id: FAKE_TUNNEL });
    expect(dns.status.last_reconcile_at).not.toBeNull();
  });

  it('removes orphans of deleted apps but leaves unknown ids and foreign records alone', async () => {
    const deleted = await insertApp('ghost');
    await db()
      .updateTable('deployed_apps')
      .set({ deleted_at: new Date(), status: 'deleting' })
      .where('id', '=', deleted.id)
      .execute();
    const orphan = cf.addRecord({
      zone_id: zoneId,
      type: 'CNAME',
      name: 'ghost.example.com',
      content: TARGET,
      proxied: true,
      comment: appComment(deleted.id),
    });
    const unknown = cf.addRecord({
      zone_id: zoneId,
      type: 'CNAME',
      name: 'other-install.example.com',
      content: TARGET,
      proxied: true,
      comment: appComment('12345678-1234-4234-8234-123456789012'),
    });
    await db()
      .insertInto('cloudflare_ingress_rules')
      .values({ hostname: 'ghost.example.com', app_id: deleted.id })
      .execute();
    cf.tunnel.config = {
      ...cf.tunnel.config,
      ingress: [{ hostname: 'ghost.example.com', service: TUNNEL_SERVICE }, ...cf.rules()],
    };
    await dns.reconcile();
    expect(cf.records.has(orphan.id)).toBe(false);
    expect(cf.records.has(unknown.id)).toBe(true);
    expect(cf.rules().some((r) => r.hostname === 'ghost.example.com')).toBe(false);
    const tracked = await db().selectFrom('cloudflare_ingress_rules').select('hostname').execute();
    expect(tracked.map((t) => t.hostname)).not.toContain('ghost.example.com');
  });

  it('re-reads the tunnel configuration after a write and reports a lost rule', async () => {
    cf.afterPut = (cfg) => {
      // Someone else overwrote the configuration right after our PUT.
      cfg.ingress = (cfg.ingress ?? []).filter((r) => r.hostname !== 'raced.example.com');
    };
    const app = await insertApp('raced');
    await dns.processDue();
    const row = await dnsRow(app.id);
    expect(row).toMatchObject({ status: 'error' });
    expect(row!.last_error).toMatch(/did not keep the new ingress rule/);
  });

  it('serialises concurrent ingress writes (advisory lock): no rule is lost', async () => {
    const a = await insertApp('par-a');
    const b = await insertApp('par-b');
    const other = newDns(); // a second manager (e.g. a second process) on the same database
    await Promise.all([dns.syncApp(a.id), other.syncApp(b.id)]);
    expect(cf.rules().some((r) => r.hostname === 'par-a.example.com')).toBe(true);
    expect(cf.rules().some((r) => r.hostname === 'par-b.example.com')).toBe(true);
    expect(cf.rules()[cf.rules().length - 1]).toEqual({ service: 'http_status:404' });
  });

  it('falls back to CLOUDFLARE_API_TOKEN when no token is saved in the console', async () => {
    await db().deleteFrom('platform_settings').where('key', '=', 'cloudflare_api_token').execute();
    const envOnly = newDns({ envToken: TOKEN });
    const app = await insertApp('envtok');
    expect(await envOnly.syncApp(app.id)).toBe('active');
    expect(envOnly.status.token_source).toBe('env');
    const none = newDns();
    const app2 = await insertApp('notoken');
    expect(await none.syncApp(app2.id)).toBe('error');
    expect((await dnsRow(app2.id))!.last_error).toMatch(/no Cloudflare API token/);
    await putSetting(db(), s.ctx.ring, 'cloudflare_api_token', TOKEN, 'test');
  });
});
