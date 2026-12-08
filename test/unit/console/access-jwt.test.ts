import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { certsUrl, createAccessVerifier } from '../../../src/console/lib/access-jwt.js';

const TEAM = 'acme.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const NOW = new Date('2026-12-08T10:00:00Z');
const nowS = Math.floor(NOW.getTime() / 1000);

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let jwks: { keys: JWK[] };

beforeAll(async () => {
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pub = await exportJWK(kp.publicKey);
  jwks = { keys: [{ ...pub, kid: 'k1', alg: 'RS256', use: 'sig' }] };
  otherKey = (await generateKeyPair('RS256')).privateKey;
});

function verifier() {
  return createAccessVerifier({
    teamDomain: TEAM,
    audience: AUD,
    keys: createLocalJWKSet(jwks),
    now: () => NOW,
  });
}

async function token(
  claims: Record<string, unknown> = {},
  opts: {
    key?: CryptoKey;
    kid?: string;
    iss?: string;
    aud?: string;
    iat?: number;
    exp?: number;
    nbf?: number;
  } = {},
) {
  const jwt = new SignJWT({ email: 'Admin@Example.com', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? 'k1' })
    .setIssuer(opts.iss ?? `https://${TEAM}`)
    .setAudience(opts.aud ?? AUD)
    .setSubject('user-1')
    .setIssuedAt(opts.iat ?? nowS - 10)
    .setExpirationTime(opts.exp ?? nowS + 3600);
  if (opts.nbf !== undefined) jwt.setNotBefore(opts.nbf);
  return jwt.sign(opts.key ?? privateKey);
}

describe('Cloudflare Access JWT', () => {
  it('builds the team certs URL', () => {
    expect(certsUrl(TEAM).toString()).toBe('https://acme.cloudflareaccess.com/cdn-cgi/access/certs');
  });

  it('accepts a valid token and normalizes the email', async () => {
    expect(await verifier().verify(await token())).toEqual({ email: 'admin@example.com', sub: 'user-1' });
  });

  it('rejects a missing or malformed token', async () => {
    expect(await verifier().verify(undefined)).toBeNull();
    expect(await verifier().verify('')).toBeNull();
    expect(await verifier().verify('a.b')).toBeNull();
    expect(await verifier().verify('x'.repeat(9000))).toBeNull();
  });

  it('rejects the wrong audience', async () => {
    expect(await verifier().verify(await token({}, { aud: 'b'.repeat(64) }))).toBeNull();
  });

  it('rejects the wrong issuer', async () => {
    expect(await verifier().verify(await token({}, { iss: 'https://evil.cloudflareaccess.com' }))).toBeNull();
  });

  it('rejects a token signed by an unknown key', async () => {
    expect(await verifier().verify(await token({}, { key: otherKey }))).toBeNull();
    expect(await verifier().verify(await token({}, { key: otherKey, kid: 'k2' }))).toBeNull();
  });

  it('rejects an expired token beyond the clock skew, tolerates small skew', async () => {
    expect(await verifier().verify(await token({}, { iat: nowS - 7200, exp: nowS - 120 }))).toBeNull();
    expect(await verifier().verify(await token({}, { iat: nowS - 7200, exp: nowS - 30 }))).not.toBeNull();
  });

  it('rejects not-yet-valid tokens and iat in the future', async () => {
    expect(await verifier().verify(await token({}, { nbf: nowS + 600 }))).toBeNull();
    expect(await verifier().verify(await token({}, { iat: nowS + 600 }))).toBeNull();
  });

  it('rejects a token without an email claim (service token)', async () => {
    expect(await verifier().verify(await token({ email: undefined }))).toBeNull();
    expect(await verifier().verify(await token({ email: 'not-an-email' }))).toBeNull();
  });

  it('rejects alg=none and HS256 tokens', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', kid: 'k1' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        email: 'a@b.c',
        iss: `https://${TEAM}`,
        aud: AUD,
        sub: 's',
        iat: nowS,
        exp: nowS + 60,
      }),
    ).toString('base64url');
    expect(await verifier().verify(`${header}.${body}.`)).toBeNull();
    const hs = await new SignJWT({ email: 'a@b.c' })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setSubject('s')
      .setIssuedAt(nowS)
      .setExpirationTime(nowS + 60)
      .sign(new TextEncoder().encode('x'.repeat(32)));
    expect(await verifier().verify(hs)).toBeNull();
  });
});
