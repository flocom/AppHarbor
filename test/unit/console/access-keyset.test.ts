import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { cachingRemoteKeySet, certsUrl, createAccessVerifier } from '../../../src/console/lib/access-jwt.js';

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
  jwks = { keys: [{ ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
  otherKey = (await generateKeyPair('RS256')).privateKey;
});

function token(claims: Record<string, unknown> = {}, opts: { key?: CryptoKey; kid?: string } = {}) {
  return new SignJWT({ email: 'admin@example.com', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? 'k1' })
    .setIssuer(`https://${TEAM}`)
    .setAudience(AUD)
    .setSubject('user-1')
    .setIssuedAt(nowS - 10)
    .setExpirationTime(nowS + 3600)
    .sign(opts.key ?? privateKey);
}

function fakeCerts() {
  const state = { calls: 0, mode: 'ok' as 'ok' | 'fail' | 'hang', body: jwks as unknown };
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    state.calls++;
    if (state.mode === 'fail') return new Response('oops', { status: 502 });
    if (state.mode === 'hang')
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    return new Response(JSON.stringify(state.body), { status: 200 });
  }) as typeof fetch;
  return { state, fetchImpl };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const verifierWith = (keys: ReturnType<typeof cachingRemoteKeySet>) =>
  createAccessVerifier({ teamDomain: TEAM, audience: AUD, keys, now: () => NOW });

describe('Cloudflare Access key set (last good keys)', () => {
  it('keeps verifying with the last good keys when the certs endpoint fails', async () => {
    const { state, fetchImpl } = fakeCerts();
    let t = 0;
    const v = verifierWith(cachingRemoteKeySet(certsUrl(TEAM), { fetchImpl, now: () => t, refreshMs: 1000 }));
    expect(await v.verify(await token())).not.toBeNull();
    state.mode = 'fail';
    t = 10 * 60_000; // the key set is "old": refreshed in the background, still served
    expect(await v.verify(await token())).not.toBeNull();
    await flush();
    expect(await v.verify(await token())).not.toBeNull();
    expect(state.calls).toBe(2);
  });

  it('never makes requests wait on a hanging certs endpoint once keys are known', async () => {
    const { state, fetchImpl } = fakeCerts();
    let t = 0;
    const v = verifierWith(
      cachingRemoteKeySet(certsUrl(TEAM), { fetchImpl, now: () => t, timeoutMs: 60_000 }),
    );
    expect(await v.verify(await token())).not.toBeNull();
    state.mode = 'hang';
    t = 11 * 60_000;
    const started = Date.now();
    expect(await v.verify(await token())).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refetches once on an unknown kid (rotation), then rate-limits refetches', async () => {
    const { state, fetchImpl } = fakeCerts();
    let t = 0;
    const v = verifierWith(
      cachingRemoteKeySet(certsUrl(TEAM), { fetchImpl, now: () => t, cooldownMs: 30_000 }),
    );
    expect(await v.verify(await token())).not.toBeNull();
    const kp = await generateKeyPair('RS256');
    state.body = { keys: [...jwks.keys, { ...(await exportJWK(kp.publicKey)), kid: 'k2', alg: 'RS256' }] };
    t = 31_000;
    expect(await v.verify(await token({}, { key: kp.privateKey, kid: 'k2' }))).not.toBeNull();
    expect(state.calls).toBe(2);
    // Unknown kids inside the cooldown do not hammer the endpoint.
    expect(await v.verify(await token({}, { key: otherKey, kid: 'k9' }))).toBeNull();
    expect(await v.verify(await token({}, { key: otherKey, kid: 'k9' }))).toBeNull();
    expect(state.calls).toBe(2);
  });

  it('fails fast (no pile-up) while no key set could be fetched yet', async () => {
    const { state, fetchImpl } = fakeCerts();
    state.mode = 'fail';
    let t = 0;
    const v = verifierWith(
      cachingRemoteKeySet(certsUrl(TEAM), { fetchImpl, now: () => t, cooldownMs: 30_000 }),
    );
    expect(await v.verify(await token())).toBeNull();
    expect(await v.verify(await token())).toBeNull();
    expect(state.calls).toBe(1);
    state.mode = 'ok';
    t = 30_000;
    expect(await v.verify(await token())).not.toBeNull();
    expect(state.calls).toBe(2);
  });
});

describe('Cloudflare Access token type', () => {
  it('refuses a token whose type is not "app"', async () => {
    const v = createAccessVerifier({
      teamDomain: TEAM,
      audience: AUD,
      keys: createLocalJWKSet(jwks),
      now: () => NOW,
    });
    expect(await v.verify(await token({ type: 'org' }))).toBeNull();
    expect(await v.verify(await token({ type: 'app' }))).not.toBeNull();
    expect(await v.verify(await token())).not.toBeNull();
  });
});
