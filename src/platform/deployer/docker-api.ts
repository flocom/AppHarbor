/**
 * Minimal Docker Engine API client (no dependency). Talks HTTP/1.1 over a UNIX socket or TCP.
 * In production the deployer only reaches the docker-guard socket, never the raw daemon socket.
 */
import http, { type IncomingMessage } from 'node:http';
import { URL } from 'node:url';

export class DockerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DockerApiError';
  }
}

export interface DockerRequest {
  method?: string;
  path: string; // without the /vX.Y prefix
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown; // JSON-serialised unless Buffer / AsyncIterable
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const MAX_API = [1, 47] as const; // newest version this client is written against
const MIN_API = [1, 41] as const;

export class DockerClient {
  private readonly socketPath?: string;
  private readonly host?: string;
  private readonly port?: number;
  private version: string | null = null;

  constructor(dockerHost: string) {
    if (dockerHost.startsWith('unix://')) this.socketPath = dockerHost.slice('unix://'.length);
    else {
      const u = new URL(dockerHost.replace(/^tcp:\/\//, 'http://'));
      if (u.protocol !== 'http:') throw new Error('DOCKER_HOST must be unix:// or tcp://');
      this.host = u.hostname;
      this.port = Number(u.port || 2375);
    }
  }

  /** Negotiate the API version once: min(server, MAX_API), refusing servers older than MIN_API. */
  async apiVersion(): Promise<string> {
    if (this.version) return this.version;
    const res = await this.raw({ path: '/version', versioned: false });
    const body = JSON.parse((await readAll(res)).toString('utf8')) as { ApiVersion?: string };
    if (res.statusCode !== 200 || !body.ApiVersion)
      throw new DockerApiError(res.statusCode ?? 0, 'docker /version failed');
    const [maj, min] = body.ApiVersion.split('.').map(Number) as [number, number];
    if (maj < MIN_API[0] || (maj === MIN_API[0] && min < MIN_API[1]))
      throw new Error(`docker API ${body.ApiVersion} is too old (need >= ${MIN_API.join('.')})`);
    const useMin = maj > MAX_API[0] || min > MAX_API[1] ? MAX_API[1] : min;
    this.version = `${MAX_API[0]}.${useMin}`;
    return this.version;
  }

  /** Low-level request; resolves with the response stream (caller consumes it). */
  async raw(req: DockerRequest & { versioned?: boolean }): Promise<IncomingMessage> {
    const prefix = req.versioned === false ? '' : `/v${await this.apiVersion()}`;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    const path = `${prefix}${req.path}${qs.size ? `?${qs.toString()}` : ''}`;
    const headers: Record<string, string | number> = { ...(req.headers ?? {}) };
    let payload: Buffer | AsyncIterable<Buffer> | undefined;
    if (req.body !== undefined) {
      if (Buffer.isBuffer(req.body)) payload = req.body;
      else if (typeof (req.body as AsyncIterable<Buffer>)[Symbol.asyncIterator] === 'function')
        payload = req.body as AsyncIterable<Buffer>;
      else {
        payload = Buffer.from(JSON.stringify(req.body));
        headers['Content-Type'] = 'application/json';
      }
      if (Buffer.isBuffer(payload)) headers['Content-Length'] = payload.length;
      else headers['Transfer-Encoding'] = 'chunked';
    }
    return new Promise<IncomingMessage>((resolve, reject) => {
      const r = http.request(
        {
          socketPath: this.socketPath,
          host: this.socketPath ? 'localhost' : this.host,
          port: this.socketPath ? undefined : this.port,
          method: req.method ?? 'GET',
          path,
          headers,
          signal: req.signal,
          timeout: req.timeoutMs ?? 60_000,
        },
        resolve,
      );
      r.on('timeout', () =>
        r.destroy(new Error(`docker request timed out: ${req.method ?? 'GET'} ${req.path}`)),
      );
      r.on('error', reject);
      if (payload === undefined) r.end();
      else if (Buffer.isBuffer(payload)) r.end(payload);
      else
        void (async () => {
          try {
            for await (const chunk of payload)
              if (!r.write(chunk)) await new Promise((ok) => r.once('drain', ok));
            r.end();
          } catch (e) {
            r.destroy(e as Error);
          }
        })();
    });
  }

  /** JSON request; throws DockerApiError on status >= 400. Returns null for 204/empty bodies. */
  async json<T = unknown>(req: DockerRequest, okStatuses: number[] = []): Promise<T> {
    const res = await this.raw(req);
    const buf = await readAll(res, 32 * 1024 * 1024);
    const status = res.statusCode ?? 0;
    if (status >= 400 && !okStatuses.includes(status)) {
      let msg = buf.toString('utf8').slice(0, 1000);
      try {
        msg = (JSON.parse(msg) as { message?: string }).message ?? msg;
      } catch {
        /* not JSON */
      }
      throw new DockerApiError(status, `${req.method ?? 'GET'} ${req.path}: ${status} ${msg}`);
    }
    // A tolerated error status (e.g. 404 = "does not exist") yields null, never Docker's error body.
    if (status >= 400 || !buf.length) return null as T;
    try {
      return JSON.parse(buf.toString('utf8')) as T;
    } catch {
      return buf.toString('utf8') as T;
    }
  }
}

export async function readAll(res: AsyncIterable<Buffer | string>, max = 8 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of res) {
    const b = typeof c === 'string' ? Buffer.from(c) : c;
    n += b.length;
    if (n > max) throw new Error('docker response too large');
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/** Split a JSON-lines stream (build output) into parsed objects. */
export async function* jsonLines(
  res: AsyncIterable<Buffer | string>,
): AsyncGenerator<Record<string, unknown>> {
  let rest = '';
  for await (const c of res) {
    rest += typeof c === 'string' ? c : c.toString('utf8');
    let i: number;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i).trim();
      rest = rest.slice(i + 1);
      if (line) {
        try {
          yield JSON.parse(line) as Record<string, unknown>;
        } catch {
          yield { stream: line };
        }
      }
    }
    if (rest.length > 16 * 1024 * 1024) throw new Error('build output line too long');
  }
  if (rest.trim()) {
    try {
      yield JSON.parse(rest) as Record<string, unknown>;
    } catch {
      yield { stream: rest };
    }
  }
}

/**
 * Demultiplex a non-TTY container log stream (8-byte frame header: stream, 0, 0, 0, size BE32)
 * into text lines tagged with their stream.
 */
export function demuxLogs(buf: Buffer): { stream: 'stdout' | 'stderr'; line: string }[] {
  const out: { stream: 'stdout' | 'stderr'; line: string }[] = [];
  const parts: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
  const flush = (stream: 'stdout' | 'stderr', final: boolean) => {
    const segs = parts[stream].split('\n');
    parts[stream] = final ? '' : (segs.pop() ?? '');
    for (const l of segs) if (l.length) out.push({ stream, line: l.replace(/\r$/, '') });
  };
  let off = 0;
  while (off + 8 <= buf.length) {
    const type = buf[off];
    const size = buf.readUInt32BE(off + 4);
    if ((type !== 0 && type !== 1 && type !== 2) || buf[off + 1] !== 0 || off + 8 + size > buf.length) break;
    const stream = type === 2 ? 'stderr' : 'stdout';
    parts[stream] += buf.subarray(off + 8, off + 8 + size).toString('utf8');
    flush(stream, false);
    off += 8 + size;
  }
  if (off < buf.length) parts.stdout += buf.subarray(off).toString('utf8'); // TTY / truncated
  flush('stdout', true);
  flush('stderr', true);
  return out;
}
