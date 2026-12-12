/**
 * Local fake of the Cloudflare API subset the platform uses (token verify, zones, DNS records,
 * tunnel configuration), on a real HTTP server. Injected ONLY in tests through the base-URL
 * override (CLOUDFLARE_API_BASE / CloudflareApi constructor).
 */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IngressRule, TunnelConfig } from '../../src/platform/shared/cloudflare.js';

export interface FakeRecord {
  id: string;
  zone_id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  comment: string | null;
}

export const FAKE_ACCOUNT = 'acc0'.padEnd(32, '0');
export const FAKE_TUNNEL = '6ff42ae2-765d-4adf-8112-31c55c1551ef';

export const fakeTunnelToken = (account = FAKE_ACCOUNT, tunnel = FAKE_TUNNEL) =>
  Buffer.from(JSON.stringify({ a: account, t: tunnel, s: randomBytes(32).toString('base64') })).toString(
    'base64',
  );

const hexId = () => randomBytes(16).toString('hex');

export class FakeCloudflare {
  readonly tokens = new Set<string>();
  zones: { id: string; name: string; status: string; account: { id: string } }[] = [];
  readonly records = new Map<string, FakeRecord>();
  tunnel: { config: TunnelConfig; source: string; version: number } = {
    config: { ingress: [{ service: 'http_status:404' }] },
    source: 'cloudflare',
    version: 1,
  };
  /** The next N requests answer 429 with this Retry-After (seconds). */
  rateLimit = { remaining: 0, retryAfter: 1 };
  /** The next N requests answer 500. */
  failures = 0;
  readonly log: { method: string; path: string; auth: string | null }[] = [];
  /** Called after a PUT of the tunnel configuration is stored (simulate a concurrent change). */
  afterPut: ((cfg: TunnelConfig) => void) | null = null;
  private server: Server | null = null;
  url = '';

  addZone(name: string): string {
    const id = hexId();
    this.zones.push({ id, name, status: 'active', account: { id: FAKE_ACCOUNT } });
    return id;
  }

  addRecord(r: Omit<FakeRecord, 'id'>): FakeRecord {
    const rec = { ...r, id: hexId() };
    this.records.set(rec.id, rec);
    return rec;
  }

  recordsNamed(name: string) {
    return [...this.records.values()].filter((r) => r.name === name);
  }

  rules(): IngressRule[] {
    return this.tunnel.config.ingress ?? [];
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/client/v4`;
    return this.url;
  }

  async close() {
    await new Promise<void>((r) => this.server?.close(() => r()) ?? r());
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  private ok(res: ServerResponse, result: unknown, info?: unknown) {
    this.send(res, 200, {
      success: true,
      errors: [],
      messages: [],
      result,
      ...(info ? { result_info: info } : {}),
    });
  }

  private err(res: ServerResponse, status: number, code: number, message: string) {
    this.send(res, status, { success: false, errors: [{ code, message }], result: null });
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const t = Buffer.concat(chunks).toString('utf8');
    return t ? (JSON.parse(t) as Record<string, unknown>) : {};
  }

  private page<T>(res: ServerResponse, items: T[], q: URLSearchParams) {
    const per = Number(q.get('per_page') ?? 50);
    const page = Number(q.get('page') ?? 1);
    const total = Math.max(1, Math.ceil(items.length / per));
    this.ok(res, items.slice((page - 1) * per, page * per), {
      page,
      per_page: per,
      total_pages: total,
      count: items.length,
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const u = new URL(req.url ?? '/', 'http://x');
    const path = u.pathname.replace(/^\/client\/v4/, '');
    const auth = req.headers.authorization ?? null;
    this.log.push({ method: req.method ?? 'GET', path: `${path}${u.search}`, auth });
    if (this.rateLimit.remaining > 0) {
      this.rateLimit.remaining--;
      return this.send(
        res,
        429,
        { success: false, errors: [{ code: 971, message: 'rate limited' }] },
        {
          'retry-after': String(this.rateLimit.retryAfter),
        },
      );
    }
    if (this.failures > 0) {
      this.failures--;
      return this.err(res, 500, 1000, 'internal error');
    }
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!this.tokens.has(token)) return this.err(res, 403, 9109, 'Invalid access token');
    const m = (re: RegExp) => re.exec(path);
    let g: RegExpExecArray | null;

    if (path === '/user/tokens/verify' && req.method === 'GET')
      return this.ok(res, { id: 'tok1', status: 'active', expires_on: null });
    if (path === '/zones' && req.method === 'GET') return this.page(res, this.zones, u.searchParams);

    if ((g = m(/^\/zones\/([0-9a-f]{32})\/dns_records$/))) {
      const zoneId = g[1]!;
      if (!this.zones.some((z) => z.id === zoneId)) return this.err(res, 404, 7003, 'zone not found');
      if (req.method === 'GET') {
        const name = u.searchParams.get('name.exact');
        const prefix = u.searchParams.get('comment.startswith');
        const items = [...this.records.values()].filter(
          (r) =>
            r.zone_id === zoneId &&
            (!name || r.name === name) &&
            (!prefix || (r.comment ?? '').startsWith(prefix)),
        );
        return this.page(res, items, u.searchParams);
      }
      if (req.method === 'POST') {
        const b = await this.body(req);
        const name = String(b.name);
        // Cloudflare refuses a CNAME next to any other record of the same name.
        if (this.recordsNamed(name).length)
          return this.err(res, 400, 81053, 'An A, AAAA, or CNAME record with that host already exists.');
        const rec = this.addRecord({
          zone_id: zoneId,
          type: String(b.type),
          name,
          content: String(b.content),
          proxied: b.proxied === true,
          comment: typeof b.comment === 'string' ? b.comment : null,
        });
        return this.ok(res, rec);
      }
    }
    if ((g = m(/^\/zones\/([0-9a-f]{32})\/dns_records\/([0-9a-f]{32})$/))) {
      const rec = this.records.get(g[2]!);
      if (!rec || rec.zone_id !== g[1]) return this.err(res, 404, 81044, 'Record does not exist.');
      if (req.method === 'DELETE') {
        this.records.delete(rec.id);
        return this.ok(res, { id: rec.id });
      }
      if (req.method === 'PATCH') {
        const b = await this.body(req);
        Object.assign(rec, b);
        return this.ok(res, rec);
      }
    }
    if ((g = m(/^\/accounts\/([0-9a-f]{32})\/cfd_tunnel\/([0-9a-f-]{36})\/configurations$/))) {
      if (g[1] !== FAKE_ACCOUNT || g[2] !== FAKE_TUNNEL) return this.err(res, 404, 1003, 'tunnel not found');
      if (req.method === 'GET')
        return this.ok(res, {
          tunnel_id: FAKE_TUNNEL,
          version: this.tunnel.version,
          config: JSON.parse(JSON.stringify(this.tunnel.config)),
          source: this.tunnel.source,
        });
      if (req.method === 'PUT') {
        const b = await this.body(req);
        this.tunnel = {
          ...this.tunnel,
          config: b.config as TunnelConfig,
          version: this.tunnel.version + 1,
        };
        this.afterPut?.(this.tunnel.config);
        return this.ok(res, { tunnel_id: FAKE_TUNNEL, version: this.tunnel.version, config: b.config });
      }
    }
    return this.err(res, 404, 7000, 'No route for that URI');
  }
}
