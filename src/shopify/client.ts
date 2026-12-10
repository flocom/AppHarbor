import type { Ctx } from '../context.js';
import type { LoadedApp } from '../config/app-schema.js';

export class ShopifyHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: string,
  ) {
    super(message);
  }
}

export function shopBaseUrl(ctx: Ctx, shop: string): string {
  return ctx.env.SHOPIFY_API_BASE_OVERRIDE
    ? `${ctx.env.SHOPIFY_API_BASE_OVERRIDE}/${shop}`
    : `https://${shop}`;
}

export interface TokenResponse {
  access_token: string;
  scope: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
}

async function postToken(ctx: Ctx, shop: string, form: Record<string, string>): Promise<TokenResponse> {
  const res = await ctx.fetch(`${shopBaseUrl(ctx, shop)}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok)
    throw new ShopifyHttpError(`token endpoint returned ${res.status}`, res.status, text.slice(0, 500));
  const json = JSON.parse(text) as TokenResponse;
  if (!json.access_token) throw new ShopifyHttpError('token endpoint returned no access_token', 502);
  return json;
}

/**
 * Token exchange: ID token -> EXPIRING offline access token (+ refresh token).
 * shopify.dev: new public apps created on/after 2026-04-01 must use expiring offline tokens.
 */
export function exchangeToken(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  idToken: string,
): Promise<TokenResponse> {
  return postToken(ctx, shop, {
    client_id: app.config.client_id,
    client_secret: app.secret,
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: idToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    requested_token_type: 'urn:shopify:params:oauth:token-type:offline-access-token',
    expiring: '1',
  });
}

/** Refresh rotation: returns a NEW access token and a NEW refresh token (the old one is retired). */
export function refreshToken(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  refresh: string,
): Promise<TokenResponse> {
  return postToken(ctx, shop, {
    client_id: app.config.client_id,
    client_secret: app.secret,
    grant_type: 'refresh_token',
    refresh_token: refresh,
  });
}

export interface GraphqlResult<T> {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
}

/**
 * Admin GraphQL call with retry on throttling / transient errors. All attempts share one overall
 * deadline (default 30 s) so a slow Shopify never holds a merchant request for minutes.
 */
export async function adminGraphql<T>(
  ctx: Ctx,
  app: LoadedApp,
  shop: string,
  accessToken: string,
  query: string,
  variables: Record<string, unknown> = {},
  opts: { deadlineMs?: number } = {},
): Promise<T> {
  const url = `${shopBaseUrl(ctx, shop)}/admin/api/${app.config.api_version}/graphql.json`;
  const deadline = Date.now() + (opts.deadlineMs ?? 30_000);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
    const remaining = deadline - Date.now();
    if (remaining < 500) break;
    let res: Response;
    try {
      res = await ctx.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': accessToken },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(Math.min(20_000, remaining)),
      });
    } catch (e) {
      lastErr = e;
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      lastErr = new ShopifyHttpError(`Admin API ${res.status}`, res.status);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new ShopifyHttpError(`Admin API ${res.status}`, res.status, text.slice(0, 500));
    const json = JSON.parse(text) as GraphqlResult<T>;
    if (json.errors?.some((e) => e.extensions?.code === 'THROTTLED')) {
      lastErr = new ShopifyHttpError('Admin API throttled', 429);
      continue;
    }
    if (json.errors?.length)
      throw new ShopifyHttpError(`GraphQL errors: ${json.errors.map((e) => e.message).join('; ')}`, 200);
    return json.data as T;
  }
  throw lastErr instanceof Error ? lastErr : new Error('Admin API request failed');
}
