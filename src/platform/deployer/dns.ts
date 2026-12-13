/**
 * Cloudflare DNS + tunnel ingress automation for app hostnames (deployer side).
 *
 * For every live app whose hostname is a first-level name of an enabled zone:
 *  - a proxied CNAME <host> -> <tunnel id>.cfargotunnel.com, commented "appharbor:app:<app id>";
 *  - a tunnel ingress rule <host> -> http://proxy:8080 unless a rule already covers the host.
 * Ownership rules (nothing the platform did not create is ever changed or deleted):
 *  - a record is the platform's only if its comment names an app id (recordOwnership); a record
 *    with another comment marks the app "conflict" and is left alone;
 *  - a record named after another app id is taken over only if that app is deleted in this
 *    database (slug reuse); an unknown id is left alone;
 *  - an ingress rule is removed only if the platform added it (cloudflare_ingress_rules) and no
 *    live app uses the hostname any more.
 * The tunnel configuration is read-modify-written under a PostgreSQL advisory lock (single
 * flight, even across deployer instances) and re-read after the write to verify it.
 *
 * Failures never fail a deployment: they are recorded in app_dns (status + last_error) and
 * retried with a capped exponential backoff by the deployer's DNS loop.
 */
import { sql } from 'kysely';
import type { DB } from '../../db/client.js';
import type { AppDnsStatus } from '../../db/types.js';
import type { KeyRing } from '../../lib/crypto.js';
import type { Logger } from '../../lib/logger.js';
import {
  appComment,
  CLOUDFLARE_TOKEN_SETTING,
  CloudflareError,
  cloudflareErrorText,
  managedZone,
  OWNER_COMMENT_PREFIX,
  ownerAppId,
  planIngressAdd,
  planIngressRemove,
  recordOwnership,
  TUNNEL_SERVICE,
  tunnelTarget,
  zoneForHost,
  type TunnelRef,
} from '../shared/cloudflare.js';
import { getSetting } from '../shared/secrets.js';
import type { CloudflareApi } from '../shared/cloudflare.js';
import type { CloudflareStatus } from '../shared/status.js';

/** Constant key of the tunnel-configuration lock (pg_advisory_xact_lock(hashtext(...))). */
export const INGRESS_LOCK_NAME = 'appharbor:cf-tunnel-ingress';

const MAX_BACKOFF_MS = 3600_000;
const CONFLICT_RECHECK_MS = 3600_000;
const BATCH = 20;

export interface DnsManagerConfig {
  /** From CLOUDFLARE_TUNNEL_TOKEN (null: not set or not parseable). */
  tunnel: TunnelRef | null;
  /** Why `tunnel` is null (shown in the status), when it is. */
  tunnelError?: string | null;
  /** CLOUDFLARE_API_TOKEN: used only when no token is saved in the console. */
  envToken: string | null;
  /** Ingress service (default http://proxy:8080). */
  service?: string;
  /** Hostnames the platform serves itself: never given to an app. */
  reservedHostnames?: string[];
}

export interface DnsManagerDeps {
  db: DB;
  ring: KeyRing;
  api: CloudflareApi;
  log: Logger;
  config: DnsManagerConfig;
  now?: () => Date;
  /** Checks that https://<hostname> reaches this platform's proxy (see probeRoute). */
  probeRoute?: (hostname: string) => Promise<boolean>;
}

class DnsConflict extends Error {}

class Mutex {
  private p: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const r = this.p.then(fn);
    this.p = r.then(
      () => undefined,
      () => undefined,
    );
    return r;
  }
}

interface LiveApp {
  id: string;
  slug: string;
  hostname: string;
}

export class DnsManager {
  readonly status: CloudflareStatus;
  private readonly lock = new Mutex();
  private readonly service: string;
  private readonly now: () => Date;

