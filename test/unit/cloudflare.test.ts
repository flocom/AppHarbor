import { describe, expect, it } from 'vitest';
import {
  appComment,
  checkAppDomain,
  CloudflareApi,
  CloudflareError,
  hostMatches,
  managedZone,
  ownerAppId,
  parseTunnelToken,
  planIngressAdd,
  planIngressRemove,
  recordOwnership,
  sanitizeCloudflareText,
  TUNNEL_SERVICE,
  type TunnelConfig,
} from '../../src/platform/shared/cloudflare.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TUNNEL = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
const APP = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';

const tok = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');

describe('parseTunnelToken', () => {
  it('extracts the account and tunnel ids and drops the secret', () => {
    const ref = parseTunnelToken(tok({ a: ACCOUNT, t: TUNNEL, s: 'c2VjcmV0LXNlY3JldC1zZWNyZXQ=' }));
    expect(ref).toEqual({ accountId: ACCOUNT, tunnelId: TUNNEL });
    expect(JSON.stringify(ref)).not.toContain('c2VjcmV0');
  });

  it('accepts upper case ids and normalises them', () => {
    expect(parseTunnelToken(tok({ a: ACCOUNT.toUpperCase(), t: TUNNEL.toUpperCase(), s: 'x' }))).toEqual({
      accountId: ACCOUNT,
      tunnelId: TUNNEL,
    });
  });

  it.each([
    ['not base64 json', 'this-is-not-a-tunnel-token-at-all'],
    ['missing tunnel', tok({ a: ACCOUNT, s: 'secret-secret' })],
    ['bad account', tok({ a: 'zz', t: TUNNEL, s: 'secret-secret' })],
    ['bad tunnel id', tok({ a: ACCOUNT, t: '../../x', s: 'secret-secret' })],
    ['array', tok([ACCOUNT, TUNNEL])],
  ])('rejects %s without echoing the token', (_n, t) => {
    let msg = '';
    try {
      parseTunnelToken(t);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/not a valid tunnel token/);
    expect(msg).not.toContain(t);
  });
});

describe('record ownership', () => {
  it('recognises our comment and the app id it names', () => {
    expect(appComment(APP)).toBe(`appharbor:app:${APP}`);
    expect(ownerAppId(appComment(APP))).toBe(APP);
    expect(recordOwnership({ comment: appComment(APP) }, APP)).toBe('this_app');
    expect(recordOwnership({ comment: appComment(OTHER) }, APP)).toBe('other_app');
  });

  it.each([
    null,
    undefined,
    '',
    'managed by hand',
    'appharbor:app:',
    'appharbor:app:not-a-uuid',
    `x appharbor:app:${APP}`,
  ])('treats %j as foreign', (comment) => {
    expect(recordOwnership({ comment }, APP)).toBe('foreign');
  });
});

describe('domains', () => {
  const zones = [
    { zone_id: 'a'.repeat(32), zone_name: 'example.com' },
    { zone_id: 'b'.repeat(32), zone_name: 'shop.example.org' },
  ];

  it('allows PLATFORM_BASE_DOMAIN and enabled zone apexes', () => {
    expect(checkAppDomain('example.com', 'apps.other.net', zones)).toEqual({ ok: true, zone: zones[0] });
    expect(checkAppDomain('apps.other.net', 'apps.other.net', zones)).toEqual({ ok: true, zone: null });
    expect(checkAppDomain('Shop.Example.org.', undefined, zones)).toEqual({ ok: true, zone: zones[1] });
  });

  it('refuses a domain below a zone apex and an unknown domain with clear errors', () => {
    const deep = checkAppDomain('apps.example.com', 'base.net', zones);
    expect(deep).toMatchObject({ ok: false, error: 'domain_too_deep' });
    expect(checkAppDomain('evil.test', 'base.net', zones)).toMatchObject({
      ok: false,
      error: 'domain_not_enabled',
    });
  });

  it('manages only first-level names of an enabled zone', () => {
    expect(managedZone('shop1.example.com', zones)).toEqual({ zone: zones[0] });
    expect(managedZone('a.apps.example.com', zones).zone).toBeNull();
    expect(managedZone('example.com', zones).zone).toBeNull();
    expect(managedZone('x.unrelated.net', zones).zone).toBeNull();
    // longest suffix wins
    expect(managedZone('a.shop.example.org', zones)).toEqual({ zone: zones[1] });
  });
});

