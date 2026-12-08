import { createHmac } from 'node:crypto';
import { safeEqual } from './hmac.js';
import { isValidShopDomain } from './shop.js';

/**
 * App Bridge session token (ID token): HS256 JWT signed with the app's client secret.
 * Checks (shopify.dev "ID token claims"): signature, exp in future, nbf in past,
 * aud == client_id, dest == https://<shop>, iss == https://<shop>/admin.
 */
export interface SessionTokenClaims {
  iss: string;
  dest: string;
  aud: string;
  sub?: string;
  exp: number;
  nbf: number;
  iat?: number;
  jti?: string;
  sid?: string;
}

export interface VerifiedSessionToken {
  shop: string;
  claims: SessionTokenClaims;
}

export class SessionTokenError extends Error {}

const CLOCK_TOLERANCE_S = 10;

function b64urlJson<T>(part: string): T {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T;
}

export function verifySessionToken(
  token: string,
  opts: { clientId: string; secret: string; now?: number },
): VerifiedSessionToken {
  const parts = token.split('.');
  if (parts.length !== 3) throw new SessionTokenError('malformed token');
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string; typ?: string };
  let claims: SessionTokenClaims;
  try {
    header = b64urlJson(h);
    claims = b64urlJson(p);
  } catch {
    throw new SessionTokenError('undecodable token');
  }
  if (header.alg !== 'HS256') throw new SessionTokenError('unexpected alg');
  const expected = createHmac('sha256', opts.secret).update(`${h}.${p}`).digest('base64url');
  if (!safeEqual(expected, s)) throw new SessionTokenError('bad signature');

  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_TOLERANCE_S <= now)
    throw new SessionTokenError('expired');
  if (typeof claims.nbf !== 'number' || claims.nbf - CLOCK_TOLERANCE_S > now)
    throw new SessionTokenError('not yet valid');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(opts.clientId)) throw new SessionTokenError('wrong audience');

  let destHost: string;
  let issUrl: URL;
  try {
    const dest = new URL(claims.dest);
    issUrl = new URL(claims.iss);
    if (dest.protocol !== 'https:' || dest.pathname.replace(/\/$/, '') !== '') throw new Error();
    destHost = dest.host;
  } catch {
    throw new SessionTokenError('bad dest/iss');
  }
  if (!isValidShopDomain(destHost)) throw new SessionTokenError('dest is not a shop');
  if (
    issUrl.protocol !== 'https:' ||
    issUrl.host !== destHost ||
    issUrl.pathname.replace(/\/$/, '') !== '/admin'
  ) {
    throw new SessionTokenError('iss does not match dest');
  }
  return { shop: destHost, claims };
}

/** Test helper / mock: sign a session token. */
export function signSessionToken(claims: SessionTokenClaims, secret: string): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}
