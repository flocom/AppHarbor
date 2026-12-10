import type { Ctx } from '../context.js';
import type { LoadedApp } from '../config/app-schema.js';
import { decrypt, encrypt } from '../lib/crypto.js';
import { acquireLock } from '../lib/redis.js';
import { refreshToken, ShopifyHttpError, type TokenResponse } from '../shopify/client.js';
import type { ShopRow } from '../db/types.js';
import { audit } from './audit.js';

export class NotInstalledError extends Error {}
export class ReauthRequiredError extends Error {}

const REFRESH_MARGIN_MS = 5 * 60_000;
const REFRESH_LOCK_TTL_MS = 150_000;

const aad = (slug: string, shop: string, kind: 'access' | 'refresh') => `${slug}:${shop}:${kind}`;

export async function getShop(ctx: Ctx, slug: string, shop: string): Promise<ShopRow | undefined> {
  return ctx.db
    .selectFrom('shops')
    .selectAll()
    .where('app_slug', '=', slug)
    .where('shop_domain', '=', shop)
    .executeTakeFirst();
}

function tokenColumns(ctx: Ctx, slug: string, shop: string, t: TokenResponse, now: Date) {
  return {
    access_token_enc: encrypt(ctx.ring, t.access_token, aad(slug, shop, 'access')),
    access_token_expires_at: t.expires_in ? new Date(now.getTime() + t.expires_in * 1000) : null,
    refresh_token_enc: t.refresh_token
      ? encrypt(ctx.ring, t.refresh_token, aad(slug, shop, 'refresh'))
      : null,
    refresh_token_expires_at: t.refresh_token_expires_in
      ? new Date(now.getTime() + t.refresh_token_expires_in * 1000)
      : null,
    scopes: t.scope ?? null,
  };
}

/** Store a freshly exchanged offline token and mark the shop installed (idempotent upsert). */
export async function saveInstall(
  ctx: Ctx,
  slug: string,
  shop: string,
  t: TokenResponse,
  shopGid: string | null,
): Promise<void> {
  const now = ctx.now();
  const cols = tokenColumns(ctx, slug, shop, t, now);
  const existing = await getShop(ctx, slug, shop);
  await ctx.db
    .insertInto('shops')
    .values({
      app_slug: slug,
      shop_domain: shop,
      shop_gid: shopGid,
      ...cols,
      installed: true,
      installed_at: now,
      uninstalled_at: null,
    })
    .onConflict((oc) =>
      oc.columns(['app_slug', 'shop_domain']).doUpdateSet({
        ...cols,
        shop_gid: shopGid ?? existing?.shop_gid ?? null,
        installed: true,
        installed_at: existing?.installed ? (existing.installed_at ?? now) : now,
        uninstalled_at: null,
        updated_at: now,
      }),
    )
    .execute();
  if (!existing?.installed)
    await audit(ctx, {
      app: slug,
      shop,
      actor: 'api',
      action: 'shop.installed',
      details: { scopes: t.scope },
    });
}

