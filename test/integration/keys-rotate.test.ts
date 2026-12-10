import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { setupIntegration } from './setup.js';
import { decrypt, encrypt, keyIdOf, parseKeyRing } from '../../src/lib/crypto.js';
import { rotateKeys, rotateRow } from '../../src/cli/keys-rotate.js';

const k = () => randomBytes(32).toString('base64');

describe('keys:rotate', () => {
  let t: Awaited<ReturnType<typeof setupIntegration>>;
  const oldRing = parseKeyRing(`k1:${k()}`);
  const newRing = parseKeyRing(`k2:${k()},k1:${oldRing.keys.get('k1')!.toString('base64')}`);
  const shop = 'rotate-shop.myshopify.com';
  const aad = (kind: string) => `demo-timer:${shop}:${kind}`;
  beforeAll(async () => {
    t = await setupIntegration();
  });
  afterAll(async () => t.close());

  it('never overwrites a token pair refreshed concurrently with the old one', async () => {
    const row = await t.ctx.db
      .insertInto('shops')
      .values({
        app_slug: 'demo-timer',
        shop_domain: shop,
        installed: true,
        access_token_enc: encrypt(oldRing, 'shpat_old', aad('access')),
        refresh_token_enc: encrypt(oldRing, 'shprt_old', aad('refresh')),
      })
      .returning(['id', 'app_slug', 'shop_domain', 'access_token_enc', 'refresh_token_enc'])
      .executeTakeFirstOrThrow();
    // The rotation read `row`; meanwhile a token refresh wrote a new pair (new key).
    await t.ctx.db
      .updateTable('shops')
      .set({
        access_token_enc: encrypt(newRing, 'shpat_new', aad('access')),
        refresh_token_enc: encrypt(newRing, 'shprt_new', aad('refresh')),
      })
      .where('id', '=', row.id)
      .execute();
    expect(await rotateRow(t.ctx.db, newRing, row)).toBe('conflict');
    const after = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('id', '=', row.id)
      .executeTakeFirstOrThrow();
    expect(decrypt(newRing, after.refresh_token_enc!, aad('refresh'))).toBe('shprt_new');
    expect(decrypt(newRing, after.access_token_enc!, aad('access'))).toBe('shpat_new');
  });

  it('re-encrypts tokens still on an old key', async () => {
    await t.ctx.db
      .updateTable('shops')
      .set({
        access_token_enc: encrypt(oldRing, 'shpat_x', aad('access')),
        refresh_token_enc: encrypt(oldRing, 'shprt_x', aad('refresh')),
      })
      .where('shop_domain', '=', shop)
      .execute();
    const r = await rotateKeys(t.ctx.db, newRing);
    expect(r.failed).toBe(0);
    expect(r.rotated).toBeGreaterThanOrEqual(1);
    const after = await t.ctx.db
      .selectFrom('shops')
      .selectAll()
      .where('shop_domain', '=', shop)
      .executeTakeFirstOrThrow();
    expect(keyIdOf(after.refresh_token_enc!)).toBe('k2');
    expect(decrypt(newRing, after.refresh_token_enc!, aad('refresh'))).toBe('shprt_x');
  });
});