describe('hostMatches (cloudflared semantics)', () => {
  it.each([
    ['*.example.com', 'a.example.com', true],
    ['*.example.com', 'a.b.example.com', true],
    ['*.example.com', 'example.com', false],
    ['a.example.com', 'A.example.com', true],
    ['a.example.com', 'b.example.com', false],
    [undefined, 'anything.test', true],
  ])('%s vs %s', (p, h, want) => {
    expect(hostMatches(p, h)).toBe(want);
  });
});

describe('planIngressAdd', () => {
  const base = (): TunnelConfig => ({
    originRequest: { connectTimeout: 10, noTLSVerify: false },
    'warp-routing': { enabled: false },
    ingress: [
      { hostname: 'hub.example.com', service: 'http://proxy:8080', originRequest: { httpHostHeader: 'hub' } },
      { hostname: 'ssh.example.com', service: 'ssh://host:22' },
      { service: 'http_status:404' },
    ],
  });

  it('inserts the rule before the catch-all and preserves everything else exactly', () => {
    const cfg = base();
    const before = JSON.parse(JSON.stringify(cfg));
    const plan = planIngressAdd(cfg, 'shop.example.com', TUNNEL_SERVICE);
    expect(plan.action).toBe('add');
    if (plan.action !== 'add') return;
    const ing = plan.config.ingress!;
    expect(ing).toHaveLength(4);
    expect(ing[2]).toEqual({ hostname: 'shop.example.com', service: TUNNEL_SERVICE });
    expect(ing[3]).toEqual({ service: 'http_status:404' });
    expect(ing[0]).toBe(cfg.ingress![0]);
    expect(ing[1]).toBe(cfg.ingress![1]);
    expect(plan.config.originRequest).toBe(cfg.originRequest);
    expect(plan.config['warp-routing']).toBe(cfg['warp-routing']);
    expect(cfg).toEqual(before); // input not mutated
  });

  it('is idempotent: applying twice adds the rule once', () => {
    const p1 = planIngressAdd(base(), 'shop.example.com', TUNNEL_SERVICE);
    if (p1.action !== 'add') throw new Error('expected add');
    expect(planIngressAdd(p1.config, 'shop.example.com', TUNNEL_SERVICE)).toEqual({ action: 'covered' });
  });

  it('treats a matching wildcard to the proxy as covering the host', () => {
    const cfg: TunnelConfig = {
      ingress: [{ hostname: '*.example.com', service: 'http://proxy:8080/' }, { service: 'http_status:404' }],
    };
    expect(planIngressAdd(cfg, 'shop.example.com', TUNNEL_SERVICE)).toEqual({ action: 'covered' });
  });

  it('inserts before a wildcard that routes elsewhere', () => {
    const cfg: TunnelConfig = {
      ingress: [{ hostname: '*.example.com', service: 'http://other:80' }, { service: 'http_status:404' }],
    };
    const plan = planIngressAdd(cfg, 'shop.example.com', TUNNEL_SERVICE);
    expect(plan.action).toBe('add');
    if (plan.action === 'add')
      expect(plan.config.ingress!.map((r) => r.hostname ?? '*')).toEqual([
        'shop.example.com',
        '*.example.com',
        '*',
      ]);
  });

  it('keeps path rules of a wildcard ahead of the new rule', () => {
    const cfg: TunnelConfig = {
      ingress: [
        { hostname: '*.example.com', path: '^/api', service: 'http://api:80' },
        { service: 'http_status:404' },
      ],
    };
    const plan = planIngressAdd(cfg, 'shop.example.com', TUNNEL_SERVICE);
    if (plan.action !== 'add') throw new Error('expected add');
    expect(plan.config.ingress![0]).toBe(cfg.ingress![0]);
    expect(plan.config.ingress![1]).toEqual({ hostname: 'shop.example.com', service: TUNNEL_SERVICE });
  });

  it('reports a conflict when the exact host is routed elsewhere or by path', () => {
    expect(
      planIngressAdd(
        {
          ingress: [{ hostname: 'shop.example.com', service: 'http://x:1' }, { service: 'http_status:404' }],
        },
        'shop.example.com',
        TUNNEL_SERVICE,
      ).action,
    ).toBe('conflict');
    expect(
      planIngressAdd(
        {
          ingress: [
            { hostname: 'shop.example.com', path: '/a', service: TUNNEL_SERVICE },
            { service: 'http_status:404' },
          ],
        },
        'shop.example.com',
        TUNNEL_SERVICE,
      ).action,
    ).toBe('conflict');
  });

  it('refuses a configuration without a trailing catch-all or without ingress', () => {
    expect(() =>
      planIngressAdd(
        { ingress: [{ hostname: 'a.example.com', service: 'x' }] },
        'b.example.com',
        TUNNEL_SERVICE,
      ),
    ).toThrow(/catch-all/);
    expect(() => planIngressAdd({}, 'b.example.com', TUNNEL_SERVICE)).toThrow(/no ingress/);
  });
});

