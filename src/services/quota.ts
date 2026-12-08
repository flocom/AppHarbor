import type { Ctx } from '../context.js';
import type { LoadedApp } from '../config/app-schema.js';
import type { QuotaState, ShopRow } from '../db/types.js';
import { evaluateQuota, type QuotaEvaluation } from '../lib/quota.js';
import { monthKey } from '../lib/period.js';
import { adminGraphql } from '../shopify/client.js';
import {
  METAFIELDS_DELETE,
  METAFIELDS_SET,
  type MetafieldsDeleteResult,
  type MetafieldsSetResult,
} from '../shopify/queries.js';
import { getAccessToken } from './shops.js';
import { refreshSubscription } from './subscriptions.js';
import { blockedKey, currentUsage } from './usage.js';
import { audit } from './audit.js';
import { scoped } from '../lib/logger.js';

function parseState(raw: unknown): QuotaState {
  const v = typeof raw === 'string' ? (JSON.parse(raw) as QuotaState) : (raw as QuotaState | null);
  return v && typeof v === 'object' ? v : { blocked: false };
}

/** Write the blocking metafield on the Shop, in the app-reserved namespace. */
async function writeQuotaMetafield(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  shopGid: string,
  ev: QuotaEvaluation,
  planKey: string,
) {
  const token = await getAccessToken(ctx, app, shop);
  const { namespace, key } = app.config.on_exceed.metafield;
  const value = JSON.stringify({
    blocked: true,
    reason: ev.reason,
    until: ev.until,
    plan: planKey,
    updated_at: ctx.now().toISOString(),
  });
  const data = await adminGraphql<MetafieldsSetResult>(ctx, app, shop, token, METAFIELDS_SET, {
    metafields: [{ ownerId: shopGid, namespace, key, type: 'json', value }],
  });
  if (data.metafieldsSet.userErrors.length) {
    throw new Error(`metafieldsSet: ${data.metafieldsSet.userErrors.map((e) => e.message).join('; ')}`);
  }
}

async function deleteQuotaMetafield(ctx: Ctx, app: LoadedApp, shop: string, shopGid: string) {
  const token = await getAccessToken(ctx, app, shop);
  const { namespace, key } = app.config.on_exceed.metafield;
  const data = await adminGraphql<MetafieldsDeleteResult>(ctx, app, shop, token, METAFIELDS_DELETE, {
    metafields: [{ ownerId: shopGid, namespace, key }],
  });
  if (data.metafieldsDelete.userErrors.length) {
    throw new Error(`metafieldsDelete: ${data.metafieldsDelete.userErrors.map((e) => e.message).join('; ')}`);
  }
}

/**
 * Compare usage against the plan and converge the blocking state:
 * blocked -> write $app metafield (+ Redis flag for the proxy); unblocked -> remove it.
 * Writes only on state changes, so the hourly run is cheap.
 */
export async function enforceQuota(
  ctx: Ctx,
  app: LoadedApp,
  row: ShopRow,
): Promise<{ state: QuotaState; changed: boolean }> {
  const slug = app.config.slug;
  const shop = row.shop_domain;
  const log = scoped(slug, shop);
  const now = ctx.now();
  const usage = await currentUsage(ctx, app, shop);
  const planKey = row.plan_key ?? app.config.default_plan;
  const ev = evaluateQuota(app.config, planKey, usage, now);
  const prev = parseState(row.quota_state);
  const useMetafield = app.config.on_exceed.actions.includes('metafield');

  const next: QuotaState = {
    blocked: ev.blocked,
    reason: ev.reason,
    until: ev.until,
    period: monthKey(now),
    metafieldWritten: prev.metafieldWritten ?? false,
    updatedAt: now.toISOString(),
  };

  // 1) Fast flag for the storefront usage endpoint — set first so that an Admin API failure
  //    below can never leave an over-quota shop unblocked (or an upgraded shop blocked).
  if (ev.blocked) {
    const ttl = ev.until ? Math.max(60, Math.ceil((new Date(ev.until).getTime() - now.getTime()) / 1000)) : 0;
    if (ttl) await ctx.redis.set(blockedKey(slug, shop), ev.reason ?? '1', 'EX', ttl);
    else await ctx.redis.set(blockedKey(slug, shop), ev.reason ?? '1');
  } else {
    await ctx.redis.del(blockedKey(slug, shop));
  }

  // 2) Metafield convergence, isolated: a failure is recorded and retried on the next run.
  let metafieldError: unknown;
  if (useMetafield && row.installed) {
    try {
      let shopGid = row.shop_gid;
      if (!shopGid) shopGid = (await refreshSubscription(ctx, app, shop)).shopGid;
      if (ev.blocked && (!prev.metafieldWritten || prev.reason !== ev.reason || prev.until !== ev.until)) {
        await writeQuotaMetafield(ctx, app, shop, shopGid, ev, planKey);
        next.metafieldWritten = true;
      } else if (!ev.blocked && prev.metafieldWritten) {
        await deleteQuotaMetafield(ctx, app, shop, shopGid);
        next.metafieldWritten = false;
      }
    } catch (e) {
      metafieldError = e;
      // Unknown state on Shopify's side: keep "written" when blocked so we retry the write
      // only if reason/until change; when unblocked keep true so the delete is retried.
      next.metafieldWritten = ev.blocked ? false : true;
      log.error({ err: (e as Error).message }, 'quota metafield update failed; will retry');
    }
  }

  const changed =
    prev.blocked !== next.blocked ||
    prev.reason !== next.reason ||
    prev.until !== next.until ||
    prev.metafieldWritten !== next.metafieldWritten;
  if (changed) {
    await ctx.db
      .updateTable('shops')
      .set({ quota_state: JSON.stringify(next), updated_at: now })
      .where('id', '=', row.id)
      .execute();
    if (prev.blocked !== next.blocked) {
      await audit(ctx, {
        app: slug,
        shop,
        actor: 'worker',
        action: next.blocked ? 'quota.blocked' : 'quota.unblocked',
        details: {
          reason: next.reason ?? prev.reason ?? null,
          until: next.until,
          plan: planKey,
          actions: app.config.on_exceed.actions,
        },
      });
    }
    log.info({ quota: next }, 'quota state changed');
  }
  if (metafieldError) throw metafieldError;
  return { state: next, changed };
}
