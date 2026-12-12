import { sql } from 'kysely';
import {
  checkAppDomain,
  CLOUDFLARE_META_SETTING,
  CLOUDFLARE_TOKEN_SETTING,
  CloudflareError,
  cloudflareErrorText,
  managedZone,
  type Zone,
} from '../../platform/shared/cloudflare.js';
import { readDeployerStatus } from '../../platform/shared/status.js';
import { auditAs, type Actor, type ServiceCtx } from '../lib/actor.js';
import { fail } from '../lib/http.js';
import { getMutableApp, type AppRef } from './apps.js';
import { getSetting, putSetting } from './settings.js';

/**
 * Cloudflare integration, console side: API token (stored encrypted like the GitHub token, never
 * returned: only its last 4 characters and the verified permissions are), the zones enabled for
 * app hostnames, the platform default domain, and per-app DNS status / retry. The console only
 * writes rows: the deployer talks to Cloudflare for DNS records and the tunnel.
 */

export interface CloudflareTokenMeta {
  valid: boolean;
  status: string | null;
  last4: string;
  checks: {
    token_active: boolean;
    zone_read: boolean;
    dns_read: boolean;
    /** null = not checked (the deployer has not reported its tunnel yet). */
    tunnel_read: boolean | null;
  };
  zones: { id: string; name: string; dns_read: boolean }[];
  warnings: string[];
  checked_at: string;
  error: string | null;
}

type Ctx = ServiceCtx;

/** Console token first, then CLOUDFLARE_API_TOKEN (headless installs). */
export async function cloudflareToken(ctx: Pick<Ctx, 'db' | 'ring' | 'env'>) {
  const saved = await getSetting(ctx, CLOUDFLARE_TOKEN_SETTING);
  if (saved) return { token: saved, source: 'settings' as const };
  const env = ctx.env.CLOUDFLARE_API_TOKEN;
  return env ? { token: env, source: 'env' as const } : null;
}

async function tunnelRef(ctx: Pick<Ctx, 'db'>) {
  const st = (await readDeployerStatus(ctx.db))?.state.cloudflare;
  return st?.account_id && st.tunnel_id ? { accountId: st.account_id, tunnelId: st.tunnel_id } : null;
}

/**
 * Verify a token: /user/tokens/verify, then what it can see (zones), whether it can read DNS in
 * each zone, and the tunnel configuration (when the deployer reported its tunnel). Edit rights are
 * only proven by the first write; the README lists the exact permissions to grant.
 */
export async function inspectCloudflareToken(ctx: Ctx, token: string): Promise<CloudflareTokenMeta> {
  const meta: CloudflareTokenMeta = {
    valid: false,
    status: null,
    last4: token.slice(-4),
    checks: { token_active: false, zone_read: false, dns_read: false, tunnel_read: null },
    zones: [],
    warnings: [],
    checked_at: ctx.now().toISOString(),
    error: null,
  };
  const tunnel = await tunnelRef(ctx);
  try {
    const v = await ctx.cloudflare.verifyToken(token, tunnel?.accountId);
    meta.status = v.status;
    meta.checks.token_active = v.status === 'active';
    if (!meta.checks.token_active) {
      meta.error = `token status: ${v.status}`;
      return meta;
    }
    const zones: Zone[] = await ctx.cloudflare.listZones(token);
    meta.checks.zone_read = zones.length > 0;
    for (const z of zones.slice(0, 50)) {
      let dns = false;
      try {
        await ctx.cloudflare.listDnsRecords(token, z.id, { name: `appharbor-check.${z.name}` });
        dns = true;
      } catch (e) {
        if (!(e instanceof CloudflareError) || e.kind !== 'unauthorized') throw e;
      }
      meta.zones.push({ id: z.id, name: z.name, dns_read: dns });
    }
    meta.checks.dns_read = meta.zones.some((z) => z.dns_read);
    if (tunnel) {
      try {
        await ctx.cloudflare.getTunnelConfig(token, tunnel);
        meta.checks.tunnel_read = true;
      } catch (e) {
        if (!(e instanceof CloudflareError) || (e.kind !== 'unauthorized' && e.kind !== 'not_found')) throw e;
        meta.checks.tunnel_read = false;
        meta.warnings.push(
          'the token cannot read the tunnel configuration (Account > Cloudflare Tunnel > Edit)',
        );
      }
    } else meta.warnings.push('tunnel access not checked yet: the deployer has not reported its tunnel');
    for (const z of meta.zones)
      if (!z.dns_read) meta.warnings.push(`no DNS access on ${z.name} (Zone > DNS > Edit)`);
    if (!meta.checks.zone_read)
      meta.error = 'the token sees no zone (Zone > Zone > Read, on the chosen zones)';
    else if (!meta.checks.dns_read)
      meta.error = 'the token cannot read DNS records in any zone (Zone > DNS > Edit)';
    meta.valid = !meta.error;
  } catch (e) {
    meta.error =
      e instanceof CloudflareError && e.kind === 'unauthorized'
        ? 'Cloudflare refused the token (invalid, expired or revoked)'
        : cloudflareErrorText(e);
  }
  return meta;
}