describe('planIngressRemove', () => {
  it('removes only the exact rule the platform adds', () => {
    const cfg: TunnelConfig = {
      ingress: [
        { hostname: 'keep.example.com', service: TUNNEL_SERVICE, originRequest: { x: 1 } },
        { hostname: 'shop.example.com', service: TUNNEL_SERVICE },
        { service: 'http_status:404' },
      ],
    };
    const plan = planIngressRemove(cfg, 'shop.example.com', TUNNEL_SERVICE);
    expect(plan.action).toBe('remove');
    if (plan.action === 'remove') {
      expect(plan.config.ingress).toHaveLength(2);
      expect(plan.config.ingress![0]).toBe(cfg.ingress![0]);
    }
    expect(planIngressRemove(cfg, 'keep.example.com', TUNNEL_SERVICE)).toEqual({ action: 'none' });
    expect(planIngressRemove(cfg, 'gone.example.com', TUNNEL_SERVICE)).toEqual({ action: 'none' });
  });
});

describe('sanitizeCloudflareText', () => {
  it('flattens, caps and strips credential-looking strings', () => {
    const s = sanitizeCloudflareText(`line1\nline2 Bearer abc.def ${'x'.repeat(50)} ${'y'.repeat(400)}`, 120);
    expect(s).not.toMatch(/\n/);
    expect(s).not.toContain('abc.def');
    expect(s).not.toContain('x'.repeat(50));
    expect(s.length).toBeLessThanOrEqual(120);
  });
});