  constructor(private readonly deps: DnsManagerDeps) {
    this.service = deps.config.service ?? TUNNEL_SERVICE;
    this.now = deps.now ?? (() => new Date());
    this.status = {
      configured: false,
      token_source: null,
      account_id: deps.config.tunnel?.accountId ?? null,
      tunnel_id: deps.config.tunnel?.tunnelId ?? null,
      last_reconcile_at: null,
      error: deps.config.tunnel ? null : (deps.config.tunnelError ?? null),
    };
  }

  private get db() {
    return this.deps.db;
  }

  /** Console token first (it can be rotated without a restart), then the environment. */
  async token(): Promise<{ token: string; source: 'settings' | 'env' } | null> {
    const saved = await getSetting(this.db, this.deps.ring, CLOUDFLARE_TOKEN_SETTING).catch((e: unknown) => {
      this.deps.log.error({ err: (e as Error).message }, 'cloudflare token does not decrypt');
      return undefined;
    });
    if (saved) return { token: saved, source: 'settings' };
    if (this.deps.config.envToken) return { token: this.deps.config.envToken, source: 'env' };
    return null;
  }

  private async zones() {
    return this.db.selectFrom('cloudflare_zones').select(['zone_id', 'zone_name']).execute();
  }

  private async refreshStatus(): Promise<{ token: string } | null> {
    const t = await this.token();
    this.status.token_source = t?.source ?? null;
    this.status.configured = !!t && !!this.deps.config.tunnel;
    return t;
  }

  private async audit(action: string, details: Record<string, unknown>, app: LiveApp | null) {
    await this.db
      .insertInto('audit_log')
      .values({
        app_slug: app?.slug ?? null,
        shop_domain: null,
        actor: 'deployer',
        action,
        details: JSON.stringify({ ...details, ...(app ? { app_id: app.id } : {}) }),
        ip: null,
      })
      .execute()
      .catch((e: unknown) => this.deps.log.error({ err: (e as Error).message }, 'dns audit write failed'));
    this.deps.log.info({ audit: action, app: app?.slug, details }, 'audit');
  }

  private async setRow(
    app: LiveApp,
    status: AppDnsStatus,
    fields: Partial<{
      zone_id: string | null;
      zone_name: string | null;
      record_id: string | null;
      ingress_added: boolean;
      last_error: string | null;
      attempts: number;
      next_attempt_at: Date;
      synced_at: Date | null;
    }>,
  ) {
    const now = this.now();
    const values = { status, updated_at: now, ...fields };
    await this.db
      .insertInto('app_dns')
      .values({ app_id: app.id, hostname: app.hostname, ...values })
      .onConflict((oc) => oc.column('app_id').doUpdateSet({ hostname: app.hostname, ...values }))
      .execute();
  }

  /**
   * Ask for a (re)sync of one app soon: called by the deploy job (never awaited by it) and by the
   * console "Retry" (which writes the same row change itself).
   */
  async kick(appId: string): Promise<void> {
    const app = await this.liveApp(appId);
    if (!app) return;
    await this.db
      .insertInto('app_dns')
      .values({ app_id: app.id, hostname: app.hostname, status: 'pending' })
      .onConflict((oc) =>
        oc
          .column('app_id')
          .doUpdateSet({ next_attempt_at: this.now(), updated_at: this.now() })
          .where('app_dns.status', 'in', ['pending', 'error']),
      )
      .execute();
  }

  private async liveApp(appId: string): Promise<LiveApp | null> {
    const app = await this.db
      .selectFrom('deployed_apps')
      .select(['id', 'slug', 'hostname'])
      .where('id', '=', appId)
      .where('deleted_at', 'is', null)
      .where('status', '!=', 'deleting')
      .executeTakeFirst();
    return app ?? null;
  }

