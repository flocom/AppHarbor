import http from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adminSocketsFrom, CaddyAdminProxy } from '../../src/platform/deployer/caddy.js';
import { DockerClient } from '../../src/platform/deployer/docker-api.js';
import { GithubClient } from '../../src/platform/deployer/github.js';

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `127.0.0.1:${(s.address() as AddressInfo).port}`;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

describe('GithubClient.tarball', () => {
  it('never sends the token after a redirect, even to the same origin', async () => {
    const seen: { path: string; auth: string | undefined }[] = [];
    const addr = await serve((req, res) => {
      seen.push({ path: req.url ?? '', auth: req.headers.authorization });
      if (req.url?.includes('/tarball/')) {
        res.writeHead(302, { location: '/codeload/ticket' });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/x-gzip' });
      res.end('tgz');
    });
    const gh = new GithubClient(`http://${addr}/`);
    const stream = await gh.tarball('acme/shop', 'a'.repeat(40), 'ghp_secret', 1024);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('tgz');
    expect(seen).toEqual([
      { path: `/repos/acme/shop/tarball/${'a'.repeat(40)}`, auth: 'Bearer ghp_secret' },
      { path: '/codeload/ticket', auth: undefined },
    ]);
  });
});

describe('DockerClient.json', () => {
  it('returns null for a tolerated error status instead of the error body', async () => {
    const addr = await serve((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/version') return res.end(JSON.stringify({ ApiVersion: '1.47' }));
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'network appnet-x not found' }));
    });
    const c = new DockerClient(`tcp://${addr}`);
    await expect(c.json({ path: '/networks/appnet-x' }, [404])).resolves.toBeNull();
    await expect(c.json({ path: '/networks/appnet-x' })).rejects.toThrow(/404 network appnet-x not found/);
  });
});

describe('CaddyAdminProxy (several proxy instances)', () => {
  async function fakeCaddy(dir: string, name: string, status: number) {
    const loads: string[] = [];
    const path = join(dir, name);
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/load') loads.push(body);
        res.statusCode = req.url === '/load' ? status : 200;
        res.end(status === 200 ? '' : 'adapting config: bad');
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(path, r));
    return { path, loads };
  }

  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), 'caddy-'));
    const caddyfile = join(dir, 'Caddyfile');
    const appsFile = join(dir, 'apps.caddy');
    await writeFile(caddyfile, 'import apps.caddy\n');
    await writeFile(appsFile, 'old\n');
    return { dir, caddyfile, appsFile };
  }

  it('reloads every instance and skips one that is being replaced', async () => {
    const { dir, caddyfile, appsFile } = await setup();
    const a = await fakeCaddy(dir, 'proxy-1.sock', 200);
    const b = await fakeCaddy(dir, 'proxy-2.sock', 200);
    const missing = join(dir, 'proxy-3.sock');
    const p = new CaddyAdminProxy({ appsFile, caddyfile, adminSockets: [a.path, b.path, missing] });
    await p.apply('new\n');
    expect(await readFile(appsFile, 'utf8')).toBe('new\n');
    expect(a.loads).toEqual(['import apps.caddy\n']);
    expect(b.loads).toEqual(['import apps.caddy\n']);
    // Status: an unreachable instance is reported.
    await expect(p.ping()).rejects.toThrow(/proxy-3\.sock/);
  });

  it('restores the previous routes everywhere when one instance refuses the config', async () => {
    const { dir, caddyfile, appsFile } = await setup();
    const ok = await fakeCaddy(dir, 'proxy-1.sock', 200);
    const bad = await fakeCaddy(dir, 'proxy-2.sock', 400);
    const p = new CaddyAdminProxy({ appsFile, caddyfile, adminSockets: [ok.path, bad.path] });
    await expect(p.apply('new\n')).rejects.toThrow(/proxy-2\.sock: caddy refused/);
    expect(await readFile(appsFile, 'utf8')).toBe('old\n');
    // Loaded once with the new file, then again with the restored one.
    expect(ok.loads.length).toBe(2);
  });

  it('fails when no instance is reachable', async () => {
    const { dir, caddyfile, appsFile } = await setup();
    const p = new CaddyAdminProxy({ appsFile, caddyfile, adminSockets: [join(dir, 'none.sock')] });
    await expect(p.apply('new\n')).rejects.toThrow(/no proxy admin API reachable/);
    expect(await readFile(appsFile, 'utf8')).toBe('old\n');
  });

  it('parses the socket list', () => {
    expect(adminSocketsFrom(' /a.sock, /b.sock ,', '/x.sock')).toEqual(['/a.sock', '/b.sock']);
    expect(adminSocketsFrom(undefined, '/x.sock')).toEqual(['/x.sock']);
  });
});
