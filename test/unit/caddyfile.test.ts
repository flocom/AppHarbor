// Regression tests for docker/caddy/Caddyfile: the MCP server is served on the console's host
// (CONSOLE_HOSTNAME) under a fixed list of exact paths (the only ones a Cloudflare Access Bypass
// application covers), and has no hostname of its own. The PUBLIC_URL host gets no MCP route.
//
// The static checks always run. When a Docker daemon and the pinned Caddy image are available
// locally (never pulled here), the file is also validated by the real Caddy and a small routing
// check runs: Caddy + stub upstreams (`mcp`, `console`, `app-host-blue/green`) on a private
// network. Every Docker object is named mcppath-* and removed afterwards.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CADDY_DIR = resolve(__dirname, '../../docker/caddy');
const CADDYFILE = readFileSync(join(CADDY_DIR, 'Caddyfile'), 'utf8');
const COMPOSE = readFileSync(resolve(__dirname, '../../docker-compose.yml'), 'utf8');
const IMAGE = process.env.CADDY_IMAGE ?? /\$\{CADDY_IMAGE:-([^}]+)\}/.exec(COMPOSE)?.[1] ?? 'caddy:2-alpine';

const MCP_PATHS = [
  '/mcp',
  '/mcp/*',
  '/.well-known/oauth-authorization-server/mcp',
  '/.well-known/oauth-protected-resource/mcp',
];