  /** DNS loop: give every live app a row, then sync the rows that are due. */
  async processDue(): Promise<number> {
    await this.refreshStatus();
    await this.db
      .insertInto('app_dns')
      .columns(['app_id', 'hostname'])
      .expression((eb) =>
        eb
          .selectFrom('deployed_apps')
          .select(['id', 'hostname'])
          .where('deleted_at', 'is', null)
          .where('status', '!=', 'deleting')
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom('app_dns').select('app_id').whereRef('app_dns.app_id', '=', 'deployed_apps.id'),
              ),
            ),
          ),
      )
      .onConflict((oc) => oc.column('app_id').doNothing())
      .execute();
    const due = await this.db
      .selectFrom('app_dns')
      .innerJoin('deployed_apps', 'deployed_apps.id', 'app_dns.app_id')
      .select('app_dns.app_id')
      .where('deployed_apps.deleted_at', 'is', null)
      .where('app_dns.status', 'in', ['pending', 'error', 'conflict'])
      // Database clock: rows inserted with the column default (now()) are due at once.
      .where('app_dns.next_attempt_at', '<=', sql<Date>`greatest(now(), ${this.now()}::timestamptz)`)
      .orderBy('app_dns.next_attempt_at')
      .limit(BATCH)
      .execute();
    for (const r of due) await this.syncApp(r.app_id);
    return due.length;
  }

  /** Bring one app's record and ingress rule to the desired state. Never throws. */
  async syncApp(appId: string): Promise<AppDnsStatus | null> {
    return this.lock.run(async () => {
      const app = await this.liveApp(appId);
      if (!app) return null;
      const prev = await this.db
        .selectFrom('app_dns')
        .select(['attempts'])
        .where('app_id', '=', app.id)
        .executeTakeFirst();
      const attempts = prev?.attempts ?? 0;
      const zones = await this.zones();
      const m = managedZone(app.hostname, zones);
      if (!m.zone) {
        await this.setRow(app, 'not_managed', {
          zone_id: null,
          zone_name: null,
          record_id: null,
          last_error: zoneForHost(app.hostname, zones) ? m.reason : null,
          attempts: 0,
          synced_at: this.now(),
        });
        return 'not_managed';
      }
      const zone = m.zone;
      const base = { zone_id: zone.zone_id, zone_name: zone.zone_name };
      try {
        if ((this.deps.config.reservedHostnames ?? []).includes(app.hostname))
          throw new DnsConflict(`${app.hostname} is a platform hostname`);
        const t = await this.refreshStatus();
        if (!t)
          throw new Error('no Cloudflare API token configured (console Settings or CLOUDFLARE_API_TOKEN)');
        const tunnel = this.deps.config.tunnel;
        if (!tunnel)
          throw new Error(
            this.deps.config.tunnelError ?? 'CLOUDFLARE_TUNNEL_TOKEN is not set: no tunnel to point to',
          );
        const recordId = await this.ensureRecord(t.token, tunnel, zone.zone_id, app);
        const added = await this.ensureIngress(t.token, tunnel, app);
        await this.setRow(app, 'active', {
          ...base,
          record_id: recordId,
          ingress_added: added,
          last_error: null,
          attempts: 0,
          synced_at: this.now(),
        });
        return 'active';
      } catch (e) {
        const conflict = e instanceof DnsConflict;
        const msg = cloudflareErrorText(e);
        const n = attempts + 1;
        let delay = conflict
          ? CONFLICT_RECHECK_MS
          : Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** Math.min(attempts, 10));
        if (e instanceof CloudflareError && e.retryAt)
          delay = Math.max(delay, e.retryAt.getTime() - this.now().getTime());
        await this.setRow(app, conflict ? 'conflict' : 'error', {
          ...base,
          last_error: msg,
          attempts: n,
          next_attempt_at: new Date(this.now().getTime() + delay),
        });
        if (conflict) await this.audit('dns.conflict', { hostname: app.hostname, reason: msg }, app);
        else this.deps.log.warn({ app: app.slug, err: msg, attempts: n }, 'cloudflare dns sync failed');
        return conflict ? 'conflict' : 'error';
      }
    });
  }

  private async ensureRecord(
    token: string,
    tunnel: TunnelRef,
    zoneId: string,
    app: LiveApp,
  ): Promise<string> {
    const api = this.deps.api;
    const target = tunnelTarget(tunnel.tunnelId);
    const records = await api.listDnsRecords(token, zoneId, { name: app.hostname });
    const mine = records.filter((r) => recordOwnership(r, app.id) === 'this_app');
    for (const r of records) {
      const own = recordOwnership(r, app.id);
      if (own === 'foreign')
        throw new DnsConflict(
          `a ${r.type} record for ${app.hostname} already exists and was not created by AppHarbor: it was left untouched`,
        );
      if (own === 'other_app') {
        const ownerId = ownerAppId(r.comment)!;
        const owner = await this.db
          .selectFrom('deployed_apps')
          .select(['id', 'deleted_at'])
          .where('id', '=', ownerId)
          .executeTakeFirst();
        // Only a record of an app deleted in this database is ours to replace (slug reuse).
        if (!owner || !owner.deleted_at)
          throw new DnsConflict(`the DNS record for ${app.hostname} belongs to another app (${ownerId})`);
        await api.deleteDnsRecord(token, zoneId, r.id);
        await this.audit(
          'dns.record_deleted',
          { hostname: app.hostname, record_id: r.id, previous_app_id: ownerId, reason: 'slug reused' },
          app,
        );
      }
    }
    const [keep, ...extra] = mine;
    for (const r of extra) {
      await api.deleteDnsRecord(token, zoneId, r.id);
      await this.audit(
        'dns.record_deleted',
        { hostname: app.hostname, record_id: r.id, reason: 'duplicate' },
        app,
      );
    }
    if (keep) {
      if (keep.type !== 'CNAME' || keep.content !== target || keep.proxied !== true) {
        await api.updateDnsRecord(token, zoneId, keep.id, { type: 'CNAME', content: target, proxied: true });
        await this.audit(
          'dns.record_updated',
          { hostname: app.hostname, record_id: keep.id, content: target },
          app,
        );
      }
      return keep.id;
    }
    const created = await api.createDnsRecord(token, zoneId, {
      type: 'CNAME',
      name: app.hostname,
      content: target,
      proxied: true,
      comment: appComment(app.id),
    });
    await this.audit(
      'dns.record_created',
      { hostname: app.hostname, record_id: created.id, content: target },
      app,
    );
    return created.id;
  }

  /**
   * Tunnel configuration read-modify-write under the advisory lock. Returns true when the rule
   * routing the host is one the platform added (tracked), false when another rule covers it.
   */
  private async withIngressLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await sql`set local lock_timeout = '30s'`.execute(trx);
      await sql`select pg_advisory_xact_lock(hashtext(${INGRESS_LOCK_NAME}))`.execute(trx);
      return fn();
    });
  }

  private async ensureIngress(token: string, tunnel: TunnelRef, app: LiveApp): Promise<boolean> {
    const api = this.deps.api;
    return this.withIngressLock(async () => {
      const cur = await api.getTunnelConfig(token, tunnel);
      if (cur.source !== 'cloudflare') {
        // The ingress rules are not managed through the API (locally-managed tunnel, or a
        // configuration Cloudflare does not expose): never PUT one. The host is fine as long as an
        // existing rule (typically a wildcard) already sends it to this platform's proxy.
        if (await this.routed(app.hostname)) return false;
        throw new Error(
          `${app.hostname} does not reach AppHarbor yet and the tunnel's ingress rules cannot be edited through the API (source: ${cur.source ?? 'unknown'}): add a public hostname *.${app.hostname.slice(app.hostname.indexOf('.') + 1)} -> http://proxy:8080 to the tunnel`,
        );
      }
      const plan = planIngressAdd(cur.config ?? {}, app.hostname, this.service);
      if (plan.action === 'conflict') throw new DnsConflict(plan.reason);
      if (plan.action === 'covered') {
        const tracked = await this.db
          .updateTable('cloudflare_ingress_rules')
          .set({ app_id: app.id })
          .where('hostname', '=', app.hostname)
          .executeTakeFirst();
        return Number(tracked.numUpdatedRows) > 0;
      }
      await api.putTunnelConfig(token, tunnel, plan.config);
      const after = await api.getTunnelConfig(token, tunnel);
      if (planIngressAdd(after.config ?? {}, app.hostname, this.service).action !== 'covered')
        throw new Error('the tunnel configuration did not keep the new ingress rule (concurrent change?)');
      await this.db
        .insertInto('cloudflare_ingress_rules')
        .values({ hostname: app.hostname, app_id: app.id })
        .onConflict((oc) => oc.column('hostname').doUpdateSet({ app_id: app.id }))
        .execute();
      await this.audit('dns.ingress_added', { hostname: app.hostname, service: this.service }, app);
      return true;
    });
  }

  private async routed(hostname: string): Promise<boolean> {
    try {
      return await (this.deps.probeRoute ?? probeRoute)(hostname);
    } catch {
      return false;
    }
  }

  /** Remove the tracked ingress rule of a hostname no live app uses. */
  private async releaseIngress(token: string, tunnel: TunnelRef, hostname: string, app: LiveApp | null) {
    const api = this.deps.api;
    return this.withIngressLock(async () => {
      const tracked = await this.db
        .selectFrom('cloudflare_ingress_rules')
        .select('app_id')
        .where('hostname', '=', hostname)
        .executeTakeFirst();
      if (!tracked) return false;
      const user = await this.db
        .selectFrom('deployed_apps')
        .select('id')
        .where('hostname', '=', hostname)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (user) {
        // The hostname belongs to a live app again (slug reuse): the rule is still needed.
        await this.db
          .updateTable('cloudflare_ingress_rules')
          .set({ app_id: user.id })
          .where('hostname', '=', hostname)
          .execute();
        return false;
      }
      const cur = await api.getTunnelConfig(token, tunnel);
      const plan = planIngressRemove(cur.config ?? {}, hostname, this.service);
      if (plan.action === 'remove') {
        await api.putTunnelConfig(token, tunnel, plan.config);
        const after = await api.getTunnelConfig(token, tunnel);
        if (planIngressRemove(after.config ?? {}, hostname, this.service).action !== 'none')
          throw new Error('the tunnel configuration still has the removed ingress rule');
        await this.audit('dns.ingress_removed', { hostname, service: this.service }, app);
      }
      await this.db.deleteFrom('cloudflare_ingress_rules').where('hostname', '=', hostname).execute();
      return plan.action === 'remove';
    });
  }

  /**
   * Called by the delete job (before the slug can be released). Only records whose comment names
   * THIS app id are deleted, so a new app that reused the slug is never affected. Throws on API
   * errors; the caller records them and carries on (the reconcile loop retries orphans).
   */
  async removeApp(app: { id: string; slug: string; hostname: string }): Promise<Record<string, unknown>> {
    return this.lock.run(async () => {
      const t = await this.refreshStatus();
      const zones = await this.zones();
      const zone = zoneForHost(app.hostname, zones);
      const out: Record<string, unknown> = { records_deleted: 0, ingress_removed: false };
      if (t && zone) {
        const records = await this.deps.api.listDnsRecords(t.token, zone.zone_id, { name: app.hostname });
        for (const r of records.filter((x) => recordOwnership(x, app.id) === 'this_app')) {
          await this.deps.api.deleteDnsRecord(t.token, zone.zone_id, r.id);
          out.records_deleted = (out.records_deleted as number) + 1;
          await this.audit(
            'dns.record_deleted',
            { hostname: app.hostname, record_id: r.id, reason: 'app deleted' },
            app,
          );
        }
      }
      if (t && this.deps.config.tunnel)
        out.ingress_removed = await this.releaseIngress(t.token, this.deps.config.tunnel, app.hostname, app);
      else if (!t) out.skipped = 'no Cloudflare API token';
      await this.db.deleteFrom('app_dns').where('app_id', '=', app.id).execute();
      return out;
    });
  }

  /**
   * Full reconcile (every few minutes): re-sync every live managed app (repairs a deleted record
   * or rule), then remove orphans the platform created for apps deleted in this database.
   */
  async reconcile(): Promise<void> {
    const t = await this.refreshStatus();
    this.status.last_reconcile_at = this.now().toISOString();
    if (!t) {
      this.status.error = null;
      // Rows of managed apps still get their status (error: no token).
      await this.processDue();
      return;
    }
    const apps = await this.db
      .selectFrom('deployed_apps')
      .leftJoin('app_dns', 'app_dns.app_id', 'deployed_apps.id')
      .select(['deployed_apps.id', 'app_dns.status', 'app_dns.next_attempt_at'])
      .where('deployed_apps.deleted_at', 'is', null)
      .where('deployed_apps.status', '!=', 'deleting')
      .execute();
    for (const a of apps) {
      // Conflicts and backing-off errors wait for their own schedule (or a manual Retry).
      if (
        (a.status === 'conflict' || a.status === 'error') &&
        a.next_attempt_at &&
        a.next_attempt_at > this.now()
      )
        continue;
      await this.syncApp(a.id);
    }
    try {
      await this.lock.run(() => this.removeOrphans(t.token));
      this.status.error = this.deps.config.tunnel ? null : (this.deps.config.tunnelError ?? null);
    } catch (e) {
      this.status.error = cloudflareErrorText(e);
      this.deps.log.warn({ err: this.status.error }, 'cloudflare orphan sweep failed');
    }
  }

  private async removeOrphans(token: string): Promise<void> {
    const api = this.deps.api;
    for (const zone of await this.zones()) {
      const records = await api.listDnsRecords(token, zone.zone_id, { commentPrefix: OWNER_COMMENT_PREFIX });
      for (const r of records) {
        const ownerId = ownerAppId(r.comment);
        if (!ownerId) continue;
        const owner = await this.db
          .selectFrom('deployed_apps')
          .select(['id', 'slug', 'hostname', 'deleted_at'])
          .where('id', '=', ownerId)
          .executeTakeFirst();
        // Unknown id (another installation sharing the zone?): not ours to judge, left alone.
        if (!owner || !owner.deleted_at) continue;
        await api.deleteDnsRecord(token, zone.zone_id, r.id);
        await this.audit(
          'dns.record_deleted',
          { hostname: r.name, record_id: r.id, reason: 'orphan of a deleted app' },
          { id: owner.id, slug: owner.slug, hostname: owner.hostname },
        );
      }
    }
    const tunnel = this.deps.config.tunnel;
    if (!tunnel) return;
    const orphans = await this.db
      .selectFrom('cloudflare_ingress_rules')
      .select(['hostname'])
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('deployed_apps')
              .select('id')
              .whereRef('deployed_apps.hostname', '=', 'cloudflare_ingress_rules.hostname')
              .where('deployed_apps.deleted_at', 'is', null),
          ),
        ),
      )
      .execute();
    for (const o of orphans) await this.releaseIngress(token, tunnel, o.hostname, null);
  }
}

/**
 * True when https://<hostname>/.well-known/appharbor-route-probe is answered by this platform's
 * Caddy (docker/caddy/Caddyfile, snippet appharbor_no_apps). The hostname is an app hostname the
 * platform validated (first-level subdomain of an enabled zone), never user-supplied free text.
 */
export async function probeRoute(hostname: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hostname)) return false;
  const res = await fetchImpl(`https://${hostname}/.well-known/appharbor-route-probe`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
    headers: { 'cache-control': 'no-cache' },
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    return false;
  }
  const text = (await res.text()).slice(0, 64);
  return text.trim() === 'appharbor-route-ok';
}
