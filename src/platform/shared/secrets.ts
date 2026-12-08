/**
 * Encryption helpers for platform secrets. Every value is AES-256-GCM encrypted with the key ring
 * from TOKEN_ENCRYPTION_KEYS (src/lib/crypto.ts) and bound to its row by the AAD below, so a
 * ciphertext copied into another row (another app, another key) does not decrypt.
 *
 *   platform_settings.value_encrypted   AAD "setting:<key>"          (e.g. setting:github_token)
 *   app_env_vars.value_encrypted        AAD "env:<app_id>:<KEY>"
 *   app_databases.password_encrypted    AAD "appdb:<app_id>"
 *   app_redis_users.password_encrypted  AAD "appredis:<app_id>"
 */
import type { DB } from '../../db/client.js';
import { decrypt, encrypt, type KeyRing } from '../../lib/crypto.js';

export const GITHUB_TOKEN_SETTING = 'github_token';

export const settingAad = (key: string) => `setting:${key}`;
export const envVarAad = (appId: string, key: string) => `env:${appId}:${key}`;
export const appDbAad = (appId: string) => `appdb:${appId}`;
export const appRedisAad = (appId: string) => `appredis:${appId}`;

export const encryptSetting = (ring: KeyRing, key: string, value: string) =>
  encrypt(ring, value, settingAad(key));
export const decryptSetting = (ring: KeyRing, key: string, payload: string) =>
  decrypt(ring, payload, settingAad(key));

export const encryptEnvValue = (ring: KeyRing, appId: string, key: string, value: string) =>
  encrypt(ring, value, envVarAad(appId, key));
export const decryptEnvValue = (ring: KeyRing, appId: string, key: string, payload: string) =>
  decrypt(ring, payload, envVarAad(appId, key));

/** Upsert an encrypted platform setting (console side: GitHub token form). */
export async function putSetting(
  db: DB,
  ring: KeyRing,
  key: string,
  value: string,
  updatedBy: string,
): Promise<void> {
  const value_encrypted = encryptSetting(ring, key, value);
  await db
    .insertInto('platform_settings')
    .values({ key, value_encrypted, updated_by: updatedBy })
    .onConflict((oc) =>
      oc.column('key').doUpdateSet({ value_encrypted, updated_by: updatedBy, updated_at: new Date() }),
    )
    .execute();
}

/** Read and decrypt a platform setting; undefined if absent. Throws if it does not decrypt. */
export async function getSetting(db: DB, ring: KeyRing, key: string): Promise<string | undefined> {
  const row = await db
    .selectFrom('platform_settings')
    .select('value_encrypted')
    .where('key', '=', key)
    .executeTakeFirst();
  return row ? decryptSetting(ring, key, row.value_encrypted) : undefined;
}
