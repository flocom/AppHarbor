/**
 * Cloudflare integration shared by the console (token verification, zone listing) and the
 * deployer (DNS records + tunnel ingress for app hostnames).
 *
 * Security:
 *  - The API base URL is fixed (CLOUDFLARE_API). A different base is a TEST aid only and is
 *    refused in production by every env loader. No URL is ever built from user input: path
 *    segments are ids validated against strict patterns, query values are URL-encoded.
 *  - The API token only travels in the Authorization header to that base (redirects refused).
 *    It is never logged and never part of an error message.
 *  - The tunnel token's secret ("s") is dropped as soon as the token is parsed.
 *  - Every request has a timeout; 429 honours Retry-After; retries are bounded.
 *  - Text that comes back from Cloudflare (error messages, comments) is sanitised and length
 *    capped before it is stored or shown; callers still treat it as untrusted.
 */

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';

/** platform_settings keys (encrypted, AAD "setting:<key>"). */
export const CLOUDFLARE_TOKEN_SETTING = 'cloudflare_api_token';
export const CLOUDFLARE_META_SETTING = 'cloudflare_api_token_meta';

/** Where the tunnel sends app traffic (the proxy alias on the edge network). */
export const TUNNEL_SERVICE = 'http://proxy:8080';

/** Comment put on every DNS record the platform creates; the suffix is the app id. */
export const OWNER_COMMENT_PREFIX = 'appharbor:app:';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CF_ID_RE = /^[0-9a-f]{32}$/;

export const isCloudflareId = (v: unknown): v is string => typeof v === 'string' && CF_ID_RE.test(v);
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

// ------------------------------------------------------------------------------- tunnel token

export interface TunnelRef {
  accountId: string;
  tunnelId: string;
}

/**
 * The connector token of a remotely-managed tunnel is base64(JSON {a: account id, t: tunnel id,
 * s: secret}). Only a and t are kept. The error never contains any part of the token.
 */
export function parseTunnelToken(token: string): TunnelRef {
  const bad = () => new Error('CLOUDFLARE_TUNNEL_TOKEN is not a valid tunnel token');
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096) throw bad();
  let obj: unknown;
  try {
    obj = JSON.parse(Buffer.from(token.trim(), 'base64').toString('utf8'));
  } catch {
    throw bad();
  }
  if (!obj || typeof obj !== 'object') throw bad();
  const { a, t } = obj as Record<string, unknown>;
  const tunnelId = typeof t === 'string' ? t.toLowerCase() : '';
  const accountId = typeof a === 'string' ? a.toLowerCase() : '';
  if (!isCloudflareId(accountId) || !isUuid(tunnelId)) throw bad();
  return { accountId, tunnelId };
}

export const tunnelTarget = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;

// ------------------------------------------------------------------------------- ownership

export const appComment = (appId: string) => `${OWNER_COMMENT_PREFIX}${appId}`;

/** App id an owner comment names, or null when the comment is not ours. */
export function ownerAppId(comment: string | null | undefined): string | null {
  if (typeof comment !== 'string' || !comment.startsWith(OWNER_COMMENT_PREFIX)) return null;
  const id = comment.slice(OWNER_COMMENT_PREFIX.length).trim();
  return isUuid(id) ? id : null;
}

export type Ownership = 'this_app' | 'other_app' | 'foreign';

/**
 * Who a DNS record belongs to, from the platform's point of view: created for this app, created
 * by the platform for another app id, or not created by the platform (never touched).
 */
export function recordOwnership(record: { comment?: string | null }, appId: string): Ownership {
  const owner = ownerAppId(record.comment);
  if (!owner) return 'foreign';
  return owner === appId ? 'this_app' : 'other_app';
}

// ------------------------------------------------------------------------------- domains

const norm = (d: string) => d.toLowerCase().replace(/\.$/, '');

/** Zone (longest suffix match) a hostname belongs to. */
export function zoneForHost<Z extends { zone_name: string }>(host: string, zones: readonly Z[]): Z | null {
  const h = norm(host);
  let best: Z | null = null;
  for (const z of zones) {
    const n = norm(z.zone_name);
    if ((h === n || h.endsWith(`.${n}`)) && (!best || n.length > norm(best.zone_name).length)) best = z;
  }
  return best;
}

