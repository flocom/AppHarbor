import { sql } from 'kysely';
import type { Ctx } from '../context.js';
import type { AppConfig, LoadedApp } from '../config/app-schema.js';
import { adminGraphql } from '../shopify/client.js';
import { INSTALLATION_QUERY, type InstallationQueryResult } from '../shopify/queries.js';
import { getAccessToken } from './shops.js';
import { audit } from './audit.js';
import { scoped } from '../lib/logger.js';

/** Statuses that grant access to a plan. */
const ACTIVE_STATUSES = new Set(['ACTIVE']);

/** Map a Shopify App Pricing subscription to a configured plan key (by handle first, then name). */
export function resolvePlanKey(
  config: AppConfig,
  sub: { name?: string | null; planHandle?: string | null },
): string | null {
  for (const [key, plan] of Object.entries(config.plans)) {
    if (sub.planHandle && plan.shopify_plan_handles.includes(sub.planHandle)) return key;
  }
  const name = sub.name?.trim().toLowerCase();
  if (name) {
    for (const [key, plan] of Object.entries(config.plans)) {
      if (plan.shopify_plan_names.some((n) => n.toLowerCase() === name)) return key;
    }
  }
  return null;
}

async function recomputeShopPlan(ctx: Ctx, app: LoadedApp, shop: string): Promise<string> {
  const subs = await ctx.db
    .selectFrom('subscriptions')
    .selectAll()
    .where('app_slug', '=', app.config.slug)
    .where('shop_domain', '=', shop)
    .orderBy('updated_at', 'desc')
    .execute();
  const active = subs.find((s) => ACTIVE_STATUSES.has(s.status) && s.plan_key);
  const unknown = subs.find((s) => ACTIVE_STATUSES.has(s.status) && !s.plan_key);
  if (unknown && !active) {
    scoped(app.config.slug, shop).warn(
      { subscription: unknown.name },
      'active subscription does not match any configured plan; using default plan',
    );
  }
  const planKey = active?.plan_key ?? app.config.default_plan;
  const prev = await ctx.db
    .selectFrom('shops')
    .select('plan_key')
    .where('app_slug', '=', app.config.slug)
    .where('shop_domain', '=', shop)
    .executeTakeFirst();
  await ctx.db
    .updateTable('shops')
    .set({ plan_key: planKey, plan_checked_at: ctx.now(), updated_at: ctx.now() })
    .where('app_slug', '=', app.config.slug)
    .where('shop_domain', '=', shop)
    .execute();
  if (prev && prev.plan_key !== planKey) {
    await audit(ctx, {
      app: app.config.slug,
      shop,
      actor: 'api',
      action: 'plan.changed',
      details: { from: prev.plan_key, to: planKey },
    });
  }
  return planKey;
}

/**
 * Read the active subscriptions with the offline token (currentAppInstallation.activeSubscriptions)
 * and cache them. Returns the effective plan key and installation info.
 */
export async function refreshSubscription(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  accessToken?: string,
): Promise<{ planKey: string; shopGid: string; appHandle: string | null }> {
  const token = accessToken ?? (await getAccessToken(ctx, app, shop));
  const data = await adminGraphql<InstallationQueryResult>(ctx, app, shop, token, INSTALLATION_QUERY);
  const slug = app.config.slug;
  const now = ctx.now();
  const seen: string[] = [];
  for (const s of data.currentAppInstallation.activeSubscriptions) {
    seen.push(s.id);
    const planKey = resolvePlanKey(app.config, { name: s.name });
    const row = {
      name: s.name,
      status: s.status,
      plan_key: planKey,
      test: s.test,
      current_period_end: s.currentPeriodEnd ? new Date(s.currentPeriodEnd) : null,
      trial_days: s.trialDays,
      source: 'admin_api',
      raw: JSON.stringify(s),
      updated_at: now,
    };
    await ctx.db
      .insertInto('subscriptions')
      .values({ app_slug: slug, shop_domain: shop, subscription_gid: s.id, plan_handle: null, ...row })
      .onConflict((oc) =>
        oc.columns(['app_slug', 'shop_domain', 'subscription_gid']).doUpdateSet({
          ...row,
          // GraphQL exposes no plan handle: keep a plan resolved earlier from the webhook's
          // plan_handle instead of overwriting it with null.
          plan_key: sql<string | null>`COALESCE(excluded.plan_key, subscriptions.plan_key)`,
          // Merge so the webhook's updated_at (used for ordering) survives a refresh.
          raw: sql`subscriptions.raw || excluded.raw`,
        }),
      )
      .execute();
  }
  // Anything we had as ACTIVE but Shopify no longer lists is not active anymore.
  let q = ctx.db
    .updateTable('subscriptions')
    .set({ status: 'INACTIVE', updated_at: now })
    .where('app_slug', '=', slug)
    .where('shop_domain', '=', shop)
    .where('status', '=', 'ACTIVE');
  if (seen.length) q = q.where('subscription_gid', 'not in', seen);
  await q.execute();
  await ctx.db
    .updateTable('shops')
    .set({ shop_gid: data.shop.id })
    .where('app_slug', '=', slug)
    .where('shop_domain', '=', shop)
    .execute();
  const planKey = await recomputeShopPlan(ctx, app, shop);
  return { planKey, shopGid: data.shop.id, appHandle: data.currentAppInstallation.app.handle };
}

