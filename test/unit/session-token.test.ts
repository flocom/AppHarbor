import { describe, expect, it } from 'vitest';
import {
  signSessionToken,
  verifySessionToken,
  type SessionTokenClaims,
} from '../../src/lib/session-token.js';

const now = 1_800_000_000;
const base: SessionTokenClaims = {
  iss: 'https://shop-1.myshopify.com/admin',
  dest: 'https://shop-1.myshopify.com',
  aud: 'client-1',
  sub: '42',
  exp: now + 60,
  nbf: now - 1,
  iat: now - 1,
  jti: 'x',
  sid: 'y',
};
const opts = { clientId: 'client-1', secret: 'secret-1', now };

describe('session token', () => {
  it('accepts a valid token and returns the shop from dest', () => {
    expect(verifySessionToken(signSessionToken(base, 'secret-1'), opts).shop).toBe('shop-1.myshopify.com');
  });
  it.each([
    ['bad signature', signSessionToken(base, 'other-secret'), 'bad signature'],
    ['expired', signSessionToken({ ...base, exp: now - 30 }, 'secret-1'), 'expired'],
    ['not yet valid', signSessionToken({ ...base, nbf: now + 60 }, 'secret-1'), 'not yet valid'],
    ['wrong aud', signSessionToken({ ...base, aud: 'other' }, 'secret-1'), 'wrong audience'],
    [
      'iss/dest mismatch',
      signSessionToken({ ...base, iss: 'https://shop-2.myshopify.com/admin' }, 'secret-1'),
      'iss does not match dest',
    ],
    [
      'dest not a shop',
      signSessionToken({ ...base, dest: 'https://evil.com', iss: 'https://evil.com/admin' }, 'secret-1'),
      'dest is not a shop',
    ],
    ['malformed', 'abc.def', 'malformed token'],
  ])('rejects: %s', (_n, token, msg) => {
    expect(() => verifySessionToken(token, opts)).toThrow(msg);
  });
  it('rejects alg none', () => {
    const h = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(base)).toString('base64url');
    expect(() => verifySessionToken(`${h}.${p}.`, opts)).toThrow('unexpected alg');
  });
});