export type DomainCheck<Z> =
  | { ok: true; zone: Z | null }
  | { ok: false; error: 'domain_not_enabled' | 'domain_too_deep'; message: string };

/**
 * May apps be created under `domain`? Allowed: PLATFORM_BASE_DOMAIN (always, as today) and the
 * apex of an enabled zone. A domain below a zone apex is refused: <slug>.<domain> would be two
 * levels under the zone, which Cloudflare's Universal SSL certificate does not cover.
 * `zone` is the enabled zone that manages the domain's hostnames (null = wildcard mode).
 */
export function checkAppDomain<Z extends { zone_name: string }>(
  domain: string,
  baseDomain: string | undefined,
  zones: readonly Z[],
): DomainCheck<Z> {
  const d = norm(domain);
  const apex = zones.find((z) => norm(z.zone_name) === d) ?? null;
  if (apex) return { ok: true, zone: apex };
  if (baseDomain && d === norm(baseDomain)) return { ok: true, zone: null };
  if (zoneForHost(d, zones))
    return {
      ok: false,
      error: 'domain_too_deep',
      message: `${d} is below an enabled zone's apex: <slug>.${d} would not be covered by Cloudflare's Universal SSL certificate; use the zone apex`,
    };
  return {
    ok: false,
    error: 'domain_not_enabled',
    message: `${d} is not an enabled domain (enable its Cloudflare zone in Settings first)`,
  };
}

/**
 * Is an app hostname managed by the integration, and in which zone? Only first-level names of an
 * enabled zone are managed (Universal SSL). Anything else keeps the wildcard mode.
 */
export function managedZone<Z extends { zone_name: string }>(
  host: string,
  zones: readonly Z[],
): { zone: Z } | { zone: null; reason: string } {
  const z = zoneForHost(host, zones);
  if (!z) return { zone: null, reason: 'hostname is not in an enabled Cloudflare zone (wildcard mode)' };
  const rest = norm(host).slice(0, -(norm(z.zone_name).length + 1));
  if (!rest || rest.includes('.'))
    return {
      zone: null,
      reason: `${host} is more than one level below the zone ${z.zone_name} (not covered by Universal SSL): manage it by hand`,
    };
  return { zone: z };
}

// ------------------------------------------------------------------------------- ingress

export interface IngressRule {
  hostname?: string;
  path?: string;
  service: string;
  [k: string]: unknown;
}

export interface TunnelConfig {
  ingress?: IngressRule[];
  [k: string]: unknown;
}

/** cloudflared semantics: "*.example.com" matches any name ending in ".example.com". */
export function hostMatches(pattern: string | undefined, host: string): boolean {
  if (pattern === undefined || pattern === '' || pattern === '*') return true;
  const p = norm(pattern);
  const h = norm(host);
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return p === h;
}

const sameService = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

const isCatchAll = (r: IngressRule) => !r.hostname && !r.path;

export type IngressPlan =
  { action: 'covered' } | { action: 'add'; config: TunnelConfig } | { action: 'conflict'; reason: string };

function checkShape(config: TunnelConfig | null | undefined): IngressRule[] {
  const ingress = config?.ingress;
  if (!Array.isArray(ingress) || ingress.length === 0)
    throw new Error('the tunnel has no ingress configuration (is it managed from the dashboard?)');
  for (const r of ingress)
    if (!r || typeof r !== 'object' || typeof r.service !== 'string')
      throw new Error('unexpected tunnel ingress rule shape');
  if (!isCatchAll(ingress[ingress.length - 1]!))
    throw new Error('the last tunnel ingress rule is not a catch-all');
  return ingress;
}

/**
 * Plan the addition of `host -> service` to a tunnel configuration. Every other rule and every
 * other configuration field is kept exactly (same objects, same order); the new rule goes before
 * the first rule that would otherwise catch the host (a wildcard or the catch-all), so the
 * catch-all stays last. A rule for exactly this host that routes elsewhere (or only some paths) is
 * someone else's: conflict, nothing changes.
 */
