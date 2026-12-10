/**
 * GitHub REST client for the deployer: branch head polling (conditional requests with ETag, which
 * do not count against the rate limit when unchanged) and tarball download at an exact SHA.
 * The token is only ever placed in the Authorization header of requests to the API origin; it is
 * never logged and never forwarded on cross-origin redirects (codeload / objects storage).
 */
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { URL } from 'node:url';
import { validateBranch, validateRepoFullName } from '../shared/validation.js';

export type GithubErrorKind =
  | 'invalid_token'
  | 'rate_limited'
  | 'not_found'
  | 'forbidden'
  | 'unprocessable'
  | 'http'
  | 'network'
  | 'too_large';

export class GithubError extends Error {
  constructor(
    readonly kind: GithubErrorKind,
    message: string,
    readonly retryAt: Date | null = null,
  ) {
    super(message);
    this.name = 'GithubError';
  }
}

export interface BranchHead {
  sha: string;
  message: string;
}

export interface RateInfo {
  remaining: number | null;
  reset: Date | null;
}

const USER_AGENT = 'appharbor-deployer';

/** Rate limit classification of a 403/429 (GitHub docs: primary and secondary limits). */
export function rateLimitRetryAt(
  status: number,
  headers: IncomingMessage['headers'],
  now = Date.now(),
): Date | null {
  if (status !== 403 && status !== 429) return null;
  const retryAfter = headers['retry-after'];
  if (typeof retryAfter === 'string' && /^\d+$/.test(retryAfter))
    return new Date(now + Number(retryAfter) * 1000);
  const remaining = headers['x-ratelimit-remaining'];
  const reset = headers['x-ratelimit-reset'];
  if (remaining === '0' && typeof reset === 'string' && /^\d+$/.test(reset))
    return new Date(Number(reset) * 1000 + 1000);
  if (status === 429) return new Date(now + 60_000);
  return null;
}

export class GithubClient {
  private readonly base: URL;
  private readonly etags = new Map<string, { etag: string; head: BranchHead }>();
  rate: RateInfo = { remaining: null, reset: null };

  constructor(apiBase: string) {
    this.base = new URL(apiBase.endsWith('/') ? apiBase : `${apiBase}/`);
  }

  private send(
    url: URL,
    token: string | null,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<IncomingMessage> {
    const req = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const r = req(
        url,
        {
          method: 'GET',
          headers: {
            'User-Agent': USER_AGENT,
            'X-GitHub-Api-Version': '2022-11-28',
            ...headers,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          timeout: timeoutMs,
        },
        resolve,
      );
      r.on('timeout', () => r.destroy(new Error('request timed out')));
      r.on('error', reject);
      r.end();
    });
  }

  private track(res: IncomingMessage) {
    const rem = res.headers['x-ratelimit-remaining'];
    const reset = res.headers['x-ratelimit-reset'];
    if (typeof rem === 'string') this.rate.remaining = Number(rem);
    if (typeof reset === 'string') this.rate.reset = new Date(Number(reset) * 1000);
  }

