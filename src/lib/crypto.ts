import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM encryption of tokens at rest, with a key ring for rotation.
 * Format: "<keyId>.<iv b64url>.<tag b64url>.<ciphertext b64url>".
 */
export interface KeyRing {
  activeId: string;
  keys: Map<string, Buffer>;
}

const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function parseKeyRing(spec: string): KeyRing {
  const keys = new Map<string, Buffer>();
  let activeId: string | undefined;
  for (const raw of spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const idx = raw.indexOf(':');
    if (idx <= 0) throw new Error('TOKEN_ENCRYPTION_KEYS entries must be "<id>:<base64 key>"');
    const id = raw.slice(0, idx);
    const key = Buffer.from(raw.slice(idx + 1), 'base64');
    if (!KEY_ID_RE.test(id)) throw new Error(`Invalid encryption key id "${id}"`);
    if (key.length !== 32)
      throw new Error(`Encryption key "${id}" must decode to 32 bytes (got ${key.length})`);
    if (keys.has(id)) throw new Error(`Duplicate encryption key id "${id}"`);
    keys.set(id, key);
    activeId ??= id;
  }
  if (!activeId) throw new Error('TOKEN_ENCRYPTION_KEYS is empty');
  return { activeId, keys };
}

export function encrypt(ring: KeyRing, plaintext: string, aad = ''): string {
  const key = ring.keys.get(ring.activeId)!;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [ring.activeId, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join(
    '.',
  );
}

export function decrypt(ring: KeyRing, payload: string, aad = ''): string {
  const parts = payload.split('.');
  if (parts.length !== 4) throw new Error('Malformed encrypted payload');
  const [id, ivB64, tagB64, ctB64] = parts as [string, string, string, string];
  const key = ring.keys.get(id);
  if (!key) throw new Error(`Unknown encryption key id "${id}" (was it removed from the key ring?)`);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
}

export function keyIdOf(payload: string): string | undefined {
  return payload.split('.')[0];
}

let ringCache: { spec: string; ring: KeyRing } | undefined;
export function keyRingFrom(spec: string): KeyRing {
  if (ringCache?.spec !== spec) ringCache = { spec, ring: parseKeyRing(spec) };
  return ringCache.ring;
}