export function planIngressAdd(config: TunnelConfig, host: string, service: string): IngressPlan {
  const ingress = checkShape(config);
  const h = norm(host);
  for (const r of ingress)
    if (r.hostname && norm(r.hostname) === h && (r.path || !sameService(r.service, service)))
      return {
        action: 'conflict',
        reason: `the tunnel already has an ingress rule for ${h} that routes to another service or path`,
      };
  const idx = ingress.findIndex((r) => !r.path && hostMatches(r.hostname, h));
  const first = ingress[idx]!; // the catch-all always matches
  if (!isCatchAll(first) && sameService(first.service, service)) return { action: 'covered' };
  const rule: IngressRule = { hostname: h, service };
  return {
    action: 'add',
    config: { ...config, ingress: [...ingress.slice(0, idx), rule, ...ingress.slice(idx)] },
  };
}

/**
 * Plan the removal of the rule the platform added for `host`: only a rule that is exactly
 * {hostname: host, service} (no path, no other field) is removed; anything else is left alone.
 */
export function planIngressRemove(
  config: TunnelConfig,
  host: string,
  service: string,
): { action: 'none' } | { action: 'remove'; config: TunnelConfig } {
  const ingress = checkShape(config);
  const h = norm(host);
  const mine = (r: IngressRule) =>
    !!r.hostname &&
    norm(r.hostname) === h &&
    sameService(r.service, service) &&
    Object.keys(r).every((k) => k === 'hostname' || k === 'service');
  if (!ingress.some(mine)) return { action: 'none' };
  return { action: 'remove', config: { ...config, ingress: ingress.filter((r) => !mine(r)) } };
}

// ------------------------------------------------------------------------------- API client

export type CloudflareErrorKind =
  | 'unauthorized' // 401 / 403: token invalid or missing a permission
  | 'not_found'
  | 'rate_limited'
  | 'conflict' // 4xx refused by the API (e.g. record already exists)
  | 'http' // 5xx
  | 'network'
  | 'invalid_response';

export class CloudflareError extends Error {
  constructor(
    readonly kind: CloudflareErrorKind,
    message: string,
    readonly status: number | null = null,
    readonly retryAt: Date | null = null,
  ) {
    super(message);
    this.name = 'CloudflareError';
  }
}

/** Single line, printable, capped; anything shaped like a credential removed. */
export function sanitizeCloudflareText(s: unknown, max = 300): string {
  const str = typeof s === 'string' ? s : String(s ?? '');
  // Control characters (C0, DEL, C1) and line / paragraph separators become spaces.
  const flat = [...str]
    .map((ch) => {
      const c = ch.charCodeAt(0);
      return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 ? ' ' : ch;
    })
    .join('');
  return flat
    .replace(/ {2,}/g, ' ')
    .replace(/\b(Bearer)\s+\S+/gi, '$1 [redacted]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]')
    .trim()
    .slice(0, max);
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  comment?: string | null;
}

export interface Zone {
  id: string;
  name: string;
  status: string;
  account_id: string | null;
}

export interface TokenVerification {
  id: string | null;
  status: string;
  expires_on: string | null;
}

export interface CloudflareApiOptions {
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** Attempts per call, including the first (default 3). */
  maxAttempts?: number;
  /** Longest Retry-After honoured in-process (default 30 s); longer = rate_limited error. */
  maxRetryWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  userAgent?: string;
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MAX_PAGES = 20;

export class CloudflareApi {
  private readonly base: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly maxRetryWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly userAgent: string;

  constructor(
    private readonly fetchImpl: typeof fetch,
    base: string = CLOUDFLARE_API,
    opts: CloudflareApiOptions = {},
  ) {
    this.base = base.replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.maxAttempts = Math.max(1, Math.min(opts.maxAttempts ?? 3, 5));
    this.maxRetryWaitMs = opts.maxRetryWaitMs ?? 30_000;
    this.sleep = opts.sleep ?? sleepMs;
    this.userAgent = opts.userAgent ?? 'appharbor';
  }

