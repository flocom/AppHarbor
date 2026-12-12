import { randomBytes } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { hitRateLimit } from '../../lib/rate-limit.js';
import type { McpCtx, McpHonoEnv } from '../context.js';
import { isLoopbackRedirect } from '../env.js';
import {
  OAuthError,
  SCOPE,
  SUPPORTED_SCOPES,
  exchangeCode,
  isValidChallenge,
  redirectWith,
  refreshTokens,
  revokeToken,
  saveAuthRequest,
  type TokenSettings,
} from './grants.js';

/**
 * OAuth 2.1 authorization server endpoints of the MCP service, all under the /mcp prefix of the
 * console's host (issuer https://CONSOLE_HOSTNAME/mcp, an RFC 8414 path issuer):
 *   /.well-known/oauth-protected-resource/mcp    RFC 9728 protected resource metadata
 *   /.well-known/oauth-authorization-server/mcp  RFC 8414 authorization server metadata (path insertion)
 *   POST /mcp/oauth/register                     RFC 7591 dynamic client registration (public clients)
 *   GET  /mcp/oauth/authorize                    validates, then hands over to the console consent page
 *   POST /mcp/oauth/token                        authorization_code (PKCE S256) and refresh_token
 *   POST /mcp/oauth/revoke                       RFC 7009
 * The root forms (/.well-known/oauth-*) and the OpenID Connect discovery documents are not served:
 * the root ones would be console paths (behind Cloudflare Access), and clients (the MCP spec, the
 * official SDK) try the path-inserted RFC 8414 / RFC 9728 forms first, which succeed.
 * The consent itself happens in the console (/oauth/authorize, behind Cloudflare Access + passkey),
 * never here.
 */

export function tokenSettings(ctx: McpCtx): TokenSettings {
  return {
    accessTtlMs: ctx.env.MCP_ACCESS_TOKEN_TTL * 1000,
    grantTtlMs: ctx.env.MCP_GRANT_TTL_DAYS * 86_400_000,
  };
}

export const prmPath = '/.well-known/oauth-protected-resource/mcp';
export const asmPath = '/.well-known/oauth-authorization-server/mcp';