/** Caddyfile lines without comments. */
const code = CADDYFILE.split('\n')
  .map((l) => l.replace(/^\s*#.*$/, ''))
  .join('\n');

/** Body of the console's site block. */
function consoleSite(): string {
  const start = code.indexOf('http://{$CONSOLE_HOSTNAME:console.invalid}:8080 {');
  expect(start).toBeGreaterThan(0);
  const end = code.indexOf('\n}\n', start);
  return code.slice(start, end);
}

describe('Caddyfile (static)', () => {
  it('has no dedicated MCP hostname any more', () => {
    expect(CADDYFILE).not.toMatch(/MCP_HOSTNAME/);
    expect(code).not.toMatch(/mcp\.invalid/);
  });

  it('routes exactly the MCP paths to mcp:3200, nothing broader', () => {
    const matchers = [...code.matchAll(/^\s*@(\w+) (?:not )?path (.+)$/gm)]
      .filter((m) => m[1] !== 'appharbor_route_probe')
      .map((m) => m[2]!.trim().split(/\s+/));
    expect(matchers.length).toBeGreaterThanOrEqual(1);
    for (const m of matchers) expect(m).toEqual(MCP_PATHS);
    // A single upstream block for the MCP service, inside the console's site.
    expect(code.match(/reverse_proxy mcp:3200/g)).toHaveLength(1);
    expect(consoleSite()).toContain('reverse_proxy mcp:3200');
    expect(code).not.toMatch(/openid-configuration/);
    expect(code).not.toMatch(/\/oauth\/\*/);
  });

  it('puts the MCP route before the console upstream, and nothing MCP on the app-host site', () => {
    const site = consoleSite();
    const mcp = site.indexOf('handle @mcp {');
    const upstream = site.indexOf('reverse_proxy console:3100');
    expect(mcp).toBeGreaterThan(0);
    expect(upstream).toBeGreaterThan(mcp);
    // The app-network guard still runs first in the site.
    expect(site.indexOf('import appharbor_no_apps')).toBeLessThan(mcp);
    expect(CADDYFILE).toMatch(/order abort first/);
    const apphost = code.slice(code.indexOf('\n:8080 {'));
    expect(apphost).not.toMatch(/mcp/);
  });
});

function dockerOk(): boolean {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 10_000 });
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
const quiet = (...args: string[]) => {
  try {
    docker(...args);
  } catch {
    /* already gone */
  }
};

const PREFIX = 'mcppath';
const NET = `${PREFIX}-net`;
const NAMES = [`${PREFIX}-proxy`, `${PREFIX}-mcp`, `${PREFIX}-apphost`, `${PREFIX}-console`];

interface Res {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}
function raw(port: number, host: string, path: string, extra: Record<string, string> = {}): Promise<Res> {
  // http.request (not fetch): fetch ignores a Host header.
  return new Promise((ok, ko) => {
    const headers = { host, ...extra };
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => ok({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', ko);
    req.setTimeout(15_000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}
const get = async (port: number, host: string, path: string) => {
  const r = await raw(port, host, path);
  return { status: r.status, body: r.body };
};

describe('Caddyfile route probe', () => {
  it('answers the route probe in the snippet every app site imports, before the app upstream', () => {
    const start = code.indexOf('(appharbor_no_apps) {');
    const snippet = code.slice(start, code.indexOf('\n}\n', start));
    expect(snippet).toContain('@appharbor_route_probe path /.well-known/appharbor-route-probe');
    expect(snippet).toContain('respond @appharbor_route_probe "appharbor-route-ok" 200');
    const app = code.slice(code.indexOf('(appharbor_app) {'));
    expect(app.indexOf('import appharbor_no_apps')).toBeLessThan(app.indexOf('reverse_proxy'));
  });
});

describe.skipIf(!dockerOk())('Caddyfile (real Caddy)', () => {
  let dir = '';
  let port = 0;

  const cleanup = () => {
    quiet('rm', '-f', ...NAMES);
    quiet('network', 'rm', NET);
  };

  beforeAll(async () => {
    cleanup();
    dir = mkdtempSync(join(tmpdir(), `${PREFIX}-`));
    // Stub upstreams: answer "<who> <host> <uri>" for every request (incl. the health probe).
    // It echoes the Cookie it received and tries to set one.
    const stub = (who: string, port: number) =>
      `{\n\tadmin off\n}\n:${port} {\n\theader X-Seen-Cookie "{http.request.header.Cookie}"\n\theader X-Seen-Jwt "{http.request.header.Cf-Access-Jwt-Assertion}"\n\theader Set-Cookie "planted=1; Path=/"\n\trespond "${who} {http.request.host} {http.request.uri}" 200\n}\n`;
    writeFileSync(join(dir, 'mcp.caddy'), stub('mcp', 3200));
    writeFileSync(join(dir, 'apphost.caddy'), stub('apphost', 3000));
    writeFileSync(join(dir, 'console.caddy'), stub('console', 3100));
    docker('network', 'create', '--label', `${PREFIX}=1`, NET);
    const upstream = (name: string, file: string, ...aliases: string[]) =>
      docker(
        'run',
        '-d',
        '--name',
        name,
        '--label',
        `${PREFIX}=1`,
        '--network',
        NET,
        ...aliases.flatMap((a) => ['--network-alias', a]),
        '-v',
        `${dir}:/stub:ro`,
        IMAGE,
        'caddy',
        'run',
        '--adapter',
        'caddyfile',
        '--config',
        `/stub/${file}`,
      );
    upstream(`${PREFIX}-mcp`, 'mcp.caddy', 'mcp');
    upstream(`${PREFIX}-apphost`, 'apphost.caddy', 'app-host-blue', 'app-host-green');
    upstream(`${PREFIX}-console`, 'console.caddy', 'console');
    docker(
      'run',
      '-d',
      '--name',
      `${PREFIX}-proxy`,
      '--label',
      `${PREFIX}=1`,
      '--network',
      NET,
      '-p',
      '127.0.0.1::8080',
      '-e',
      'PUBLIC_URL=https://hub.example.com',
      '-e',
      'CONSOLE_HOSTNAME=console.example.com',
      '-e',
      'CADDY_ADMIN_SOCKET=/tmp/admin.sock',
      '-v',
      `${CADDY_DIR}:/etc/caddy:ro`,
      IMAGE,
      'caddy',
      'run',
      '--adapter',
      'caddyfile',
      '--config',
      '/etc/caddy/Caddyfile',
    );
    port = Number(/:(\d+)\s*$/.exec(docker('port', `${PREFIX}-proxy`, '8080/tcp').split('\n')[0]!)?.[1]);
    // Wait until the proxy answers and an app-host backend is healthy.
    for (let i = 0; i < 60; i++) {
      try {
        const r = await get(port, 'hub.example.com', '/healthz');
        if (r.body.startsWith('apphost')) return;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`proxy not ready: ${docker('logs', `${PREFIX}-proxy`)}`);
  }, 120_000);

  afterAll(() => {
    cleanup();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('caddy validate accepts the file', () => {
    const out = docker(
      'run',
      '--rm',
      '--label',
      `${PREFIX}=1`,
      '-e',
      'PUBLIC_URL=https://hub.example.com',
      '-e',
      'CONSOLE_HOSTNAME=console.example.com',
      '-v',
      `${CADDY_DIR}:/etc/caddy:ro`,
      IMAGE,
      'caddy',
      'validate',
      '--adapter',
      'caddyfile',
      '--config',
      '/etc/caddy/Caddyfile',
    );
    expect(out).toContain('Valid configuration');
  });

  it('sends the MCP paths of the console host to mcp:3200, with the original Host', async () => {
    for (const path of [
      '/mcp',
      '/mcp/',
      '/mcp/oauth/authorize?client_id=x',
      '/mcp/oauth/token',
      '/mcp/oauth/register',
      '/mcp/oauth/revoke',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server/mcp',
    ]) {
      const r = await get(port, 'console.example.com', path);
      expect({ path, status: r.status, body: r.body }).toEqual({
        path,
        status: 200,
        body: `mcp console.example.com ${path}`,
      });
    }
  });

  it('keeps every other path of the console host on the console (behind Access)', async () => {
    for (const path of [
      '/',
      '/healthz',
      '/oauth/authorize?request=x',
      '/oauth/token',
      '/api/apps',
      '/api/mcp/grants',
      '/api/oauth/requests/x',
      '/connectors',
      '/mcpx',
      '/mcp-tools/x',
      '/x/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-authorization-server/mcp/x',
      '/.well-known/oauth-protected-resource/mcpx',
      '/.well-known/openid-configuration',
      '/.well-known/openid-configuration/mcp',
    ]) {
      const r = await get(port, 'console.example.com', path);
      expect({ path, status: r.status, body: r.body }).toEqual({
        path,
        status: 200,
        body: `console console.example.com ${path}`,
      });
    }
  });

  it('strips cookies and the Access JWT on the MCP paths only', async () => {
    const extra = { cookie: '__Host-session=abc; CF_Authorization=jwt', 'cf-access-jwt-assertion': 'jwt' };
    for (const path of ['/mcp', '/mcp/oauth/token']) {
      const r = await raw(port, 'console.example.com', path, extra);
      expect(r.body).toBe(`mcp console.example.com ${path}`);
      expect(r.headers['x-seen-cookie'] ?? '').toBe('');
      expect(r.headers['x-seen-jwt'] ?? '').toBe('');
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    // The console is unchanged.
    const con = await raw(port, 'console.example.com', '/api/apps', extra);
    expect(con.headers['x-seen-cookie']).toBe('__Host-session=abc; CF_Authorization=jwt');
    expect(con.headers['x-seen-jwt']).toBe('jwt');
    expect(con.headers['set-cookie']).toEqual(['planted=1; Path=/']);
  });

  it('gives the PUBLIC_URL host and unknown hosts no MCP route', async () => {
    for (const path of [
      '/mcp',
      '/mcp/oauth/token',
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const hub = await get(port, 'hub.example.com', path);
      expect(hub).toEqual({ status: 200, body: `apphost hub.example.com ${path}` });
      expect(await get(port, 'evil.example.com', path)).toEqual({ status: 404, body: 'Not found' });
      expect(await get(port, 'mcp.example.com', path)).toEqual({ status: 404, body: 'Not found' });
    }
  });

  it('answers a plain 502 on the MCP paths when the MCP server is down; the console is unaffected', async () => {
    docker('stop', '-t', '1', `${PREFIX}-mcp`);
    const down = await get(port, 'console.example.com', '/mcp');
    expect(down).toEqual({ status: 502, body: 'The MCP server is not available right now.' });
    const con = await get(port, 'console.example.com', '/api/apps');
    expect(con.body).toBe('console console.example.com /api/apps');
    docker('stop', '-t', '1', `${PREFIX}-console`);
    const conDown = await get(port, 'console.example.com', '/api/apps');
    expect(conDown).toEqual({ status: 502, body: 'The console is not available right now.' });
  }, 30_000);
});
