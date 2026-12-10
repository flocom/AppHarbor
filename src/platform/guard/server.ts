/**
 * docker-guard: a filtering reverse proxy in front of the Docker daemon socket.
 * Listens on a UNIX socket shared with the deployer only; forwards an allowed request verbatim
 * (the exact bytes that were validated) and answers 403 to everything else.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import type { Logger } from '../../lib/logger.js';
import { decide, needsBody, type GuardConfig, type GuardLookup } from './policy.js';

const MAX_JSON_BODY = 1024 * 1024;
const VERSION_PREFIX_RE = /^\/v1\.(\d{1,3})(?=\/)/;
/** Oldest API version forwarded: older ones keep legacy semantics (e.g. a HostConfig on start). */
const MIN_API_MINOR = 40;
/**
 * Body media types forwarded. dockerd (Go net/http) also reads form FIELDS from a body sent as
 * application/x-www-form-urlencoded or multipart/form-data, so a form body would carry
 * parameters the query checks never saw (POST /build with networkmode=host, remote=...).
 */
const BODY_MEDIA_TYPES = new Set(['application/json', 'application/x-tar', 'application/tar']);
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'host',
  'content-length',
]);

function upstreamJson<T>(socketPath: string, path: string): Promise<{ status: number; body: T | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path, method: 'GET', headers: { Host: 'docker' }, timeout: 10_000 },
      (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on('data', (c: Buffer) => {
          n += c.length;
          if (n <= 8 * 1024 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          try {
            resolve({
              status: res.statusCode ?? 0,
              body: res.statusCode === 200 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as T) : null,
            });
          } catch (e) {
            reject(e as Error);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    req.end();
  });
}

export function upstreamLookup(socketPath: string): GuardLookup {
  return {
    async container(id) {
      const r = await upstreamJson<{ Name: string; Config: { Labels: Record<string, string> | null } }>(
        socketPath,
        `/containers/${encodeURIComponent(id)}/json`,
      );
      return r.body ? { name: r.body.Name.replace(/^\//, ''), labels: r.body.Config.Labels ?? {} } : null;
    },
    async image(ref) {
      const r = await upstreamJson<{ Config: { Labels: Record<string, string> | null } | null }>(
        socketPath,
        `/images/${encodeURIComponent(ref)}/json`,
      );
      return r.body ? { labels: r.body.Config?.Labels ?? {} } : null;
    },
    async network(id) {
      const r = await upstreamJson<{ Name: string; Labels: Record<string, string> | null }>(
        socketPath,
        `/networks/${encodeURIComponent(id)}`,
      );
      return r.body ? { name: r.body.Name, labels: r.body.Labels ?? {} } : null;
    },
  };
}

function reject(res: ServerResponse, status: number, message: string) {
  const body = JSON.stringify({ message: `docker-guard: ${message}` });
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    n += c.length;
    if (n > max) throw new Error('request body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export function createGuardServer(opts: {
  upstreamSocket: string;
  config: GuardConfig;
  log: Logger;
  lookup?: GuardLookup;
}): http.Server {
  const lookup = opts.lookup ?? upstreamLookup(opts.upstreamSocket);
  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const method = req.method ?? 'GET';
    let url: URL;
    try {
      if (!req.url || !req.url.startsWith('/') || req.url.includes('\\')) throw new Error('bad url');
      url = new URL(req.url, 'http://docker');
    } catch {
      return reject(res, 400, 'invalid request URL');
    }
    if (req.headers.upgrade) return reject(res, 403, 'connection upgrades (attach / exec) are not allowed');
    const vm = VERSION_PREFIX_RE.exec(url.pathname);
    if (vm && Number(vm[1]) < MIN_API_MINOR) return reject(res, 400, `API version 1.${vm[1]} is too old`);
    const ct = req.headers['content-type'];
    if (ct !== undefined && !BODY_MEDIA_TYPES.has(ct.split(';')[0]!.trim().toLowerCase())) {
      opts.log.warn({ method, path: url.pathname, contentType: ct }, 'docker-guard denied request');
      req.resume();
      return reject(res, 415, 'unsupported Content-Type (form bodies are not allowed)');
    }
    const versionPrefix = vm?.[0] ?? '';
    const path = url.pathname.slice(versionPrefix.length) || '/';
    let raw: Buffer | undefined;
    let body: unknown;
    if (needsBody(method, path)) {
      try {
        raw = await readBody(req, MAX_JSON_BODY);
        body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch (e) {
        return reject(res, 400, (e as Error).message);
      }
    }
    let decision;
    try {
      decision = await decide({ method, path, query: url.searchParams, body }, opts.config, lookup);
    } catch (e) {
      opts.log.error({ err: (e as Error).message, method, path }, 'docker-guard policy error');
      return reject(res, 502, 'policy evaluation failed');
    }
    if (!decision.allow) {
      opts.log.warn({ method, path, reason: decision.reason }, 'docker-guard denied request');
      req.resume();
      return reject(res, 403, decision.reason);
    }
    const headers: Record<string, string | string[]> = { Host: 'docker' };
    for (const [k, v] of Object.entries(req.headers))
      if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
    if (raw) headers['Content-Length'] = String(raw.length);
    else if (req.headers['content-length']) headers['Content-Length'] = req.headers['content-length'];
    else if (req.headers['transfer-encoding']) headers['Transfer-Encoding'] = 'chunked';
    const up = http.request(
      { socketPath: opts.upstreamSocket, method, path: `${versionPrefix}${path}${url.search}`, headers },
      (ures) => {
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ures.headers))
          if (v !== undefined && k !== 'connection' && k !== 'keep-alive') out[k] = v;
        res.writeHead(ures.statusCode ?? 502, out);
        ures.pipe(res);
        ures.on('end', () =>
          opts.log.debug(
            { method, path, status: ures.statusCode, ms: Date.now() - started },
            'docker-guard forwarded',
          ),
        );
      },
    );
    up.on('error', (e) => {
      if (!res.headersSent) reject(res, 502, `upstream error: ${e.message}`);
      else res.destroy();
    });
    res.on('close', () => {
      if (!res.writableFinished) up.destroy(); // client went away (e.g. cancelled build)
    });
    if (raw) up.end(raw);
    else req.pipe(up);
  });
  server.requestTimeout = 0; // builds can stream for a long time
  server.headersTimeout = 30_000;
  return server;
}

export function listenUnix(server: http.Server, socketPath: string, mode = 0o600): Promise<void> {
  if (existsSync(socketPath)) unlinkSync(socketPath);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      chmodSync(socketPath, mode);
      resolve();
    });
  });
}