  private async fail(res: IncomingMessage, what: string): Promise<never> {
    const status = res.statusCode ?? 0;
    let msg = '';
    try {
      const chunks: Buffer[] = [];
      let n = 0;
      for await (const c of res as AsyncIterable<Buffer>) {
        n += c.length;
        if (n > 64 * 1024) break;
        chunks.push(c);
      }
      msg = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { message?: string }).message ?? '';
    } catch {
      /* ignore */
    }
    msg = msg.slice(0, 300).replace(/[\r\n]/g, ' ');
    const retryAt = rateLimitRetryAt(status, res.headers);
    if (retryAt) throw new GithubError('rate_limited', `GitHub rate limit reached (${what})`, retryAt);
    if (status === 401)
      throw new GithubError('invalid_token', 'GitHub rejected the token (invalid, expired or revoked)');
    if (status === 403)
      throw new GithubError('forbidden', `token lacks access to ${what}${msg ? `: ${msg}` : ''}`);
    if (status === 404) throw new GithubError('not_found', `${what} not found or not visible to the token`);
    if (status === 409 || status === 422)
      throw new GithubError('unprocessable', `${what}: ${msg || `HTTP ${status}`}`);
    throw new GithubError('http', `${what}: HTTP ${status}${msg ? ` ${msg}` : ''}`);
  }

  /**
   * Head commit of a branch. Uses the cached ETag: a 304 returns the cached head without
   * consuming rate limit.
   */
  async branchHead(repo: string, branch: string, token: string): Promise<BranchHead> {
    if (!validateRepoFullName(repo).ok || !validateBranch(branch).ok)
      throw new GithubError('unprocessable', 'invalid repository or branch');
    const path = `repos/${repo}/commits/${encodeURIComponent(branch)}`;
    const url = new URL(path, this.base);
    const cached = this.etags.get(`${repo}@${branch}`);
    let res: IncomingMessage;
    try {
      res = await this.send(
        url,
        token,
        { Accept: 'application/vnd.github+json', ...(cached ? { 'If-None-Match': cached.etag } : {}) },
        20_000,
      );
    } catch (e) {
      throw new GithubError('network', `GitHub unreachable: ${(e as Error).message}`);
    }
    this.track(res);
    if (res.statusCode === 304 && cached) {
      res.resume();
      return cached.head;
    }
    if (res.statusCode !== 200) return this.fail(res, `${repo}@${branch}`);
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of res as AsyncIterable<Buffer>) {
      n += c.length;
      if (n > 4 * 1024 * 1024) throw new GithubError('too_large', 'commit response too large');
      chunks.push(c);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sha?: string;
      commit?: { message?: string };
    };
    if (!body.sha || !/^[0-9a-f]{40}$/.test(body.sha))
      throw new GithubError('http', 'unexpected commit payload');
    const head = { sha: body.sha, message: (body.commit?.message ?? '').split('\n')[0]!.slice(0, 500) };
    const etag = res.headers.etag;
    if (typeof etag === 'string') this.etags.set(`${repo}@${branch}`, { etag, head });
    return head;
  }

  /**
   * Stream the gzipped tarball of `repo` at `sha`. Redirects are followed manually and the token is
   * only sent to the API endpoint itself: the redirect target (codeload) is a signed URL that needs
   * no credential, so the token is never sent there, whatever its origin.
   */
  async tarball(repo: string, sha: string, token: string, maxBytes: number): Promise<Readable> {
    if (!validateRepoFullName(repo).ok || !/^[0-9a-f]{40}$/.test(sha))
      throw new GithubError('unprocessable', 'invalid repository or sha');
    let url = new URL(`repos/${repo}/tarball/${sha}`, this.base);
    for (let hop = 0; hop < 5; hop++) {
      const sameOrigin = url.origin === this.base.origin;
      if (url.protocol !== 'https:' && !(sameOrigin && url.protocol === 'http:'))
        throw new GithubError('http', 'refusing non-HTTPS tarball redirect');
      let res: IncomingMessage;
      try {
        res = await this.send(
          url,
          hop === 0 ? token : null,
          { Accept: 'application/vnd.github+json' },
          60_000,
        );
      } catch (e) {
        throw new GithubError('network', `tarball download failed: ${(e as Error).message}`);
      }
      if (hop === 0) this.track(res);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        url = new URL(res.headers.location, url);
        continue;
      }
      if (status !== 200) return this.fail(res, `tarball of ${repo}`);
      const len = Number(res.headers['content-length'] ?? 0);
      if (len > maxBytes) {
        res.destroy();
        throw new GithubError(
          'too_large',
          `tarball is ${Math.round(len / 1048576)} MB (limit ${Math.round(maxBytes / 1048576)} MB)`,
        );
      }
      let seen = 0;
      const limited = Readable.from(
        (async function* () {
          for await (const c of res as AsyncIterable<Buffer>) {
            seen += c.length;
            if (seen > maxBytes) {
              res.destroy();
              throw new GithubError('too_large', `tarball exceeds ${Math.round(maxBytes / 1048576)} MB`);
            }
            yield c;
          }
        })(),
      );
      // Whoever stops reading (deadline, cancel, error) frees the connection too.
      limited.once('close', () => res.destroy());
      return limited;
    }
    throw new GithubError('http', 'too many redirects');
  }
}
