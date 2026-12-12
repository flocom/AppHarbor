import { Hono } from 'hono';
import { z } from 'zod';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { actorFromRequest, audit, body, fail, UUID_RE, type C } from '../lib/http.js';
import { authenticationOptions, verifyAuthentication } from '../lib/webauthn.js';
import { clearFailures } from '../lib/store.js';
import * as approvals from '../services/approvals.js';
import {
  createGrantWithCode,
  isWellFormedRequestId,
  listGrants,
  peekAuthRequest,
  redirectWith,
  revokeGrant,
  safeHost,
  takeAuthRequest,
} from '../../mcp/oauth/grants.js';
import { credentialJson, failed, loginGuard, passkeysOf } from './auth.js';
import { enrollmentLink } from './account.js';

/**
 * Console side of the MCP integration (all behind Cloudflare Access + passkey session):
 *   /api/oauth/requests/:rid      consent page of an AI connector (approve = fresh passkey)
 *   /api/approvals                sensitive MCP actions waiting for the owner (approve = passkey)
 *   /api/mcp/grants               "AI connectors": list and revoke (step-up)
 * Every approval is confirmed by a passkey assertion whose challenge is bound to that object
 * ('confirm' purpose), so an assertion can never be replayed for another approval or consent.
 */

/** Redirect hosts we know (shown as such on the consent page; anything else gets a warning). */
const KNOWN_CLIENT_HOSTS = new Set(['claude.ai', 'claude.com']);

async function confirmOptions(ctx: ConsoleCtx, c: C, binding: string) {
  await loginGuard(ctx, c);
  const user = c.get('user');
  const keys = await passkeysOf(ctx, user.id);
  if (!keys.length) fail(409, 'no_passkey');
  return authenticationOptions(ctx, 'confirm', user.email, keys, binding);
}

async function confirmVerify(ctx: ConsoleCtx, c: C, binding: string, action: string) {
  await loginGuard(ctx, c);
  const { response } = await body(c, z.object({ response: credentialJson }));
  const user = c.get('user');
  const ok = await verifyAuthentication(ctx, 'confirm', user, response as never, binding);
  if (!ok) await failed(ctx, c, action);
  await clearFailures(ctx.redis, user.email);
}

