import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { normalizeEmail } from './validation.js';

/**
 * Cloudflare Access JWT verification (first authentication factor).
 *
 * Every request reaching the console through Cloudflare carries `Cf-Access-Jwt-Assertion`, an
 * RS256 JWT signed by the team's Access keys (https://<team>.cloudflareaccess.com/cdn-cgi/access/certs).
 * We verify signature, `aud` (the application's AUD tag), `iss`, exp/nbf/iat with a small clock
 * skew, and require an `email` claim (service tokens have none and are refused).
 *
 * Keys: jose's remote JWK set caches the keys (cacheMaxAge), refetches them when a token
 * carries an unknown `kid` (key rotation; at most once per cooldownDuration) and times out.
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

export function remoteKeySet(teamDomain: string): JWTVerifyGetKey {
  return createRemoteJWKSet(certsUrl(teamDomain), {
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
    timeoutDuration: 5_000,
  });
}

export function createAccessVerifier(opts: {
  teamDomain: string;
  audience: string;
  keys?: JWTVerifyGetKey;
  now?: () => Date;
  onError?: (reason: string) => void;
}): AccessVerifier {
  const keys = opts.keys ?? remoteKeySet(opts.teamDomain);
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
