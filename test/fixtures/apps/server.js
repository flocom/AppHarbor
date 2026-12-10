/* global process, console, Buffer, URL, setTimeout, require, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS on purpose: the fixture repos have no "type": "module" */
// E2E fixture app (no dependencies). Shared by the "shopify-template" (own Dockerfile) and
// "node-app" (platform Dockerfile) fixtures; test/e2e copies it into each fake repository.
//
//   GET /            -> {app, version, colour hint}   (version from ./version.txt)
//   GET /healthz     -> 200
//   GET /env         -> which platform variables are present (never their values)
//   GET /probe?target=host:port        -> can this container open a TCP connection there?
//   GET /probe-http?url=http://...     -> HTTP status seen from inside the container
//   GET /redis?key=k                   -> SET k through REDIS_URL (ACL confinement check)
'use strict';
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => {
  try {
    return fs.readFileSync(path.join(__dirname, f), 'utf8').trim();
  } catch {
    return '';
  }
};
const version = read('version.txt') || 'none';
const built = read('build/built.txt');
const behaviour = read('BEHAVIOUR');
if (behaviour === 'crash') {
  console.error('fixture: crashing on purpose');
  process.exit(1);
}

function probeTcp(target, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const [host, port] = target.split(':');
    const s = net.connect({ host, port: Number(port) });
    const done = (r) => {
      s.destroy();
      resolve(r);
    };
    s.setTimeout(timeoutMs, () => done('timeout'));
    s.on('connect', () => done('open'));
    s.on('error', (e) => done(e.code || 'error'));
  });
}

function probeHttp(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(String(res.statusCode));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve(e.code || e.message));
  });
}

// Minimal RESP client: AUTH user pass, SET key value -> reply line.
function redisSet(key) {
  return new Promise((resolve) => {
    const u = new URL(process.env.REDIS_URL || 'redis://none:6379');
    const s = net.connect({ host: u.hostname, port: Number(u.port || 6379) });
    const cmd = (...a) => `*${a.length}\r\n${a.map((x) => `$${Buffer.byteLength(x)}\r\n${x}\r\n`).join('')}`;
    let buf = '';
    s.setTimeout(3000, () => {
      s.destroy();
      resolve('timeout');
    });
    s.on('error', (e) => resolve(e.code || 'error'));
    // Closed by the server before the reply (HAProxy shuts the sessions of a node it marks down):
    // answer at once instead of hanging the HTTP request (the idle timeout ends with the socket).
    s.on('close', () => resolve('closed'));
    s.on('connect', () =>
      s.write(
        cmd('AUTH', decodeURIComponent(u.username), decodeURIComponent(u.password)) + cmd('SET', key, 'v'),
      ),
    );
    s.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\r\n').filter(Boolean);
      if (lines.length >= 2) {
        s.destroy();
        resolve(lines[1]);
      }
    });
  });
}

const port = Number(process.env.PORT || 3000);
http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === '/healthz') return json(200, { ok: true });
    if (u.pathname === '/env')
      return json(200, {
        keys: [
          'PORT',
          'HOST',
          'NODE_ENV',
          'SHOPIFY_APP_URL',
          'DATABASE_URL',
          'REDIS_URL',
          'APP_SECRET',
        ].filter((k) => !!process.env[k]),
        shopifyAppUrl: process.env.SHOPIFY_APP_URL,
        uid: process.getuid(),
      });
    if (u.pathname === '/probe')
      return json(200, { result: await probeTcp(u.searchParams.get('target') || '') });
    if (u.pathname === '/probe-http')
      return json(200, { result: await probeHttp(u.searchParams.get('url') || '') });
    if (u.pathname === '/redis')
      return json(200, { result: await redisSet(u.searchParams.get('key') || 'k') });
    if (u.pathname === '/slow') {
      await new Promise((r) => setTimeout(r, Number(u.searchParams.get('ms') || 500)));
      return json(200, { version });
    }
    if (process.env.APP_SECRET) console.log(`request ${u.pathname} secret=${process.env.APP_SECRET}`);
    return json(200, { app: process.env.APP_NAME || 'fixture', version, built });
  })
  .listen(port, '0.0.0.0', () => console.log(`fixture listening on ${port} (version ${version})`));

process.on('SIGTERM', () => {
  console.log('fixture: SIGTERM, exiting');
  process.exit(0);
});
