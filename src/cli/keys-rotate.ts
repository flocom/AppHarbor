/**
 * Re-encrypt every stored token with the ACTIVE key (first entry of TOKEN_ENCRYPTION_KEYS).
 * Rotation procedure (README "Key rotation"):
 *   1. Prepend a new key: TOKEN_ENCRYPTION_KEYS="k2:<new>,k1:<old>", then roll it out with
 *      `scripts/auto-update.sh --force` (restarts app-host-blue/green + worker one at a time).
 *   2. Run `npm run keys:rotate` (or `node dist/cli/keys-rotate.js` in the container).
 *   3. When it reports 0 tokens left on old keys, remove k1 from the ring and restart.
 */
import { env } from '../config/env.js';
import { createDb } from '../db/client.js';
import { decrypt, encrypt, keyIdOf, keyRingFrom } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';

const e = env();
const ring = keyRingFrom(e.TOKEN_ENCRYPTION_KEYS);
const { db } = createDb(e.DATABASE_URL, 2);

async function main() {
  const rows = await db
    .selectFrom('shops')
    .select(['id', 'app_slug', 'shop_domain', 'access_token_enc', 'refresh_token_enc'])
    .execute();
  let rotated = 0;
  let failed = 0;
  for (const r of rows) {
    const set: { access_token_enc?: string; refresh_token_enc?: string } = {};
    try {
      if (r.access_token_enc && keyIdOf(r.access_token_enc) !== ring.activeId) {
        const aad = `${r.app_slug}:${r.shop_domain}:access`;
        set.access_token_enc = encrypt(ring, decrypt(ring, r.access_token_enc, aad), aad);
      }
      if (r.refresh_token_enc && keyIdOf(r.refresh_token_enc) !== ring.activeId) {
        const aad = `${r.app_slug}:${r.shop_domain}:refresh`;
        set.refresh_token_enc = encrypt(ring, decrypt(ring, r.refresh_token_enc, aad), aad);
      }
      if (Object.keys(set).length) {
        await db.updateTable('shops').set(set).where('id', '=', r.id).execute();
        rotated++;
      }
    } catch (err) {
      failed++;
      logger.error(
        { slug: r.app_slug, shop: r.shop_domain, err: (err as Error).message },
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
  logger.info(
    { active_key: ring.activeId, shops: rows.length, rotated, failed },
    failed ? 'rotation incomplete' : 'rotation complete',
  );
  process.exitCode = failed ? 1 : 0;
}

main().finally(() => void db.destroy());
