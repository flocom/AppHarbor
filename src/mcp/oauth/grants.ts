import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { DB } from '../../db/client.js';

/**
 * OAuth 2.1 state of the MCP authorization server, shared by the MCP service (endpoints, bearer
 * verification) and the console (consent page, "AI connectors" page).
 *
 * Every credential is an opaque 256-bit random string with a type prefix; only its SHA-256 is
 * stored. Lifetimes: authorization code 60 s (single use), access token MCP_ACCESS_TOKEN_TTL
 * (default 1 h), refresh token rotated on every use and bounded by the grant's absolute expiry
 * (default 30 days). A replayed authorization code or refresh token revokes the whole grant.
 */

export const SCOPE = 'appharbor';
export const SUPPORTED_SCOPES = [SCOPE, 'offline_access'] as const;
export const CODE_TTL_MS = 60_000;
export const AUTH_REQUEST_TTL_S = 600;

export type TokenKind = 'access' | 'refresh' | 'code';
const PREFIX: Record<TokenKind, string> = { access: 'ahm_at_', refresh: 'ahm_rt_', code: 'ahm_ac_' };

export function newSecret(kind: TokenKind): string {
  return PREFIX[kind] + randomBytes(32).toString('base64url');
}

export function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function isWellFormedSecret(kind: TokenKind, v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length === PREFIX[kind].length + 43 &&
    v.startsWith(PREFIX[kind]) &&
    /^[A-Za-z0-9_-]+$/.test(v.slice(PREFIX[kind].length))
  );
}

/** RFC 7636: code_verifier = 43-128 unreserved characters; S256 only. */
export function isValidVerifier(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(v);
}

export function isValidChallenge(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

// ---- pending authorization requests (MCP /oauth/authorize -> console consent page) ----

export interface AuthRequest {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  state: string | null;
  /** Issuer to put in the redirect (RFC 9207). */
  iss: string;
  created_at: string;
  /** Only loopback redirect URIs registered (any local process could claim them). */
  loopback_only: boolean;
}

const authReqKey = (id: string) => `mcp:authreq:${hashSecret(id)}`;

export function isWellFormedRequestId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
}

export async function saveAuthRequest(redis: Redis, req: AuthRequest): Promise<string> {
  const id = randomBytes(32).toString('base64url');
  await redis.set(authReqKey(id), JSON.stringify(req), 'EX', AUTH_REQUEST_TTL_S);
  return id;
}

export async function peekAuthRequest(redis: Redis, id: string): Promise<AuthRequest | null> {
  if (!isWellFormedRequestId(id)) return null;
  const raw = await redis.get(authReqKey(id));
  return raw ? (JSON.parse(raw) as AuthRequest) : null;
}

/** Single use: the consent decision consumes the request atomically. */
export async function takeAuthRequest(redis: Redis, id: string): Promise<AuthRequest | null> {
  if (!isWellFormedRequestId(id)) return null;
  const raw = await redis.getdel(authReqKey(id));
  return raw ? (JSON.parse(raw) as AuthRequest) : null;
}

