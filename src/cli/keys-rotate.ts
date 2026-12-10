/**
 * Re-encrypt every stored token with the ACTIVE key (first entry of TOKEN_ENCRYPTION_KEYS).
 * Rotation procedure (README "Key rotation"):
 *   1. Prepend a new key: TOKEN_ENCRYPTION_KEYS="k2:<new>,k1:<old>", then roll it out with
 *      `scripts/auto-update.sh --force` (restarts app-host-blue/green + worker one at a time).
 *   2. Run `npm run keys:rotate` (or `node dist/cli/keys-rotate.js` in the container).
 *   3. When it reports 0 tokens left on old keys, remove k1 from the ring and restart.
 *
 * Runs while the app-host is live: a token refresh (which ROTATES the refresh token) may write
 * the row between our read and our write. Every update is therefore conditional on the row still
 * holding the ciphertexts we read; on conflict the row is re-read and retried, so a fresh token
 * pair is never overwritten with the re-encrypted old (already retired) one.
 */
import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { createDb, type DB } from '../db/client.js';
import { decrypt, encrypt, keyIdOf, keyRingFrom, type KeyRing } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';

interface TokenRow {
  id: string;
  app_slug: string;
  shop_domain: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
}

/** Re-encrypt one row; 'conflict' when the row changed under us (the caller re-reads it). */
export async function rotateRow(
  db: DB,
  ring: KeyRing,
  r: TokenRow,
): Promise<'rotated' | 'unchanged' | 'conflict'> {
  const set: { access_token_enc?: string; refresh_token_enc?: string } = {};
  if (r.access_token_enc && keyIdOf(r.access_token_enc) !== ring.activeId) {
    const aad = `${r.app_slug}:${r.shop_domain}:access`;
    set.access_token_enc = encrypt(ring, decrypt(ring, r.access_token_enc, aad), aad);
  }
  if (r.refresh_token_enc && keyIdOf(r.refresh_token_enc) !== ring.activeId) {
    const aad = `${r.app_slug}:${r.shop_domain}:refresh`;
    set.refresh_token_enc = encrypt(ring, decrypt(ring, r.refresh_token_enc, aad), aad);
  }
  if (!Object.keys(set).length) return 'unchanged';
  const res = await db
    .updateTable('shops')
    .set(set)
    .where('id', '=', r.id)
    .where((eb) =>
      eb.and([
        r.access_token_enc === null
          ? eb('access_token_enc', 'is', null)
          : eb('access_token_enc', '=', r.access_token_enc),
        r.refresh_token_enc === null
          ? eb('refresh_token_enc', 'is', null)
          : eb('refresh_token_enc', '=', r.refresh_token_enc),
      ]),
    )
    .executeTakeFirst();
  return Number(res.numUpdatedRows) ? 'rotated' : 'conflict';
}

const COLUMNS = ['id', 'app_slug', 'shop_domain', 'access_token_enc', 'refresh_token_enc'] as const;

export async function rotateKeys(
  db: DB,
  ring: KeyRing,
): Promise<{ shops: number; rotated: number; failed: number }> {
  const rows = await db.selectFrom('shops').select(COLUMNS).execute();
  let rotated = 0;
  let failed = 0;
  for (const first of rows) {
    let r: TokenRow | undefined = first;
    try {
      for (let attempt = 0; r; attempt++) {
        const outcome = await rotateRow(db, ring, r);
        if (outcome === 'rotated') rotated++;
        if (outcome !== 'conflict') break;
        if (attempt >= 4) throw new Error('row kept changing during rotation');
        r = await db.selectFrom('shops').select(COLUMNS).where('id', '=', first.id).executeTakeFirst();
      }
    } catch (err) {
      failed++;
      logger.error(
        { slug: first.app_slug, shop: first.shop_domain, err: (err as Error).message },
        'could not re-encrypt token',
      );
    }
  }
  await db
    .insertInto('audit_log')
    .values({
      actor: 'cli',
      action: 'keys.rotated',
      app_slug: null,
      shop_domain: null,
      details: JSON.stringify({ active: ring.activeId, rotated, failed }),
    })
    .execute();
  return { shops: rows.length, rotated, failed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const e = env();
  const ring = keyRingFrom(e.TOKEN_ENCRYPTION_KEYS);
  const { db } = createDb(e.DATABASE_URL, 2);
  rotateKeys(db, ring)
    .then(({ shops, rotated, failed }) => {
      logger.info(
        { active_key: ring.activeId, shops, rotated, failed },
        failed ? 'rotation incomplete' : 'rotation complete',
      );
      process.exitCode = failed ? 1 : 0;
    })
    .catch((err: unknown) => {
      logger.fatal({ err: (err as Error).message }, 'rotation failed');
      process.exitCode = 1;
    })
    .finally(() => void db.destroy());
}
