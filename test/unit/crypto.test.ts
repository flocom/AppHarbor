import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt, keyIdOf, parseKeyRing } from '../../src/lib/crypto.js';

const k = () => randomBytes(32).toString('base64');

describe('AES-256-GCM key ring', () => {
  it('round-trips and binds the AAD', () => {
    const ring = parseKeyRing(`k1:${k()}`);
    const ct = encrypt(ring, 'shpat_secret', 'slug:shop:access');
    expect(ct).not.toContain('shpat');
    expect(decrypt(ring, ct, 'slug:shop:access')).toBe('shpat_secret');
    expect(() => decrypt(ring, ct, 'slug:other:access')).toThrow();
  });
  it('supports rotation: old ciphertexts decrypt, new ones use the first key', () => {
    const old = `k1:${k()}`;
    const ring1 = parseKeyRing(old);
    const ct1 = encrypt(ring1, 'v');
    const ring2 = parseKeyRing(`k2:${k()},${old}`);
    expect(decrypt(ring2, ct1)).toBe('v');
    expect(keyIdOf(encrypt(ring2, 'v'))).toBe('k2');
  });
  it('validates keys', () => {
    expect(() => parseKeyRing('k1:short')).toThrow('32 bytes');
    expect(() => parseKeyRing('')).toThrow();
    expect(() => parseKeyRing(`a:${k()},a:${k()}`)).toThrow('Duplicate');
  });
  it('detects tampering', () => {
    const ring = parseKeyRing(`k1:${k()}`);
    const parts = encrypt(ring, 'value').split('.');
    parts[3] = Buffer.from('xxxxx').toString('base64url');
    expect(() => decrypt(ring, parts.join('.'))).toThrow();
  });
});