export function redirectWith(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

// ---- grants, codes, tokens ----

export interface TokenSettings {
  accessTtlMs: number;
  grantTtlMs: number;
}

/** Consent given: create the grant (inactive until its code is exchanged) and a 60 s code. */
export async function createGrantWithCode(
  db: DB,
  req: AuthRequest,
  userId: string,
  settings: TokenSettings,
  now: Date,
): Promise<{ grantId: string; code: string }> {
  const code = newSecret('code');
  const grantId = await db.transaction().execute(async (trx) => {
    const g = await trx
      .insertInto('mcp_grants')
      .values({
        client_id: req.client_id,
        user_id: userId,
        client_name: req.client_name,
        redirect_uri: req.redirect_uri,
        scope: req.scope,
        resource: req.resource,
        created_at: now,
        expires_at: new Date(now.getTime() + settings.grantTtlMs),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('mcp_auth_codes')
      .values({
        code_hash: hashSecret(code),
        grant_id: g.id,
        client_id: req.client_id,
        redirect_uri: req.redirect_uri,
        code_challenge: req.code_challenge,
        resource: req.resource,
        scope: req.scope,
        created_at: now,
        expires_at: new Date(now.getTime() + CODE_TTL_MS),
      })
      .execute();
    return g.id;
  });
  return { grantId, code };
}

export async function revokeGrant(db: DB, grantId: string, reason: string, now: Date): Promise<boolean> {
  const r = await db
    .updateTable('mcp_grants')
    .set({ revoked_at: now, revoked_reason: reason.slice(0, 60) })
    .where('id', '=', grantId)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  // Tokens are useless once the grant is revoked; delete them anyway.
  await db.deleteFrom('mcp_tokens').where('grant_id', '=', grantId).execute();
  await db
    .updateTable('mcp_approvals')
    .set({ status: 'rejected', decided_at: now, params_encrypted: null })
    .where('grant_id', '=', grantId)
    .where('status', '=', 'pending')
    .execute();
  await db
    .updateTable('mcp_approvals')
    .set({ result_encrypted: null })
    .where('grant_id', '=', grantId)
    .where('result_encrypted', 'is not', null)
    .execute();
  return Number(r.numUpdatedRows) > 0;
}

export interface IssuedTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function issueTokens(
  db: DB,
  grant: { id: string; scope: string; expires_at: Date },
  settings: TokenSettings,
  now: Date,
): Promise<IssuedTokens> {
  const access = newSecret('access');
  const refresh = newSecret('refresh');
  const accessExp = new Date(Math.min(now.getTime() + settings.accessTtlMs, grant.expires_at.getTime()));
  await db
    .insertInto('mcp_tokens')
    .values([
      {
        token_hash: hashSecret(access),
        grant_id: grant.id,
        kind: 'access',
        created_at: now,
        expires_at: accessExp,
      },
      {
        token_hash: hashSecret(refresh),
        grant_id: grant.id,
        kind: 'refresh',
        created_at: now,
        expires_at: grant.expires_at,
      },
    ])
    .execute();
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: Math.max(1, Math.floor((accessExp.getTime() - now.getTime()) / 1000)),
    refresh_token: refresh,
    scope: grant.scope,
  };
}

export class OAuthError extends Error {
  constructor(
    public readonly code:
      | 'invalid_grant'
      | 'invalid_request'
      | 'invalid_client'
      | 'invalid_target'
      | 'unsupported_grant_type'
      | 'invalid_scope',
    public readonly description: string,
  ) {
    super(code);
  }
}

/** Active grant joined with its (enabled) admin; null when revoked, expired or admin disabled. */
async function activeGrant(db: DB, grantId: string, now: Date) {
  return db
    .selectFrom('mcp_grants as g')
    .innerJoin('admin_users as u', 'u.id', 'g.user_id')
    .select([
      'g.id',
      'g.client_id',
      'g.scope',
      'g.resource',
      'g.expires_at',
      'g.activated_at',
      'g.client_name',
      'u.email',
      'u.id as user_id',
    ])
    .where('g.id', '=', grantId)
    .where('g.revoked_at', 'is', null)
    .where('g.expires_at', '>', now)
    .where('u.disabled_at', 'is', null)
    .executeTakeFirst();
}

export async function exchangeCode(
  db: DB,
  input: {
    code: string;
    client_id: string;
    redirect_uri: string | undefined;
    code_verifier: string;
    resource: string;
  },
  settings: TokenSettings,
  now: Date,
): Promise<IssuedTokens> {
  if (!isWellFormedSecret('code', input.code))
    throw new OAuthError('invalid_grant', 'invalid authorization code');
  const codeHash = hashSecret(input.code);
  const row = await db
    .updateTable('mcp_auth_codes')
    .set({ used_at: now })
    .where('code_hash', '=', codeHash)
    .where('used_at', 'is', null)
    .returningAll()
    .executeTakeFirst();
  if (!row) {
    // A second presentation of a code: whoever holds it may be an attacker, kill the grant.
    const used = await db
      .selectFrom('mcp_auth_codes')
      .select('grant_id')
      .where('code_hash', '=', codeHash)
      .executeTakeFirst();
    if (used) await revokeGrant(db, used.grant_id, 'code_reuse', now);
    throw new OAuthError('invalid_grant', 'invalid authorization code');
  }
  const burn = async (why: string) => {
    await revokeGrant(db, row.grant_id, 'code_exchange_failed', now);
    throw new OAuthError(
      why === 'resource' ? 'invalid_target' : 'invalid_grant',
      `authorization code ${why} mismatch`,
    );
  };
  if (row.expires_at <= now) await burn('expired');
  if (row.client_id !== input.client_id) await burn('client');
  // redirect_uri is required when it was part of the authorization request (it always is here).
  if (input.redirect_uri !== row.redirect_uri) await burn('redirect_uri');
  if (!isValidVerifier(input.code_verifier) || !verifyPkce(input.code_verifier, row.code_challenge))
    await burn('code_verifier');
  if (input.resource !== row.resource) await burn('resource');
  const grant = await activeGrant(db, row.grant_id, now);
  if (!grant || grant.activated_at) throw new OAuthError('invalid_grant', 'grant is no longer valid');
  await db
    .updateTable('mcp_grants')
    .set({ activated_at: now, last_used_at: now })
    .where('id', '=', grant.id)
    .execute();
  await db.updateTable('mcp_clients').set({ last_used_at: now }).where('id', '=', grant.client_id).execute();
  return issueTokens(db, grant, settings, now);
}

export async function refreshTokens(
  db: DB,
  input: { refresh_token: string; client_id: string; resource: string | undefined },
  settings: TokenSettings,
  now: Date,
): Promise<IssuedTokens> {
  if (!isWellFormedSecret('refresh', input.refresh_token))
    throw new OAuthError('invalid_grant', 'invalid refresh token');
  const hash = hashSecret(input.refresh_token);
  const row = await db
    .updateTable('mcp_tokens')
    .set({ used_at: now })
    .where('token_hash', '=', hash)
    .where('kind', '=', 'refresh')
    .where('used_at', 'is', null)
    .returning(['grant_id', 'expires_at'])
    .executeTakeFirst();
  if (!row) {
    // Rotated refresh tokens are kept (used_at set) precisely to detect replays.
    const used = await db
      .selectFrom('mcp_tokens')
      .select('grant_id')
      .where('token_hash', '=', hash)
      .where('kind', '=', 'refresh')
      .executeTakeFirst();
    if (used) await revokeGrant(db, used.grant_id, 'refresh_token_reuse', now);
    throw new OAuthError('invalid_grant', 'invalid refresh token');
  }
  if (row.expires_at <= now) throw new OAuthError('invalid_grant', 'refresh token expired');
  const grant = await activeGrant(db, row.grant_id, now);
  if (!grant || !grant.activated_at) throw new OAuthError('invalid_grant', 'grant is no longer valid');
  if (grant.client_id !== input.client_id) {
    await revokeGrant(db, grant.id, 'refresh_client_mismatch', now);
    throw new OAuthError('invalid_grant', 'invalid refresh token');
  }
  if (input.resource !== undefined && input.resource !== grant.resource)
    throw new OAuthError('invalid_target', 'resource mismatch');
  // Expired access tokens of the grant are no longer needed.
  await db
    .deleteFrom('mcp_tokens')
    .where('grant_id', '=', grant.id)
    .where('kind', '=', 'access')
    .where('expires_at', '<=', now)
    .execute();
  await db.updateTable('mcp_grants').set({ last_used_at: now }).where('id', '=', grant.id).execute();
  return issueTokens(db, grant, settings, now);
}

export interface Principal {
  grantId: string;
  clientId: string;
  clientName: string;
  userId: string;
  email: string;
  scope: string;
  resource: string;
  tokenExpiresAt: Date;
}

/** Bearer verification for /mcp: token known, unexpired, grant active, admin enabled, audience ours. */
export async function verifyAccessToken(
  db: DB,
  token: string,
  resource: string,
  now: Date,
): Promise<Principal | null> {
  if (!isWellFormedSecret('access', token)) return null;
  const row = await db
    .selectFrom('mcp_tokens as t')
    .innerJoin('mcp_grants as g', 'g.id', 't.grant_id')
    .innerJoin('admin_users as u', 'u.id', 'g.user_id')
    .select([
      't.expires_at',
      'g.id as grant_id',
      'g.client_id',
      'g.client_name',
      'g.scope',
      'g.resource',
      'g.last_used_at',
      'u.id as user_id',
      'u.email',
    ])
    .where('t.token_hash', '=', hashSecret(token))
    .where('t.kind', '=', 'access')
    .where('t.expires_at', '>', now)
    .where('g.revoked_at', 'is', null)
    .where('g.activated_at', 'is not', null)
    .where('g.expires_at', '>', now)
    .where('u.disabled_at', 'is', null)
    .executeTakeFirst();
  if (!row || row.resource !== resource) return null;
  if (!row.last_used_at || now.getTime() - row.last_used_at.getTime() > 60_000)
    await db.updateTable('mcp_grants').set({ last_used_at: now }).where('id', '=', row.grant_id).execute();
  return {
    grantId: row.grant_id,
    clientId: row.client_id,
    clientName: row.client_name,
    userId: row.user_id,
    email: row.email,
    scope: row.scope,
    resource: row.resource,
    tokenExpiresAt: row.expires_at,
  };
}

/** RFC 7009: revoking a refresh token revokes the grant; an access token only itself. */
export async function revokeToken(db: DB, token: string, clientId: string, now: Date): Promise<void> {
  const kind = isWellFormedSecret('refresh', token)
    ? 'refresh'
    : isWellFormedSecret('access', token)
      ? 'access'
      : null;
  if (!kind) return;
  const row = await db
    .selectFrom('mcp_tokens as t')
    .innerJoin('mcp_grants as g', 'g.id', 't.grant_id')
    .select(['t.grant_id', 'g.client_id'])
    .where('t.token_hash', '=', hashSecret(token))
    .executeTakeFirst();
  if (!row || row.client_id !== clientId) return;
  if (kind === 'refresh') await revokeGrant(db, row.grant_id, 'revoked_by_client', now);
  else await db.deleteFrom('mcp_tokens').where('token_hash', '=', hashSecret(token)).execute();
}

/** Housekeeping: expired tokens/codes, grants never activated, unused registered clients. */
export async function sweepOAuth(db: DB, now: Date): Promise<void> {
  await db.deleteFrom('mcp_tokens').where('expires_at', '<=', now).execute();
  await db
    .deleteFrom('mcp_auth_codes')
    .where('expires_at', '<=', new Date(now.getTime() - 3600_000))
    .execute();
  await db
    .deleteFrom('mcp_grants')
    .where('activated_at', 'is', null)
    .where('created_at', '<=', new Date(now.getTime() - 3600_000))
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('mcp_approvals')
            .select('id')
            .whereRef('mcp_approvals.grant_id', '=', 'mcp_grants.id'),
        ),
      ),
    )
    .execute();
  // Clients registered more than a day ago that never obtained a grant.
  await db
    .deleteFrom('mcp_clients')
    .where('created_at', '<=', new Date(now.getTime() - 86_400_000))
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom('mcp_grants').select('id').whereRef('mcp_grants.client_id', '=', 'mcp_clients.id'),
        ),
      ),
    )
    .execute();
}

/** "AI connectors" page. */
export async function listGrants(db: DB, now: Date) {
  const rows = await db
    .selectFrom('mcp_grants as g')
    .innerJoin('admin_users as u', 'u.id', 'g.user_id')
    .select([
      'g.id',
      'g.client_id',
      'g.client_name',
      'g.redirect_uri',
      'g.scope',
      'g.created_at',
      'g.activated_at',
      'g.last_used_at',
      'g.expires_at',
      'g.revoked_at',
      'g.revoked_reason',
      'u.email',
      'u.id as user_id',
    ])
    .where('g.activated_at', 'is not', null)
    .orderBy('g.created_at', 'desc')
    .limit(200)
    .execute();
  return rows.map((g) => ({
    ...g,
    redirect_host: safeHost(g.redirect_uri),
    active: !g.revoked_at && g.expires_at > now,
  }));
}

export function safeHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return '?';
  }
}