describe('CloudflareApi', () => {
  const TOKEN = 'cf-test-token-value-1234567890';
  const ok = (result: unknown, info?: unknown) =>
    new Response(JSON.stringify({ success: true, errors: [], result, result_info: info }), { status: 200 });

  it('honours Retry-After on 429 then succeeds, with a bounded number of attempts', async () => {
    const waits: number[] = [];
    let n = 0;
    const api = new CloudflareApi(
      async () => {
        n++;
        return n === 1
          ? new Response('{}', { status: 429, headers: { 'retry-after': '2' } })
          : ok({ status: 'active', id: 'x' });
      },
      'https://cf.test/client/v4',
      { sleep: async (ms) => void waits.push(ms) },
    );
    expect((await api.verifyToken(TOKEN)).status).toBe('active');
    expect(waits).toEqual([2000]);
    expect(n).toBe(2);
  });

  it('gives up with rate_limited when Retry-After is too long, and stops after maxAttempts', async () => {
    let n = 0;
    const api = new CloudflareApi(
      async () => {
        n++;
        return new Response('{}', { status: 429, headers: { 'retry-after': '3600' } });
      },
      'https://cf.test/client/v4',
      { sleep: async () => undefined },
    );
    await expect(api.verifyToken(TOKEN)).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(n).toBe(1);

    let m = 0;
    const api2 = new CloudflareApi(
      async () => {
        m++;
        return new Response('{"success":false}', { status: 502 });
      },
      'https://cf.test/client/v4',
      { sleep: async () => undefined, maxAttempts: 3 },
    );
    await expect(api2.listZones(TOKEN)).rejects.toBeInstanceOf(CloudflareError);
    expect(m).toBe(3);
  });

  it('never puts the token in an error message and sends it only as a bearer header', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const api = new CloudflareApi(async (url, init) => {
      seen.push({ url: String(url), init: init! });
      return new Response(
        JSON.stringify({ success: false, errors: [{ code: 9109, message: `bad ${TOKEN}` }] }),
        {
          status: 403,
        },
      );
    }, 'https://cf.test/client/v4');
    const err = await api.listZones(TOKEN).catch((e: unknown) => e as CloudflareError);
    expect(err).toBeInstanceOf(CloudflareError);
    expect((err as CloudflareError).kind).toBe('unauthorized');
    expect((err as Error).message).not.toContain(TOKEN);
    expect(seen[0]!.url).not.toContain(TOKEN);
    expect(seen[0]!.init.redirect).toBe('error');
    expect(seen[0]!.init.signal).toBeDefined();
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('refuses ids that are not Cloudflare ids before any request', async () => {
    let called = false;
    const api = new CloudflareApi(async () => {
      called = true;
      return ok([]);
    }, 'https://cf.test/client/v4');
    await expect(api.deleteDnsRecord(TOKEN, '../../zones', 'a'.repeat(32))).rejects.toBeInstanceOf(
      CloudflareError,
    );
    await expect(api.getTunnelConfig(TOKEN, { accountId: ACCOUNT, tunnelId: '../x' })).rejects.toBeInstanceOf(
      CloudflareError,
    );
    expect(called).toBe(false);
  });

  it('paginates zone listings', async () => {
    const api = new CloudflareApi(async (url) => {
      const page = Number(new URL(String(url)).searchParams.get('page'));
      return ok(
        [
          {
            id: String(page).repeat(32).slice(0, 32).replace(/\d/g, 'a'),
            name: `z${page}.test`,
            status: 'active',
          },
        ],
        {
          total_pages: 2,
        },
      );
    }, 'https://cf.test/client/v4');
    expect((await api.listZones(TOKEN)).map((z) => z.name)).toEqual(['z1.test', 'z2.test']);
  });
});

describe('probeRoute', () => {
  const res = (status: number, body: string) => new Response(body, { status });
  it('is true only for the exact probe answer', async () => {
    const { probeRoute } = await import('../../src/platform/deployer/dns.js');
    const urls: string[] = [];
    const f = (answer: Response) =>
      (async (u: string | URL | Request) => {
        urls.push(String(u));
        return answer;
      }) as typeof fetch;
    expect(await probeRoute('shop.example.com', f(res(200, 'appharbor-route-ok')))).toBe(true);
    expect(urls[0]).toBe('https://shop.example.com/.well-known/appharbor-route-probe');
    expect(await probeRoute('shop.example.com', f(res(200, '<html>an app</html>')))).toBe(false);
    expect(await probeRoute('shop.example.com', f(res(404, 'appharbor-route-ok')))).toBe(false);
    expect(await probeRoute('shop.example.com/x?', f(res(200, 'appharbor-route-ok')))).toBe(false);
    expect(await probeRoute('localhost', f(res(200, 'appharbor-route-ok')))).toBe(false);
  });
});
