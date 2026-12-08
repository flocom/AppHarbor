/* global process, console, Buffer, URL */
// Fake GitHub API for the deployer E2E test (no dependencies; runs in a node container).
//
// API (as used by src/platform/deployer/github.ts), private-repo semantics: a request without
// the expected token gets 404, like GitHub does for private repositories.
//   GET /repos/:owner/:repo/commits/:branch   -> {sha, commit: {message}}   (ETag / 304 support)
//   GET /repos/:owner/:repo/tarball/:sha      -> 302 to a one-time "codeload" URL (gzip tar)
// Control (test driver only):
//   POST /_control/push  {repo, branch, message, files: {path: utf8}}  -> {sha}
//   POST /_control/fail  {status, count}   next `count` API calls answer `status`
//   GET  /_control/stats                  -> request counters (never the token)
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { gzipSync } from 'node:zlib';

const TOKEN = process.env.FAKE_GITHUB_TOKEN ?? '';
const PORT = Number(process.env.PORT ?? 8080);
if (!TOKEN) throw new Error('FAKE_GITHUB_TOKEN is required');

/** repo -> branch -> {sha, message} ; sha -> tar.gz */
const heads = new Map();
const tarballs = new Map();
const codeload = new Map(); // one-time ticket -> sha
const stats = { api: 0, unauthorized: 0, tarballs: 0, notModified: 0, tokenOnCodeload: 0 };
let failNext = { status: 0, count: 0 };

function tarHeader(name, size, mode = 0o644, type = '0') {
  const h = Buffer.alloc(512, 0);
  const put = (s, off, len) => h.write(s, off, len, 'utf8');
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
  put('        ', 148, 8);
  put(type, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

function makeTarball(prefix, files) {
  const parts = [tarHeader(`${prefix}/`, 0, 0o755, '5')];
  for (const [p, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    parts.push(tarHeader(`${prefix}/${p}`, data.length));
    parts.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const send = (res, code, body, headers = {}) => {
  res.writeHead(code, { 'content-type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const p = url.pathname;
    try {
      if (p.startsWith('/_control/')) {
        if (req.method === 'GET' && p === '/_control/stats') return send(res, 200, stats);
        const body = JSON.parse((await readBody(req)) || '{}');
        if (p === '/_control/push') {
          const sha = createHash('sha1').update(randomBytes(16)).digest('hex');
          const [owner, repo] = String(body.repo).split('/');
          tarballs.set(sha, makeTarball(`${owner}-${repo}-${sha.slice(0, 7)}`, body.files ?? {}));
          if (!heads.has(body.repo)) heads.set(body.repo, new Map());
          heads
            .get(body.repo)
            .set(body.branch ?? 'main', { sha, message: body.message ?? `commit ${sha.slice(0, 7)}` });
          return send(res, 200, { sha });
        }
        if (p === '/_control/fail') {
          failNext = { status: Number(body.status), count: Number(body.count ?? 1) };
          return send(res, 200, { ok: true });
        }
        return send(res, 404, { message: 'Not Found' });
      }

      if (p.startsWith('/codeload/')) {
        const ticket = p.split('/')[2] ?? '';
        const sha = codeload.get(ticket);
        codeload.delete(ticket);
        if (req.headers.authorization) stats.tokenOnCodeload++;
        const tgz = sha && tarballs.get(sha);
        if (!tgz) return send(res, 404, { message: 'Not Found' });
        stats.tarballs++;
        res.writeHead(200, { 'content-type': 'application/x-gzip', 'content-length': tgz.length });
        return res.end(tgz);
      }

      stats.api++;
      if (failNext.count > 0) {
        failNext.count--;
        return send(
          res,
          failNext.status,
          { message: 'injected failure' },
          {
            'x-ratelimit-remaining': failNext.status === 403 ? '0' : '4999',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60),
          },
        );
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        stats.unauthorized++;
        return send(res, 404, { message: 'Not Found' });
      }
      const rl = {
        'x-ratelimit-remaining': '4999',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
      };
      let m = /^\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)$/.exec(p);
      if (m && req.method === 'GET') {
        const head = heads.get(m[1])?.get(decodeURIComponent(m[2]));
        if (!head) return send(res, 404, { message: 'Not Found' }, rl);
        const etag = `"${head.sha}"`;
        if (req.headers['if-none-match'] === etag) {
          stats.notModified++;
          res.writeHead(304, { etag, ...rl });
          return res.end();
        }
        return send(res, 200, { sha: head.sha, commit: { message: head.message } }, { etag, ...rl });
      }
      m = /^\/repos\/([^/]+\/[^/]+)\/tarball\/([0-9a-f]{40})$/.exec(p);
      if (m && req.method === 'GET') {
        if (!tarballs.has(m[2])) return send(res, 404, { message: 'Not Found' }, rl);
        const ticket = randomBytes(12).toString('hex');
        codeload.set(ticket, m[2]);
        res.writeHead(302, { location: `/codeload/${ticket}`, ...rl });
        return res.end();
      }
      return send(res, 404, { message: 'Not Found' }, rl);
    } catch (e) {
      return send(res, 500, { message: String(e) });
    }
  })
  .listen(PORT, '0.0.0.0', () => console.log(`fake github on ${PORT}`));
