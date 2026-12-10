/**
 * docker-guard at the HTTP level: what reaches dockerd is not only the path and the query string.
 * Go's net/http (dockerd) also reads form fields from a POST body sent as
 * application/x-www-form-urlencoded or multipart/form-data, so `networkmode=host` or `remote=...`
 * in such a body reached the build endpoint unchecked (verified on dockerd 29: a build ran in the
 * host network namespace and read a service bound to the host's 127.0.0.1).
 */
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { logger } from '../../src/lib/logger.js';
import { createGuardServer, listenUnix } from '../../src/platform/guard/server.js';
import type { GuardLookup } from '../../src/platform/guard/policy.js';

const dir = mkdtempSync(join(tmpdir(), 'guard-'));
const upstreamSock = join(dir, 'docker.sock');
const guardSock = join(dir, 'guard.sock');
const forwarded: { method: string; url: string; contentType?: string }[] = [];

const upstream = http.createServer((req, res) => {
  forwarded.push({ method: req.method ?? '', url: req.url ?? '', contentType: req.headers['content-type'] });
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
});
const lookup: GuardLookup = {
  container: async (id) =>
    id === 'appharbor-app-shop-blue'
      ? { name: id, labels: { 'appharbor.app': 'shop', 'appharbor.color': 'blue' } }
      : null,
  image: async () => null,
  network: async () => null,
};
const guard = createGuardServer({
  upstreamSocket: upstreamSock,
  config: { appsCgroupParent: '', buildCgroupParent: '', networkPool: '10.213.0.0/16', maxMemoryMb: 4096 },
  log: logger,
  lookup,
});

function send(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = http.request({ socketPath: guardSock, method, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    r.on('error', reject);
    r.end(body);
  });
}

const labels = encodeURIComponent(JSON.stringify({ 'appharbor.app': 'shop' }));
const build = `/v1.47/build?t=appharbor-app/shop:abc&labels=${labels}&version=2&rm=1`;

beforeAll(async () => {
  await listenUnix(upstream, upstreamSock);
  await listenUnix(guard, guardSock);
});
afterAll(async () => {
  await new Promise((r) => guard.close(r));
  await new Promise((r) => upstream.close(r));
  rmSync(dir, { recursive: true, force: true });
});

describe('docker-guard HTTP front', () => {
  it('forwards the build the deployer sends (tar context)', async () => {
    forwarded.length = 0;
    expect(await send('POST', build, { 'Content-Type': 'application/x-tar' }, 'tar-bytes')).toBe(200);
    expect(forwarded).toHaveLength(1);
  });

  it.each([
    ['application/x-www-form-urlencoded', 'networkmode=host&remote=http://127.0.0.1:1/Dockerfile'],
    ['Application/X-WWW-Form-Urlencoded; charset=utf-8', 'networkmode=host'],
    [
      'multipart/form-data; boundary=x',
      '--x\r\nContent-Disposition: form-data; name="networkmode"\r\n\r\nhost\r\n--x--',
    ],
    ['text/plain', 'x'],
  ])('refuses a body sent as %s (form fields would bypass the query checks)', async (ct, body) => {
    forwarded.length = 0;
    expect(await send('POST', build, { 'Content-Type': ct }, body)).toBe(415);
    expect(forwarded).toHaveLength(0);
  });

  it('refuses form bodies on every endpoint, not only builds', async () => {
    forwarded.length = 0;
    const s = await send(
      'POST',
      '/v1.47/containers/appharbor-app-shop-blue/stop',
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      'signal=SIGKILL',
    );
    expect(s).toBe(415);
    expect(forwarded).toHaveLength(0);
  });

  it('refuses API versions older than 1.40 (legacy semantics such as a HostConfig on start)', async () => {
    forwarded.length = 0;
    expect(await send('POST', '/v1.23/containers/appharbor-app-shop-blue/start')).toBe(400);
    expect(await send('POST', '/v1.12/containers/appharbor-app-shop-blue/start')).toBe(400);
    expect(forwarded).toHaveLength(0);
    expect(await send('POST', '/v1.41/containers/appharbor-app-shop-blue/start')).toBe(200);
    expect(await send('GET', '/_ping')).toBe(200);
  });
});