async function readMeta(ctx: Ctx): Promise<CloudflareTokenMeta | null> {
  try {
    const raw = await getSetting(ctx, CLOUDFLARE_META_SETTING);
    return raw ? (JSON.parse(raw) as CloudflareTokenMeta) : null;
  } catch {
    return null;
  }
}

async function enabledZones(ctx: Pick<Ctx, 'db'>) {
  return ctx.db
    .selectFrom('cloudflare_zones')
    .select(['zone_id', 'zone_name', 'is_default', 'enabled_at', 'enabled_by'])
    .orderBy('zone_name')
    .execute();
}

/** Domains an app may be created under (PLATFORM_BASE_DOMAIN + enabled zone apexes) and the default. */
export async function listDomains(ctx: Pick<Ctx, 'db' | 'env'>) {
  const zones = await enabledZones(ctx);
  const base = ctx.env.PLATFORM_BASE_DOMAIN.toLowerCase();
  const def = zones.find((z) => z.is_default)?.zone_name ?? base;
  const baseZone = managedZone(`x.${base}`, zones);
  const domains = [
    {
      domain: base,
      source: 'platform' as const,
      managed: !!baseZone.zone,
      zone_id: baseZone.zone?.zone_id ?? null,
    },
    ...zones
      .filter((z) => z.zone_name !== base)
      .map((z) => ({
        domain: z.zone_name,
        source: 'cloudflare' as const,
        managed: true,
        zone_id: z.zone_id,
      })),
  ].map((d) => ({ ...d, is_default: d.domain === def }));
  return { default_domain: def, domains };
}

/** Resolve the domain of a new app (explicit, else the default) and check it is allowed. */
export async function resolveAppDomain(ctx: Pick<Ctx, 'db' | 'env'>, requested: string | undefined) {
  const zones = await enabledZones(ctx);
  const def = zones.find((z) => z.is_default)?.zone_name ?? ctx.env.PLATFORM_BASE_DOMAIN;
  const domain = (requested ?? def).toLowerCase().replace(/\.$/, '');
  const chk = checkAppDomain(domain, ctx.env.PLATFORM_BASE_DOMAIN, zones);
  if (!chk.ok) fail(400, chk.error, { message: chk.message, domain });
  return domain;
}

export async function cloudflareStatus(ctx: Ctx) {
  const row = await ctx.db
    .selectFrom('platform_settings')
    .select(['updated_at', 'updated_by'])
    .where('key', '=', CLOUDFLARE_TOKEN_SETTING)
    .executeTakeFirst();
  const meta = row ? await readMeta(ctx) : null;
  const deployer = (await readDeployerStatus(ctx.db))?.state.cloudflare ?? null;
  return {
    token: row
      ? {
          configured: true as const,
          source: 'settings' as const,
          last4: meta?.last4 ?? null,
          valid: meta?.valid ?? null,
          checks: meta?.checks ?? null,
          warnings: meta?.warnings ?? [],
          zones_visible: meta?.zones.map((z) => ({ name: z.name, dns_read: z.dns_read })) ?? [],
          checked_at: meta?.checked_at ?? null,
          error: meta?.error ?? null,
          updated_at: row.updated_at,
          updated_by: row.updated_by,
        }
      : ctx.env.CLOUDFLARE_API_TOKEN
        ? { configured: true as const, source: 'env' as const, last4: ctx.env.CLOUDFLARE_API_TOKEN.slice(-4) }
        : { configured: false as const },
    ...(await listDomains(ctx)),
    zones: (await enabledZones(ctx)).map((z) => ({
      zone_id: z.zone_id,
      zone_name: z.zone_name,
      is_default: z.is_default,
    })),
    deployer,
  };
}