/** True when the stored token is usable (or refreshable) and covers the configured scopes. */
export function hasUsableToken(row: ShopRow | undefined, app: LoadedApp, now: Date): boolean {
  if (!row?.installed || !row.access_token_enc) return false;
  const granted = new Set(
    (row.scopes ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  // write_x implies read_x
  for (const s of [...granted]) if (s.startsWith('write_')) granted.add(`read_${s.slice(6)}`);
  if (!app.config.scopes.every((s) => granted.has(s))) return false;
  const accessOk =
    !row.access_token_expires_at || row.access_token_expires_at.getTime() > now.getTime() + REFRESH_MARGIN_MS;
  const refreshOk =
    !!row.refresh_token_enc &&
    (!row.refresh_token_expires_at ||
      row.refresh_token_expires_at.getTime() > now.getTime() + REFRESH_MARGIN_MS);
  return accessOk || refreshOk;
}

/**
 * Returns a valid offline access token, refreshing it (with a distributed lock, because
 * refresh tokens rotate and must not be used twice) when it is about to expire.
 */
export async function getAccessToken(ctx: Ctx, app: LoadedApp, shop: string): Promise<string> {
  const slug = app.config.slug;
  const fresh = (r: ShopRow | undefined) =>
    !!r?.access_token_enc &&
    (!r.access_token_expires_at ||
      r.access_token_expires_at.getTime() > ctx.now().getTime() + REFRESH_MARGIN_MS);

  let row = await getShop(ctx, slug, shop);
  if (!row?.installed || !row.access_token_enc)
    throw new NotInstalledError(`${shop} has no offline token for ${slug}`);
  if (fresh(row)) return decrypt(ctx.ring, row.access_token_enc!, aad(slug, shop, 'access'));

  const lockKey = `lock:refresh:${slug}:${shop}`;
  // Waiters poll for ~25s. The lock TTL must exceed the worst case of the holder: refresh call
  // (15s timeout) + DB write (3 attempts, each retried by the pool for up to PG_RETRY_WINDOW_MS
  // during a failover). If it expired mid-flight a second process would replay the same refresh
  // token, which Shopify has already rotated -> invalid_grant -> merchant must reopen the app.
  for (let i = 0; i < 100; i++) {
    const release = await acquireLock(ctx.redis, lockKey, REFRESH_LOCK_TTL_MS);
    if (!release) {
      await new Promise((r) => setTimeout(r, 250));
      row = await getShop(ctx, slug, shop);
      if (fresh(row)) return decrypt(ctx.ring, row!.access_token_enc!, aad(slug, shop, 'access'));
      continue;
    }
    try {
      row = await getShop(ctx, slug, shop);
      if (!row?.installed || !row.access_token_enc)
        throw new NotInstalledError(`${shop} uninstalled ${slug}`);
      if (fresh(row)) return decrypt(ctx.ring, row.access_token_enc, aad(slug, shop, 'access'));
      if (
        !row.refresh_token_enc ||
        (row.refresh_token_expires_at && row.refresh_token_expires_at <= ctx.now())
      ) {
        throw new ReauthRequiredError(
          `refresh token missing/expired for ${shop}; merchant must open the app`,
        );
      }
      let t: TokenResponse;
      try {
        t = await refreshToken(
          ctx,
          app,
          shop,
          decrypt(ctx.ring, row.refresh_token_enc, aad(slug, shop, 'refresh')),
        );
      } catch (e) {
        // 400/401 (invalid_grant, revoked): retrying won't help until the merchant opens the app.
        if (e instanceof ShopifyHttpError && (e.status === 400 || e.status === 401)) {
          throw new ReauthRequiredError(
            `refresh rejected by Shopify for ${shop} (${e.status}); merchant must open the app`,
          );
        }
        throw e;
      }
      const cols = tokenColumns(ctx, slug, shop, t, ctx.now());
      // The old refresh token is now retired: retry the write so the new pair isn't lost.
      let updated = 0;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await ctx.db
            .updateTable('shops')
            .set({
              ...cols,
              refresh_token_enc: cols.refresh_token_enc ?? row.refresh_token_enc,
              updated_at: ctx.now(),
            })
            .where('id', '=', row.id)
            .where('installed', '=', true) // never resurrect tokens after an uninstall
            .executeTakeFirst();
          updated = Number(r.numUpdatedRows);
          break;
        } catch (e) {
          if (attempt === 2) throw e;
          await new Promise((res) => setTimeout(res, 200 * (attempt + 1)));
        }
      }
      if (!updated) throw new NotInstalledError(`${shop} uninstalled ${slug} during token refresh`);
      return t.access_token;
    } finally {
      await release();
    }
  }
  throw new Error(`could not acquire token refresh lock for ${shop}`);
}

/**
 * app/uninstalled: delete tokens immediately; data stays until shop/redact.
 * Ignored (returns false) when the shop was (re)installed after the event was triggered, so a
 * late or retried delivery can't wipe a fresh install.
 */
export async function markUninstalled(
  ctx: Ctx,
  slug: string,
  shop: string,
  triggeredAt: Date,
): Promise<boolean> {
  const now = ctx.now();
  const r = await ctx.db
    .updateTable('shops')
    .set({
      installed: false,
      uninstalled_at: now,
      access_token_enc: null,
      access_token_expires_at: null,
      refresh_token_enc: null,
      refresh_token_expires_at: null,
      updated_at: now,
    })
    .where('app_slug', '=', slug)
    .where('shop_domain', '=', shop)
    .where((eb) => eb.or([eb('installed_at', 'is', null), eb('installed_at', '<=', triggeredAt)]))
    .executeTakeFirst();
  if (!Number(r.numUpdatedRows)) return false;
  await audit(ctx, { app: slug, shop, actor: 'webhook', action: 'shop.uninstalled.tokens_deleted' });
  return true;
}

export async function listInstalledShops(ctx: Ctx, slug: string): Promise<ShopRow[]> {
  return ctx.db
    .selectFrom('shops')
    .selectAll()
    .where('app_slug', '=', slug)
    .where('installed', '=', true)
    .orderBy('id')
    .execute();
}
