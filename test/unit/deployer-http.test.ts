import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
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