/** Set / replace the token, verified first. Callers proved a fresh passkey assertion. */
export async function setCloudflareToken(ctx: Ctx, who: Actor, token: string) {
  const meta = await inspectCloudflareToken(ctx, token);
  if (!meta.valid) {
    await auditAs(ctx, who, 'settings.cloudflare_token_rejected', { reason: meta.error });
    fail(422, 'cloudflare_token_invalid', { reason: meta.error, checks: meta.checks });
  }
  await putSetting(ctx, CLOUDFLARE_TOKEN_SETTING, token, who.actor);
  await putSetting(ctx, CLOUDFLARE_META_SETTING, JSON.stringify(meta), who.actor);
  await requeueDns(ctx, ['error']);
  await auditAs(ctx, who, 'settings.cloudflare_token_set', {
    last4: meta.last4,
    zones: meta.zones.map((z) => z.name),
    checks: meta.checks,
  });
  return publicMeta(meta);
}

const publicMeta = (m: CloudflareTokenMeta) => ({
  ok: true as const,
  valid: m.valid,
  last4: m.last4,
  checks: m.checks,
  zones: m.zones.map((z) => ({ id: z.id, name: z.name, dns_read: z.dns_read })),
  warnings: m.warnings,
  checked_at: m.checked_at,
  error: m.error,
});

/** "Verify": re-check the stored token (or the environment token) and list the zones it sees. */
export async function checkCloudflareToken(ctx: Ctx, who: Actor) {
  const t = await cloudflareToken(ctx);
  if (!t) fail(409, 'cloudflare_token_missing');
  const meta = await inspectCloudflareToken(ctx, t.token);
  if (t.source === 'settings')
    await putSetting(ctx, CLOUDFLARE_META_SETTING, JSON.stringify(meta), who.actor);
  await auditAs(ctx, who, 'settings.cloudflare_token_checked', {
    valid: meta.valid,
    reason: meta.error,
    source: t.source,
  });
  return { ...publicMeta(meta), source: t.source };
}

/** Callers proved a fresh passkey assertion. Records already created stay (and stay ours). */
export async function deleteCloudflareToken(ctx: Ctx, who: Actor) {
  await ctx.db
    .deleteFrom('platform_settings')
    .where('key', 'in', [CLOUDFLARE_TOKEN_SETTING, CLOUDFLARE_META_SETTING])
    .execute();
  await auditAs(ctx, who, 'settings.cloudflare_token_removed');
  return { ok: true as const };
}

