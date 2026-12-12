import { decrypt, encrypt } from '../../lib/crypto.js';
import { auditAs, type Actor, type ServiceCtx } from '../lib/actor.js';
import type { RepoSummary, TokenInfo } from '../lib/github.js';
import { fail } from '../lib/http.js';

/**
 * platform_settings:
 *   github_token       the read-only token, AAD "setting:github_token" (never returned)
 *   github_token_meta  last inspection result (login, expiry, ...), AAD "setting:github_token_meta"
 * Shared by the console routes, the MCP tools and the MCP approvals.
 */
export const GITHUB_TOKEN_KEY = 'github_token';
export const GITHUB_META_KEY = 'github_token_meta';
const aad = (key: string) => `setting:${key}`;

export async function getSetting(ctx: Pick<ServiceCtx, 'db' | 'ring'>, key: string): Promise<string | null> {
  const row = await ctx.db
    .selectFrom('platform_settings')
    .select('value_encrypted')
    .where('key', '=', key)
    .executeTakeFirst();
  return row ? decrypt(ctx.ring, row.value_encrypted, aad(key)) : null;
}

export async function putSetting(
  ctx: Pick<ServiceCtx, 'db' | 'ring' | 'now'>,
  key: string,
  value: string,
  by: string,
): Promise<void> {
  const value_encrypted = encrypt(ctx.ring, value, aad(key));
  const now = ctx.now();
  await ctx.db
    .insertInto('platform_settings')
    .values({ key, value_encrypted, updated_by: by, updated_at: now })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value_encrypted, updated_by: by, updated_at: now }))
    .execute();
}

export async function githubStatus(ctx: Pick<ServiceCtx, 'db' | 'ring'>) {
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

export function resetRepoCacheForTests() {
  repoCache = null;
}

/** Set / replace the token, validated against GitHub first. Callers proved a fresh passkey assertion. */
export async function setGithubToken(ctx: ServiceCtx, who: Actor, token: string) {
  const info = await ctx.github.inspectToken(token, ctx.now());
  if (!info.valid) {
    await auditAs(ctx, who, 'settings.github_token_rejected', { reason: info.error });
    fail(422, 'github_token_invalid', { reason: info.error });
  }
  await putSetting(ctx, GITHUB_TOKEN_KEY, token, who.actor);
  await putSetting(ctx, GITHUB_META_KEY, JSON.stringify(info), who.actor);
  repoCache = null;
  await auditAs(ctx, who, 'settings.github_token_set', {
    login: info.login,
    token_type: info.tokenType,
    expires_at: info.expiresAt,
  });
  return { ok: true as const, ...info };
}

/** Re-check the stored token (e.g. after rotating it on GitHub). */
export async function checkGithubToken(ctx: ServiceCtx, who: Actor) {
  const token = await getSetting(ctx, GITHUB_TOKEN_KEY);
  if (!token) fail(409, 'github_token_missing');
  const info = await ctx.github.inspectToken(token, ctx.now());
  await putSetting(ctx, GITHUB_META_KEY, JSON.stringify(info), who.actor);
  await auditAs(ctx, who, 'settings.github_token_checked', { valid: info.valid, reason: info.error });
  return info;
}

/** Callers proved a fresh passkey assertion. */
export async function deleteGithubToken(ctx: ServiceCtx, who: Actor) {
  await ctx.db
    .deleteFrom('platform_settings')
    .where('key', 'in', [GITHUB_TOKEN_KEY, GITHUB_META_KEY])
    .execute();
  repoCache = null;
  await auditAs(ctx, who, 'settings.github_token_removed');
  return { ok: true as const };
}

/** Repository picker. Server-side call; the token is never returned. */
export async function listGithubRepos(ctx: ServiceCtx, who: Pick<Actor, 'log'>) {
  const nowMs = ctx.now().getTime();
  if (repoCache && nowMs - repoCache.at < 60_000) return repoCache.repos;
  const token = await getSetting(ctx, GITHUB_TOKEN_KEY);
  if (!token) fail(409, 'github_token_missing');
  try {
    const repos = await ctx.github.listRepos(token);
    repoCache = { at: nowMs, repos };
    return repos;
  } catch (e) {
    who.log.warn({ err: (e as Error).message }, 'github repo listing failed');
    fail(502, 'github_unavailable');
  }
}