export function mcpConsoleRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);
  const execEnv: approvals.ExecEnv = { enrollmentLink: (code) => enrollmentLink(ctx, code) };

  // ------------------------------------------------------------------ OAuth consent
  const requestId = (c: C) => {
    const rid = c.req.param('rid');
    if (!isWellFormedRequestId(rid)) fail(404, 'not_found');
    return rid;
  };

  r.get('/oauth/requests/:rid', async (c) => {
    const req = await peekAuthRequest(ctx.redis, requestId(c));
    if (!req) fail(404, 'not_found');
    const host = safeHost(req.redirect_uri);
    return c.json({
      client_name: req.client_name,
      client_id: req.client_id,
      redirect_uri: req.redirect_uri,
      redirect_host: host,
      known_client: KNOWN_CLIENT_HOSTS.has(host),
      loopback_only: req.loopback_only,
      scope: req.scope,
      resource: req.resource,
      created_at: req.created_at,
      grant_days: ctx.env.MCP_GRANT_TTL_DAYS,
    });
  });

  r.post('/oauth/requests/:rid/options', async (c) => {
    const rid = requestId(c);
    if (!(await peekAuthRequest(ctx.redis, rid))) fail(404, 'not_found');
    return c.json(await confirmOptions(ctx, c, `oauth:${rid}`));
  });

  r.post('/oauth/requests/:rid/approve', async (c) => {
    const rid = requestId(c);
    await confirmVerify(ctx, c, `oauth:${rid}`, 'mcp_consent');
    // Single use: whoever consumes the request first wins; a replay finds nothing.
    const req = await takeAuthRequest(ctx.redis, rid);
    if (!req) fail(404, 'not_found');
    const client = await ctx.db
      .selectFrom('mcp_clients')
      .select('id')
      .where('id', '=', req.client_id)
      .executeTakeFirst();
    if (!client) fail(409, 'client_gone');
    const user = c.get('user');
    const { grantId, code } = await createGrantWithCode(
      ctx.db,
      req,
      user.id,
      { accessTtlMs: 0, grantTtlMs: ctx.env.MCP_GRANT_TTL_DAYS * 86_400_000 },
      ctx.now(),
    );
    await audit(ctx, c, 'mcp.connector_authorized', {
      grant: grantId,
      client: req.client_name,
      client_id: req.client_id,
      redirect_host: safeHost(req.redirect_uri),
    });
    return c.json({
      redirect_to: redirectWith(req.redirect_uri, { code, state: req.state, iss: req.iss }),
    });
  });

  r.post('/oauth/requests/:rid/deny', async (c) => {
    const req = await takeAuthRequest(ctx.redis, requestId(c));
    if (!req) fail(404, 'not_found');
    await audit(ctx, c, 'mcp.connector_denied', { client: req.client_name, client_id: req.client_id });
    return c.json({
      redirect_to: redirectWith(req.redirect_uri, {
        error: 'access_denied',
        error_description: 'The owner refused the connection',
        state: req.state,
        iss: req.iss,
      }),
    });
  });

  // ------------------------------------------------------------------ approvals
  const approvalId = (c: C) => {
    const id = c.req.param('id');
    if (!id || !UUID_RE.test(id)) fail(404, 'not_found');
    return id;
  };

  r.get('/approvals', async (c) => {
    const status = c.req.query('status');
    const allowed = ['pending', 'executing', 'executed', 'failed', 'rejected', 'expired'];
    if (status !== undefined && !allowed.includes(status)) fail(400, 'invalid_input');
    return c.json({ approvals: await approvals.listApprovals(ctx, { status, limit: 100 }) });
  });

  r.get('/approvals/count', async (c) =>
    c.json({ pending: await approvals.countPending(ctx, c.get('user').id) }),
  );

  r.get('/approvals/:id', async (c) => {
    const a = await approvals.getApproval(ctx, approvalId(c));
    return c.json({ approval: a, can_approve: a.status === 'pending' && a.user_id === c.get('user').id });
  });

  r.post('/approvals/:id/options', async (c) => {
    const id = approvalId(c);
    const a = await approvals.getApproval(ctx, id);
    if (a.status !== 'pending') fail(409, 'not_pending', { status: a.status });
    // Only the admin who authorized the connector can approve what it asks for.
    if (a.user_id !== c.get('user').id) fail(403, 'not_your_approval');
    return c.json(await confirmOptions(ctx, c, `approval:${id}`));
  });

  r.post('/approvals/:id/approve', async (c) => {
    const id = approvalId(c);
    await confirmVerify(ctx, c, `approval:${id}`, 'mcp_approval');
    const user = c.get('user');
    const out = await approvals.approveAndExecute(
      ctx,
      actorFromRequest(c),
      { userId: user.id, email: user.email, tokenHash: c.get('tokenHash') },
      id,
      execEnv,
    );
    return c.json(out);
  });

  r.post('/approvals/:id/reject', async (c) => {
    const id = approvalId(c);
    return c.json(await approvals.rejectApproval(ctx, actorFromRequest(c), c.get('user').id, id));
  });

  // ------------------------------------------------------------------ AI connectors
  // The MCP server is served on this console's host, under /mcp (public paths, own OAuth).
  const connectorUrl = `https://${ctx.env.CONSOLE_HOSTNAME}/mcp`;
  r.get('/mcp/grants', async (c) =>
    c.json({ grants: await listGrants(ctx.db, ctx.now()), connector_url: connectorUrl }),
  );

  r.post('/mcp/grants/:id/revoke', stepUp, async (c) => {
    const id = approvalId(c);
    const ok = await revokeGrant(ctx.db, id, 'revoked_by_admin', ctx.now());
    if (!ok) fail(404, 'not_found');
    await audit(ctx, c, 'mcp.grant_revoked', { grant: id });
    return c.json({ ok: true });
  });

  return r;
}