  private async call<T>(
    token: string,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ result: T; info: Record<string, unknown> | null }> {
    if (!token) throw new CloudflareError('unauthorized', 'no Cloudflare API token configured');
    let lastErr: CloudflareError | null = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            'user-agent': this.userAgent,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
        lastErr = new CloudflareError(
          'network',
          timeout ? 'Cloudflare API timeout' : 'Cloudflare API unreachable',
        );
        if (attempt < this.maxAttempts) await this.sleep(500 * 2 ** (attempt - 1));
        continue;
      }
      let json: Record<string, unknown> | null;
      try {
        const text = await res.text();
        json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        json = null;
      }
      if (res.status === 429) {
        const ra = res.headers.get('retry-after');
        const waitMs = ra && /^\d{1,6}$/.test(ra.trim()) ? Number(ra.trim()) * 1000 : 5000;
        lastErr = new CloudflareError(
          'rate_limited',
          'Cloudflare API rate limit reached',
          429,
          new Date(Date.now() + waitMs),
        );
        if (attempt < this.maxAttempts && waitMs <= this.maxRetryWaitMs) {
          await this.sleep(waitMs);
          continue;
        }
        throw lastErr;
      }
      // The API may echo request data: the token is cut out of anything kept.
      const message = apiErrorMessage(json, res.status).split(token).join('[redacted]');
      if (res.status >= 500) {
        lastErr = new CloudflareError('http', message, res.status);
        if (attempt < this.maxAttempts) await this.sleep(500 * 2 ** (attempt - 1));
        continue;
      }
      if (res.status === 401 || res.status === 403)
        throw new CloudflareError('unauthorized', message, res.status);
      if (res.status === 404) throw new CloudflareError('not_found', message, 404);
      if (!res.ok || !json || json.success !== true)
        throw new CloudflareError('conflict', message, res.status);
      return {
        result: json.result as T,
        info: (json.result_info as Record<string, unknown> | undefined) ?? null,
      };
    }
    throw lastErr ?? new CloudflareError('network', 'Cloudflare API unreachable');
  }

  private async paged<T>(token: string, path: string, params: Record<string, string>): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams({ ...params, page: String(page), per_page: '50' });
      const { result, info } = await this.call<T[]>(token, 'GET', `${path}?${q.toString()}`);
      if (!Array.isArray(result))
        throw new CloudflareError('invalid_response', 'unexpected Cloudflare API response');
      out.push(...result);
      const totalPages = typeof info?.total_pages === 'number' ? info.total_pages : 1;
      if (page >= totalPages || result.length === 0) break;
    }
    return out;
  }

  /** GET /user/tokens/verify (user tokens), else /accounts/{a}/tokens/verify (account tokens). */
  async verifyToken(token: string, accountId?: string | null): Promise<TokenVerification> {
    let r: { id?: string; status?: string; expires_on?: string };
    try {
      r = (await this.call<typeof r>(token, 'GET', '/user/tokens/verify')).result;
    } catch (e) {
      if (!(e instanceof CloudflareError) || !accountId || !isCloudflareId(accountId)) throw e;
      if (e.kind !== 'unauthorized' && e.kind !== 'not_found') throw e;
      r = (await this.call<typeof r>(token, 'GET', `/accounts/${accountId}/tokens/verify`)).result;
    }
    return {
      id: typeof r?.id === 'string' ? sanitizeCloudflareText(r.id, 64) : null,
      status: typeof r?.status === 'string' ? sanitizeCloudflareText(r.status, 32) : 'unknown',
      expires_on: typeof r?.expires_on === 'string' ? sanitizeCloudflareText(r.expires_on, 40) : null,
    };
  }

  async listZones(token: string): Promise<Zone[]> {
    const rows = await this.paged<{ id: string; name: string; status: string; account?: { id?: string } }>(
      token,
      '/zones',
      {},
    );
    return rows
      .filter((z) => isCloudflareId(z?.id) && typeof z.name === 'string')
      .map((z) => ({
        id: z.id,
        name: sanitizeCloudflareText(z.name, 253).toLowerCase(),
        status: sanitizeCloudflareText(z.status, 32),
        account_id: isCloudflareId(z.account?.id) ? z.account!.id! : null,
      }));
  }

  async listDnsRecords(
    token: string,
    zoneId: string,
    filter: { name?: string; commentPrefix?: string },
  ): Promise<DnsRecord[]> {
    assertId(zoneId);
    const params: Record<string, string> = {};
    if (filter.name) params['name.exact'] = filter.name;
    if (filter.commentPrefix) params['comment.startswith'] = filter.commentPrefix;
    const rows = await this.paged<DnsRecord>(token, `/zones/${zoneId}/dns_records`, params);
    return rows.filter((r) => isCloudflareId(r?.id) && typeof r.name === 'string');
  }

  async createDnsRecord(
    token: string,
    zoneId: string,
    rec: { type: 'CNAME'; name: string; content: string; proxied: boolean; comment: string },
  ): Promise<DnsRecord> {
    assertId(zoneId);
    const { result } = await this.call<DnsRecord>(token, 'POST', `/zones/${zoneId}/dns_records`, {
      ...rec,
      ttl: 1,
    });
    if (!isCloudflareId(result?.id))
      throw new CloudflareError('invalid_response', 'unexpected Cloudflare API response');
    return result;
  }

  async updateDnsRecord(
    token: string,
    zoneId: string,
    recordId: string,
    patch: Partial<{ type: 'CNAME'; content: string; proxied: boolean; comment: string }>,
  ): Promise<DnsRecord> {
    assertId(zoneId);
    assertId(recordId);
    return (await this.call<DnsRecord>(token, 'PATCH', `/zones/${zoneId}/dns_records/${recordId}`, patch))
      .result;
  }

  /** Idempotent: an already deleted record is not an error. */
  async deleteDnsRecord(token: string, zoneId: string, recordId: string): Promise<void> {
    assertId(zoneId);
    assertId(recordId);
    try {
      await this.call(token, 'DELETE', `/zones/${zoneId}/dns_records/${recordId}`);
    } catch (e) {
      if (e instanceof CloudflareError && e.kind === 'not_found') return;
      throw e;
    }
  }

  async getTunnelConfig(
    token: string,
    ref: TunnelRef,
  ): Promise<{ config: TunnelConfig | null; source: string | null; version: number | null }> {
    assertTunnel(ref);
    const { result } = await this.call<{ config?: TunnelConfig | null; source?: string; version?: number }>(
      token,
      'GET',
      `/accounts/${ref.accountId}/cfd_tunnel/${ref.tunnelId}/configurations`,
    );
    return {
      config: result?.config && typeof result.config === 'object' ? result.config : null,
      source: typeof result?.source === 'string' ? result.source : null,
      version: typeof result?.version === 'number' ? result.version : null,
    };
  }

  async putTunnelConfig(token: string, ref: TunnelRef, config: TunnelConfig): Promise<void> {
    assertTunnel(ref);
    await this.call(token, 'PUT', `/accounts/${ref.accountId}/cfd_tunnel/${ref.tunnelId}/configurations`, {
      config,
    });
  }
}

function assertId(id: string) {
  if (!isCloudflareId(id)) throw new CloudflareError('invalid_response', 'invalid Cloudflare id');
}

function assertTunnel(ref: TunnelRef) {
  if (!isCloudflareId(ref.accountId) || !isUuid(ref.tunnelId))
    throw new CloudflareError('invalid_response', 'invalid tunnel reference');
}

function apiErrorMessage(json: Record<string, unknown> | null, status: number): string {
  const errors = Array.isArray(json?.errors) ? (json!.errors as { code?: unknown; message?: unknown }[]) : [];
  const parts = errors
    .slice(0, 3)
    .map(
      (e) => `${typeof e?.code === 'number' ? `${e.code}: ` : ''}${sanitizeCloudflareText(e?.message, 160)}`,
    )
    .filter((s) => s.trim());
  return parts.length ? `Cloudflare API ${status}: ${parts.join('; ')}` : `Cloudflare API ${status}`;
}

/** Short, safe description of an error for storage (app_dns.last_error, status). */
export function cloudflareErrorText(e: unknown): string {
  if (e instanceof CloudflareError) return sanitizeCloudflareText(e.message);
  if (e instanceof Error) return sanitizeCloudflareText(e.message);
  return 'unknown error';
}