export function protectedResourceMetadata(ctx: McpCtx) {
  return {
    resource: ctx.env.resource,
    authorization_servers: [ctx.env.issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'AppHarbor',
    resource_documentation: 'https://github.com/flocom/AppHarbor#control-from-claudeai-mcp',
  };
}

export function authorizationServerMetadata(ctx: McpCtx) {
  const i = ctx.env.issuer;
  return {
    issuer: i,
    authorization_endpoint: `${i}/oauth/authorize`,
    token_endpoint: `${i}/oauth/token`,
    registration_endpoint: `${i}/oauth/register`,
    revocation_endpoint: `${i}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SUPPORTED_SCOPES],
    authorization_response_iss_parameter_supported: true,
  };
}

const noStore = { 'cache-control': 'no-store', pragma: 'no-cache' };

function oauthError(
  c: Context<McpHonoEnv>,
  status: 400 | 401 | 429 | 503,
  error: string,
  description: string,
) {
  return c.json({ error, error_description: description }, status, noStore);
}

async function rateLimited(ctx: McpCtx, c: Context<McpHonoEnv>, bucket: string): Promise<Response | null> {
  const rl = await hitRateLimit(
    ctx.redis,
    `mcp-${bucket}`,
    c.get('ip'),
    ctx.env.MCP_OAUTH_RATE_LIMIT_PER_MINUTE,
  );
  if (rl.allowed) return null;
  c.header('retry-after', String(rl.retryAfter));
  return oauthError(c, 429, 'rate_limited', 'too many requests');
}

/** Exact match against the allow-list; loopback (any port, RFC 8252) only outside production. */
export function isAllowedRedirect(ctx: McpCtx, uri: string): boolean {
  if (ctx.env.MCP_ALLOWED_REDIRECT_URIS.includes(uri)) return true;
  if (!ctx.env.allowLoopback || !isLoopbackRedirect(uri)) return false;
  try {
    const u = new URL(uri);
    return !u.hash && !u.username && !u.password && u.toString() === uri;
  } catch {
    return false;
  }
}

/** Registered URI matches the presented one exactly; loopback ones ignoring the port (RFC 8252 7.3). */
export function redirectMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  if (!isLoopbackRedirect(registered) || !isLoopbackRedirect(presented)) return false;
  const a = new URL(registered);
  const b = new URL(presented);
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

function cleanName(v: unknown): string {
  if (typeof v !== 'string') return 'MCP client';
  // Display text only: printable characters, collapsed whitespace, bounded.
  const s = v
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  return s || 'MCP client';
}

const shortText = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : null);

/** Normalize a resource indicator (lowercase scheme/host, no trailing slash) for comparison. */
export function normalizeResource(v: string): string | null {
  try {
    const u = new URL(v);
    if (u.hash) return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return null;
  }
}

export function oauthRoutes(ctx: McpCtx) {
  const r = new Hono<McpHonoEnv>();

  const prm = (c: Context<McpHonoEnv>) =>
    c.json(protectedResourceMetadata(ctx), 200, { 'cache-control': 'max-age=300' });
  r.get(prmPath, prm);
  r.get(asmPath, (c) => c.json(authorizationServerMetadata(ctx), 200, { 'cache-control': 'max-age=300' }));

  // ---- RFC 7591 dynamic client registration ----
  r.post('/mcp/oauth/register', async (c) => {
    const limited = await rateLimited(ctx, c, 'register');
    if (limited) return limited;
    let body: Record<string, unknown>;
    try {
      const raw: unknown = await c.req.json();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
      body = raw as Record<string, unknown>;
    } catch {
      return oauthError(c, 400, 'invalid_client_metadata', 'body must be a JSON object');
    }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || uris.some((u) => typeof u !== 'string'))
      return oauthError(c, 400, 'invalid_redirect_uri', 'redirect_uris: 1 to 5 URIs required');
    const bad = (uris as string[]).find((u) => !isAllowedRedirect(ctx, u));
    if (bad !== undefined)
      return oauthError(
        c,
        400,
        'invalid_redirect_uri',
        'redirect URI not allowed on this server (MCP_ALLOWED_REDIRECT_URIS)',
      );
    const method = body.token_endpoint_auth_method ?? 'none';
    if (method !== 'none')
      return oauthError(
        c,
        400,
        'invalid_client_metadata',
        'only public clients (token_endpoint_auth_method "none") are supported',
      );
    const grantTypes = (body.grant_types ?? ['authorization_code', 'refresh_token']) as unknown;
    if (
      !Array.isArray(grantTypes) ||
      grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')
    )
      return oauthError(
        c,
        400,
        'invalid_client_metadata',
        'grant_types: authorization_code and refresh_token only',
      );
    const responseTypes = (body.response_types ?? ['code']) as unknown;
    if (!Array.isArray(responseTypes) || responseTypes.some((t) => t !== 'code'))
      return oauthError(c, 400, 'invalid_client_metadata', 'response_types: code only');

    // Bounded table: drop registrations that never led to a grant before refusing new ones.
    const count = async () =>
      Number(
        (
          await ctx.db
            .selectFrom('mcp_clients')
            .select((eb) => eb.fn.countAll<number>().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      );
    if ((await count()) >= ctx.env.MCP_MAX_CLIENTS) {
      await ctx.db
        .deleteFrom('mcp_clients')
        .where('created_at', '<=', new Date(ctx.now().getTime() - 600_000))
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('mcp_grants')
                .select('id')
                .whereRef('mcp_grants.client_id', '=', 'mcp_clients.id'),
            ),
          ),
        )
        .execute();
      if ((await count()) >= ctx.env.MCP_MAX_CLIENTS) {
        c.get('log').warn(
          { max: ctx.env.MCP_MAX_CLIENTS },
          'mcp client registration refused: too many clients',
        );
        return oauthError(c, 503, 'temporarily_unavailable', 'too many registered clients');
      }
    }
    const id = `mcpc_${randomBytes(24).toString('base64url')}`;
    const name = cleanName(body.client_name);
    const now = ctx.now();
    await ctx.db
      .insertInto('mcp_clients')
      .values({
        id,
        client_name: name,
        redirect_uris: uris as string[],
        software_id: shortText(body.software_id, 200),
        software_version: shortText(body.software_version, 100),
        created_at: now,
        created_ip: c.get('ip'),
      })
      .execute();
    c.get('log').info({ client_id: id, client_name: name }, 'mcp client registered');
    return c.json(
      {
        client_id: id,
        client_id_issued_at: Math.floor(now.getTime() / 1000),
        client_name: name,
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: SCOPE,
      },
      201,
      noStore,
    );
  });

  // ---- authorization endpoint: validate, then hand over to the console consent page ----
  r.get('/mcp/oauth/authorize', async (c) => {
    const limited = await rateLimited(ctx, c, 'authorize');
    if (limited) return limited;
    const q = c.req.query();
    const page = (status: 400, message: string) =>
      c.text(`Authorization request refused: ${message}`, status, {
        ...noStore,
        'content-type': 'text/plain; charset=utf-8',
      });
    // RFC 6749 3.1: a parameter must not be repeated (never guess which redirect_uri was meant).
    if (Object.values(c.req.queries()).some((v) => (v?.length ?? 0) > 1))
      return page(400, 'repeated parameter');
    const clientId = q.client_id ?? '';
    if (!/^mcpc_[A-Za-z0-9_-]{22,64}$/.test(clientId)) return page(400, 'unknown client');
    const client = await ctx.db
      .selectFrom('mcp_clients')
      .selectAll()
      .where('id', '=', clientId)
      .executeTakeFirst();
    if (!client) return page(400, 'unknown client');
    // The redirect URI is validated before anything is sent to it (no open redirect).
    let redirectUri: string | undefined = q.redirect_uri;
    if (redirectUri === undefined) {
      if (client.redirect_uris.length !== 1) return page(400, 'redirect_uri required');
      redirectUri = client.redirect_uris[0]!;
    }
    if (
      !client.redirect_uris.some((u) => redirectMatches(u, redirectUri!)) ||
      !isAllowedRedirect(ctx, redirectUri)
    )
      return page(400, 'redirect_uri does not match the registered one');
    const state = q.state ?? null;
    if (state !== null && state.length > 1024) return page(400, 'state too long');
    const back = (error: string, description: string) =>
      c.redirect(
        redirectWith(redirectUri, { error, error_description: description, state, iss: ctx.env.issuer }),
        302,
      );
    if (q.response_type !== 'code') return back('unsupported_response_type', 'response_type must be code');
    if (q.code_challenge_method !== 'S256')
      return back('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    if (!isValidChallenge(q.code_challenge)) return back('invalid_request', 'invalid code_challenge');
    const scopes = (q.scope ?? SCOPE).split(' ').filter(Boolean);
    if (scopes.some((s) => !(SUPPORTED_SCOPES as readonly string[]).includes(s)))
      return back('invalid_scope', 'unknown scope');
    const scope = SCOPE;
    if (q.resource !== undefined && normalizeResource(q.resource) !== ctx.env.resource)
      return back('invalid_target', `resource must be ${ctx.env.resource}`);
    const loopbackOnly = client.redirect_uris.every((u) => isLoopbackRedirect(u));
    const id = await saveAuthRequest(ctx.redis, {
      client_id: client.id,
      client_name: client.client_name,
      redirect_uri: redirectUri,
      code_challenge: q.code_challenge,
      scope,
      resource: ctx.env.resource,
      state,
      iss: ctx.env.issuer,
      created_at: ctx.now().toISOString(),
      loopback_only: loopbackOnly,
    });
    return c.redirect(`${ctx.env.consoleOrigin}/oauth/authorize?request=${id}`, 302);
  });

  // ---- token endpoint ----
  r.post('/mcp/oauth/token', async (c) => {
    const limited = await rateLimited(ctx, c, 'token');
    if (limited) return limited;
    const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded')
      return oauthError(c, 400, 'invalid_request', 'Content-Type must be application/x-www-form-urlencoded');
    let form: Record<string, string>;
    try {
      const raw = await c.req.parseBody({ all: false });
      form = Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string')) as Record<
        string,
        string
      >;
    } catch {
      return oauthError(c, 400, 'invalid_request', 'malformed body');
    }
    if (c.req.header('authorization'))
      return oauthError(c, 401, 'invalid_client', 'public clients only: no client authentication');
    const clientId = form.client_id ?? '';
    const client = /^mcpc_[A-Za-z0-9_-]{22,64}$/.test(clientId)
      ? await ctx.db.selectFrom('mcp_clients').select('id').where('id', '=', clientId).executeTakeFirst()
      : undefined;
    if (!client) return oauthError(c, 401, 'invalid_client', 'unknown client');
    let resource: string | undefined;
    if (form.resource !== undefined) {
      const n = normalizeResource(form.resource);
      if (n !== ctx.env.resource)
        return oauthError(c, 400, 'invalid_target', `resource must be ${ctx.env.resource}`);
      resource = n;
    }
    try {
      const now = ctx.now();
      let tokens;
      if (form.grant_type === 'authorization_code') {
        tokens = await exchangeCode(
          ctx.db,
          {
            code: form.code ?? '',
            client_id: clientId,
            redirect_uri: form.redirect_uri,
            code_verifier: form.code_verifier ?? '',
            resource: resource ?? ctx.env.resource,
          },
          tokenSettings(ctx),
          now,
        );
      } else if (form.grant_type === 'refresh_token') {
        tokens = await refreshTokens(
          ctx.db,
          { refresh_token: form.refresh_token ?? '', client_id: clientId, resource },
          tokenSettings(ctx),
          now,
        );
      } else {
        return oauthError(c, 400, 'unsupported_grant_type', 'authorization_code or refresh_token');
      }
      return c.json(tokens, 200, noStore);
    } catch (e) {
      if (e instanceof OAuthError) {
        c.get('log').warn(
          { error: e.code, reason: e.description, client_id: clientId },
          'mcp token request refused',
        );
        return oauthError(c, e.code === 'invalid_client' ? 401 : 400, e.code, e.description);
      }
      throw e;
    }
  });

  // ---- RFC 7009 revocation (always 200, whatever the token) ----
  r.post('/mcp/oauth/revoke', async (c) => {
    const limited = await rateLimited(ctx, c, 'token');
    if (limited) return limited;
    let form: Record<string, unknown>;
    try {
      form = await c.req.parseBody({ all: false });
    } catch {
      return oauthError(c, 400, 'invalid_request', 'malformed body');
    }
    const token = typeof form.token === 'string' ? form.token : '';
    const clientId = typeof form.client_id === 'string' ? form.client_id : '';
    if (!token) return oauthError(c, 400, 'invalid_request', 'token required');
    await revokeToken(ctx.db, token, clientId, ctx.now());
    return c.body(null, 200, noStore);
  });

  return r;
}