/** Make the DNS rows in these states due now (the deployer picks them up within seconds). */
async function requeueDns(
  ctx: Pick<Ctx, 'db'>,
  states: ('error' | 'not_managed' | 'conflict' | 'pending')[],
) {
  await ctx.db
    .updateTable('app_dns')
    .set({ status: 'pending', attempts: 0, next_attempt_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
    .where('status', 'in', states)
    .execute();
}

/**
 * Choose the zones whose apex may hold app hostnames, and the default domain of new apps.
 * Callers proved a fresh passkey assertion. A zone still used by a live app cannot be disabled.
 */
export async function setAppDomains(
  ctx: Ctx,
  who: Actor,
  input: { zones: string[]; default_domain?: string | null },
) {
  const t = await cloudflareToken(ctx);
  if (!t) fail(409, 'cloudflare_token_missing');
  const wanted = [...new Set(input.zones.map((z) => z.toLowerCase().replace(/\.$/, '')))];
  let visible: Zone[];
  try {
    visible = await ctx.cloudflare.listZones(t.token);
  } catch (e) {
    fail(502, 'cloudflare_unavailable', { reason: cloudflareErrorText(e) });
  }
  const resolved = wanted.map((name) => {
    const z = visible.find((v) => v.name === name);
    if (!z)
      fail(400, 'zone_not_visible', {
        message: `the Cloudflare token cannot see the zone ${name}`,
        zone: name,
      });
    return z;
  });
  const current = await enabledZones(ctx);
  const removed = current.filter((c) => !resolved.some((r) => r.id === c.zone_id));
  for (const z of removed) {
    const user = await ctx.db
      .selectFrom('deployed_apps')
      .select(['slug', 'hostname'])
      .where('deleted_at', 'is', null)
      .where(sql<boolean>`hostname like ${`%.${z.zone_name}`}`)
      .execute();
    const inUse = user.filter((u) => u.hostname.slice(u.hostname.indexOf('.') + 1) === z.zone_name);
    if (inUse.length)
      fail(409, 'domain_in_use', {
        message: `${z.zone_name} is the domain of live apps (${inUse.map((u) => u.slug).join(', ')}): delete them first`,
        zone: z.zone_name,
      });
  }
  const newZones = resolved.map((r) => ({ zone_id: r.id, zone_name: r.name }));
  let def = input.default_domain ? input.default_domain.toLowerCase().replace(/\.$/, '') : null;
  if (def) {
    const chk = checkAppDomain(def, ctx.env.PLATFORM_BASE_DOMAIN, newZones);
    if (!chk.ok) fail(400, chk.error, { message: chk.message, domain: def });
    if (def === ctx.env.PLATFORM_BASE_DOMAIN.toLowerCase() && !newZones.some((z) => z.zone_name === def))
      def = null;
  }
  await ctx.db.transaction().execute(async (trx) => {
    if (removed.length)
      await trx
        .deleteFrom('cloudflare_zones')
        .where(
          'zone_id',
          'in',
          removed.map((r) => r.zone_id),
        )
        .execute();
    await trx
      .updateTable('cloudflare_zones')
      .set({ is_default: false })
      .where('is_default', '=', true)
      .execute();
    for (const z of newZones)
      await trx
        .insertInto('cloudflare_zones')
        .values({ ...z, is_default: z.zone_name === def, enabled_by: who.actor })
        .onConflict((oc) =>
          oc.column('zone_id').doUpdateSet({ zone_name: z.zone_name, is_default: z.zone_name === def }),
        )
        .execute();
  });
  // Apps whose hostname just became (un)managed are re-evaluated by the deployer right away.
  await requeueDns(ctx, ['not_managed', 'error']);
  await auditAs(ctx, who, 'settings.cloudflare_domains_set', {
    zones: newZones.map((z) => z.zone_name),
    default_domain: def ?? ctx.env.PLATFORM_BASE_DOMAIN,
  });
  return listDomains(ctx);
}

export type DnsView = {
  status: 'pending' | 'active' | 'conflict' | 'error' | 'not_managed';
  zone: string | null;
  last_error: string | null;
  attempts: number;
  next_attempt_at: Date | null;
  synced_at: Date | null;
};

/** DNS state of apps (missing row: the deployer has not looked at the app yet = pending). */
export async function dnsViews(ctx: Pick<Ctx, 'db'>, appIds: string[]): Promise<Map<string, DnsView>> {
  const out = new Map<string, DnsView>();
  if (!appIds.length) return out;
  const rows = await ctx.db
    .selectFrom('app_dns')
    .select(['app_id', 'status', 'zone_name', 'last_error', 'attempts', 'next_attempt_at', 'synced_at'])
    .where('app_id', 'in', appIds)
    .execute();
  for (const id of appIds) {
    const r = rows.find((x) => x.app_id === id);
    out.set(
      id,
      r
        ? {
            status: r.status,
            zone: r.zone_name,
            last_error: r.last_error,
            attempts: r.attempts,
            next_attempt_at: r.status === 'active' || r.status === 'not_managed' ? null : r.next_attempt_at,
            synced_at: r.synced_at,
          }
        : {
            status: 'pending',
            zone: null,
            last_error: null,
            attempts: 0,
            next_attempt_at: null,
            synced_at: null,
          },
    );
  }
  return out;
}

/** "Retry": make the app's DNS sync due now (the deployer does the work). */
export async function retryAppDns(ctx: Ctx, who: Actor, ref: AppRef) {
  const app = await getMutableApp(ctx, ref);
  await ctx.db
    .insertInto('app_dns')
    .values({ app_id: app.id, hostname: app.hostname, status: 'pending' })
    .onConflict((oc) =>
      oc.column('app_id').doUpdateSet({
        status: 'pending',
        attempts: 0,
        next_attempt_at: sql<Date>`now()`,
        updated_at: sql<Date>`now()`,
      }),
    )
    .execute();
  await auditAs(ctx, who, 'app.dns_retry', { hostname: app.hostname }, app);
  return { ok: true as const, status: 'pending' as const };
}
