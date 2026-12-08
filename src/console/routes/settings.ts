import { Hono } from 'hono';
import { z } from 'zod';
import { decrypt, encrypt } from '../../lib/crypto.js';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { audit, body, fail, actorOf } from '../lib/http.js';
import type { RepoSummary, TokenInfo } from '../lib/github.js';
import { githubTokenSchema } from '../lib/validation.js';

/**
 * platform_settings:
 *   github_token       the read-only token, AAD "setting:github_token" (never returned)
 *   github_token_meta  last inspection result (login, expiry, ...), AAD "setting:github_token_meta"
 */
export const GITHUB_TOKEN_KEY = 'github_token';
export const GITHUB_META_KEY = 'github_token_meta';
const aad = (key: string) => `setting:${key}`;

export async function getSetting(ctx: ConsoleCtx, key: string): Promise<string | null> {
  const row = await ctx.db
    .selectFrom('platform_settings')
    .select('value_encrypted')
    .where('key', '=', key)
    .executeTakeFirst();
  return row ? decrypt(ctx.ring, row.value_encrypted, aad(key)) : null;
}

export async function putSetting(ctx: ConsoleCtx, key: string, value: string, by: string): Promise<void> {
  const value_encrypted = encrypt(ctx.ring, value, aad(key));
  const now = ctx.now();
  await ctx.db
    .insertInto('platform_settings')
    .values({ key, value_encrypted, updated_by: by, updated_at: now })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value_encrypted, updated_by: by, updated_at: now }))
    .execute();
}

export async function githubStatus(ctx: ConsoleCtx) {
  const row = await ctx.db
    .selectFrom('platform_settings')
    .select(['updated_at', 'updated_by'])
    .where('key', '=', GITHUB_TOKEN_KEY)
    .executeTakeFirst();
  if (!row) return { configured: false as const, valid: null, login: null, expiresAt: null };
  let meta: TokenInfo | null;
  try {
    const raw = await getSetting(ctx, GITHUB_META_KEY);
    meta = raw ? (JSON.parse(raw) as TokenInfo) : null;
  } catch {
    meta = null;
  }
  return {
    configured: true as const,
    valid: meta ? meta.valid : null,
    login: meta?.login ?? null,
    expiresAt: meta?.expiresAt ?? null,
    tokenType: meta?.tokenType ?? null,
    scopes: meta?.scopes ?? null,
    repoCount: meta?.repoCount ?? null,
    checkedAt: meta?.checkedAt ?? null,
    error: meta?.error ?? null,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

let repoCache: { at: number; repos: RepoSummary[] } | null = null;

export function settingsRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);

  r.get('/github', async (c) => c.json(await githubStatus(ctx)));

  /** Set / replace the token (step-up). Validated against GitHub before being stored. */
  r.put('/github', stepUp, async (c) => {
    const { token } = await body(c, z.object({ token: githubTokenSchema }));
    const info = await ctx.github.inspectToken(token, ctx.now());
    if (!info.valid) {
      await audit(ctx, c, 'settings.github_token_rejected', { reason: info.error });
      fail(422, 'github_token_invalid', { reason: info.error });
    }
    await putSetting(ctx, GITHUB_TOKEN_KEY, token, actorOf(c));
    await putSetting(ctx, GITHUB_META_KEY, JSON.stringify(info), actorOf(c));
    repoCache = null;
    await audit(ctx, c, 'settings.github_token_set', {
      login: info.login,
      token_type: info.tokenType,
      expires_at: info.expiresAt,
    });
    return c.json({ ok: true, ...info });
  });

  /** Re-check the stored token (e.g. after rotating it on GitHub). */
  r.post('/github/check', async (c) => {
    const token = await getSetting(ctx, GITHUB_TOKEN_KEY);
    if (!token) fail(409, 'github_token_missing');
    const info = await ctx.github.inspectToken(token, ctx.now());
    await putSetting(ctx, GITHUB_META_KEY, JSON.stringify(info), actorOf(c));
    await audit(ctx, c, 'settings.github_token_checked', { valid: info.valid, reason: info.error });
    return c.json(info);
  });

  r.delete('/github', stepUp, async (c) => {
    await ctx.db
      .deleteFrom('platform_settings')
      .where('key', 'in', [GITHUB_TOKEN_KEY, GITHUB_META_KEY])
      .execute();
    repoCache = null;
    await audit(ctx, c, 'settings.github_token_removed');
    return c.json({ ok: true });
  });

  /** Repository picker. Server-side call; the token is never sent to the browser. */
  r.get('/github/repos', async (c) => {
    const nowMs = ctx.now().getTime();
    if (repoCache && nowMs - repoCache.at < 60_000) return c.json(repoCache.repos);
    const token = await getSetting(ctx, GITHUB_TOKEN_KEY);
    if (!token) fail(409, 'github_token_missing');
    try {
      const repos = await ctx.github.listRepos(token);
      repoCache = { at: nowMs, repos };
      return c.json(repos);
    } catch (e) {
      c.get('log').warn({ err: (e as Error).message }, 'github repo listing failed');
      fail(502, 'github_unavailable');
    }
  });

  return r;
}

export function resetRepoCacheForTests() {
  repoCache = null;
}