export interface AppSubscriptionWebhook {
  app_subscription?: {
    admin_graphql_api_id?: string;
    name?: string;
    status?: string;
    plan_handle?: string | null;
    updated_at?: string;
    admin_graphql_api_shop_id?: string;
  };
}

/** app_subscriptions/update: upsert from the payload, then recompute the plan. */
export async function applySubscriptionWebhook(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  payload: AppSubscriptionWebhook,
): Promise<string> {
  const s = payload.app_subscription;
  if (!s?.admin_graphql_api_id || !s.status) throw new Error('invalid app_subscriptions/update payload');
  const status = s.status.toUpperCase();
  const slug = app.config.slug;
  const log = scoped(slug, shop);

  // The shop header is not covered by the HMAC: cross-check the signed shop GID.
  const shopRow = await ctx.db
    .selectFrom('shops')
    .select('shop_gid')
    .where('app_slug', '=', slug)
    .where('shop_domain', '=', shop)
    .executeTakeFirst();
  if (s.admin_graphql_api_shop_id && shopRow?.shop_gid && s.admin_graphql_api_shop_id !== shopRow.shop_gid) {
    log.warn({ payload_shop: s.admin_graphql_api_shop_id }, 'subscription webhook shop mismatch; ignored');
    await audit(ctx, {
      app: slug,
      shop,
      actor: 'webhook',
      action: 'subscription.shop_mismatch_ignored',
      details: { payload_shop: s.admin_graphql_api_shop_id },
    });
    return recomputeShopPlan(ctx, app, shop);
  }

  // Ordering: ignore a delivery older than what we already applied for this subscription.
  const existing = await ctx.db
    .selectFrom('subscriptions')
    .select('raw')
    .where('app_slug', '=', slug)
    .where('shop_domain', '=', shop)
    .where('subscription_gid', '=', s.admin_graphql_api_id)
    .executeTakeFirst();
  const prevRaw = (typeof existing?.raw === 'string' ? JSON.parse(existing.raw) : existing?.raw) as
    { updated_at?: string } | undefined;
  if (s.updated_at && prevRaw?.updated_at && Date.parse(s.updated_at) < Date.parse(prevRaw.updated_at)) {
    log.info(
      { incoming: s.updated_at, stored: prevRaw.updated_at },
      'out-of-order subscription webhook ignored',
    );
    return recomputeShopPlan(ctx, app, shop);
  }

  const planKey = resolvePlanKey(app.config, { name: s.name ?? null, planHandle: s.plan_handle ?? null });
  const row = {
    name: s.name ?? '',
    plan_handle: s.plan_handle ?? null,
    status,
    plan_key: planKey,
    source: 'webhook',
    raw: JSON.stringify(s),
    updated_at: ctx.now(),
  };
  await ctx.db
    .insertInto('subscriptions')
    .values({
      app_slug: app.config.slug,
      shop_domain: shop,
      subscription_gid: s.admin_graphql_api_id,
      ...row,
    })
    .onConflict((oc) => oc.columns(['app_slug', 'shop_domain', 'subscription_gid']).doUpdateSet(row))
    .execute();
  await audit(ctx, {
    app: app.config.slug,
    shop,
    actor: 'webhook',
    action: 'subscription.updated',
    details: { status, name: s.name, planKey },
  });
  return recomputeShopPlan(ctx, app, shop);
}
