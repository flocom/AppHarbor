import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';
import { normalizeEmail } from './validation.js';

/**
 * Cloudflare Access JWT verification (first authentication factor).
 *
 * Every request reaching the console through Cloudflare carries `Cf-Access-Jwt-Assertion`, an
 * RS256 JWT signed by the team's Access keys (https://<team>.cloudflareaccess.com/cdn-cgi/access/certs).
 * We verify signature, `aud` (the application's AUD tag), `iss`, exp/nbf/iat with a small clock
 * skew, and require an `email` claim (service tokens have none and are refused).
 *
 * Keys: cachingRemoteKeySet() (below) keeps the last good key set, refreshes it in the
 * background, refetches on an unknown `kid` (key rotation) at most once per cooldown, and never
 * makes requests wait on a slow or failing certs endpoint once a key set is known.
 */
export const ACCESS_HEADER = 'cf-access-jwt-assertion';
export const CLOCK_SKEW_SECONDS = 60;

export interface AccessIdentity {
  email: string;
  sub: string;
}

export interface AccessVerifier {
  verify(token: string | undefined): Promise<AccessIdentity | null>;
}

export function certsUrl(teamDomain: string): URL {
  return new URL(`https://${teamDomain}/cdn-cgi/access/certs`);
}

export interface KeySetOptions {
  fetchImpl?: typeof fetch;
  /** Background refresh period of a known key set. */
  refreshMs?: number;
  /** Minimum delay between two fetch attempts (failure, unknown kid). */
  cooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
  onError?: (reason: string) => void;
}

/**
 * Remote JWKS with "last good keys" semantics (unlike jose's createRemoteJWKSet, which drops the
 * cached keys once they are older than cacheMaxAge and makes every request wait on the refetch):
 *  - the first key set is fetched eagerly; until one is known, requests trigger at most one fetch
 *    per cooldown and the others fail fast (401) instead of piling up behind a timeout;
 *  - a known key set is refreshed in the background every refreshMs; a failed refresh keeps it;
 *  - a token with an unknown kid (Cloudflare rotated its keys) triggers one refetch (cooldown).
 */
export function cachingRemoteKeySet(url: URL, opts: KeySetOptions = {}): JWTVerifyGetKey {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const refreshMs = opts.refreshMs ?? 10 * 60_000;
  const cooldownMs = opts.cooldownMs ?? 30_000;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const now = opts.now ?? Date.now;
  let local: JWTVerifyGetKey | null = null;
  let fetchedAt = 0;
  let lastAttempt = -Infinity;
  let inflight: Promise<void> | null = null;

  async function load(): Promise<void> {
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`certs endpoint returned HTTP ${res.status}`);
    const body = (await res.json()) as JSONWebKeySet;
    if (!body || !Array.isArray(body.keys) || body.keys.length === 0) throw new Error('empty JWKS');
    local = createLocalJWKSet(body);
    fetchedAt = now();
  }
  function refresh(): Promise<void> {
    if (!inflight) {
      lastAttempt = now();
      inflight = load()
        .catch((e: unknown) => opts.onError?.(`jwks fetch failed: ${(e as Error).message}`))
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }
  const canRetry = () => now() - lastAttempt >= cooldownMs;

  void refresh();
  return async (header, token) => {
    if (!local) {
      if (inflight) await inflight;
      else if (canRetry()) await refresh();
      if (!local) throw new errors.JWKSNoMatchingKey('no Cloudflare Access key set available yet');
    } else if (now() - fetchedAt >= refreshMs && canRetry()) {
      void refresh();
    }
    try {
      return await local(header, token);
    } catch (e) {
      if (!(e instanceof errors.JWKSNoMatchingKey) || !canRetry()) throw e;
      await refresh();
      return local(header, token);
    }
  };
}

export function remoteKeySet(teamDomain: string, opts: KeySetOptions = {}): JWTVerifyGetKey {
  return cachingRemoteKeySet(certsUrl(teamDomain), opts);
}

export function createAccessVerifier(opts: {
  teamDomain: string;
  audience: string;
  keys?: JWTVerifyGetKey;
  now?: () => Date;
  onError?: (reason: string) => void;
}): AccessVerifier {
  const keys = opts.keys ?? remoteKeySet(opts.teamDomain, { onError: opts.onError });
  const issuer = `https://${opts.teamDomain}`;
  return {
    async verify(token) {
      if (!token || token.length > 8192 || token.split('.').length !== 3) {
        opts.onError?.('missing or malformed token');
        return null;
      }
      try {
        const now = opts.now?.() ?? new Date();
        const { payload } = await jwtVerify(token, keys, {
          algorithms: ['RS256'],
          issuer,
          audience: opts.audience,
          clockTolerance: CLOCK_SKEW_SECONDS,
          requiredClaims: ['exp', 'iat', 'sub'],
          currentDate: now,
        });
        const nowS = Math.floor(now.getTime() / 1000);
        if (typeof payload.iat !== 'number' || payload.iat > nowS + CLOCK_SKEW_SECONDS) {
          opts.onError?.('iat in the future');
          return null;
        }
        // Application tokens carry type "app"; refuse any other kind (e.g. an "org" token).
        if (payload.type !== undefined && payload.type !== 'app') {
          opts.onError?.('not an application token');
          return null;
        }
        const email = payload.email;
        if (typeof email !== 'string' || !/^[^@\s]{1,64}@[^@\s]{1,253}$/.test(email)) {
          opts.onError?.('no email claim');
          return null;
        }
        return { email: normalizeEmail(email), sub: String(payload.sub) };
      } catch (e) {
        const reason =
          e instanceof errors.JOSEError
            ? `${e.code}: ${e.message}`
            : `verify failed: ${(e as Error).message}`;
        opts.onError?.(reason);
        return null;
      }
    },
  };
}

/** Development / test only: every request is the configured identity. */
export function insecureDevVerifier(email: string): AccessVerifier {
  const id = { email: normalizeEmail(email), sub: 'dev' };
  return { verify: async () => id };
}
