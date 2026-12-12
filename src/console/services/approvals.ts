import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { auditAs, type Actor, type ServiceCtx } from '../lib/actor.js';
import { fail, UUID_RE } from '../lib/http.js';
import { redactObject } from '../lib/redact.js';
import {
  REF_RE,
  displayNameSchema,
  emailSchema,
  envChangeSchema,
  envKeyFormatSchema,
  cloudflareDomainsSchema,
  cloudflareTokenSchema,
  githubTokenSchema,
  passkeyNameSchema,
  updateAppSchema,
} from '../lib/validation.js';
import * as account from './account.js';
import * as apps from './apps.js';
import * as cloudflare from './cloudflare.js';
import * as platform from './platform.js';
import * as settings from './settings.js';

/**
 * Owner approvals of sensitive actions requested through MCP (src/mcp/).
 *
 * The MCP server never performs a sensitive action itself: it records the exact, validated
 * parameters here (immutable from then on), and the console executes them through the SAME
 * service functions as its own routes, only after the admin who gave the MCP grant approved this
 * one request with a fresh passkey assertion bound to its id. Secret parameters (an env value,
 * a GitHub token) are stored encrypted (AAD "mcp-approval:<id>:params") and masked everywhere
 * they are displayed; a revealed secret is stored encrypted (AAD "mcp-approval:<id>:result")
 * for a single delivery to the requesting grant, then wiped.
 */

export const APPROVAL_TTL_MS = 15 * 60_000;
export const RESULT_TTL_MS = 5 * 60_000;
/** An approval stuck in "executing" (process killed mid-way) is marked failed after this. */
export const EXECUTING_STALE_MS = 10 * 60_000;
export const MAX_PENDING_PER_GRANT = 20;
const MASK = '[secret]';

/**
 * The summary is what the owner reads before approving: parameters chosen by the AI client (a
 * display name...) must not be able to reorder or hide text with control, bidi or line/paragraph
 * separator characters. They are shown as U+FFFD.
 */
export function cleanSummary(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '\uFFFD').slice(0, 1000);
}

const paramsAad = (id: string) => `mcp-approval:${id}:params`;
const resultAad = (id: string) => `mcp-approval:${id}:result`;

export interface Approver {
  userId: string;
  email: string;
  /** Console session of the approver (kept when revoking "other" sessions). */
  tokenHash: string;
}

export interface ExecOutcome {
  /** Non-secret result, returned to the MCP client. */
  result: Record<string, unknown>;
  /** One-time secret for the requesting grant (env reveal). */
  secret?: string;
  /** Shown only to the approving admin in the console, never stored nor sent to MCP. */
  consoleOnly?: Record<string, unknown>;
}

export interface ExecEnv {
  /** Approver-facing link for a one-time enrollment code (console origin). */
  enrollmentLink: (code: string) => string;
}

interface ActionDef<S extends z.ZodType> {
  schema: S;
  /** Which values are secret (stored encrypted, masked when shown). */
  mask?: (p: z.infer<S>) => unknown;
  /** One line shown to the owner in the console and to the MCP client. */
  summary: (p: z.infer<S>) => string;
  appSlug?: (p: z.infer<S>) => string | null;
  /**
   * For actions on an app: which app the slug designates when the request is made (default: the
   * live app). Its id is stored with the approval, and the action only ever runs on that same app
   * (a slug can be reused by a new app once the old one is deleted and its slug released).
   */
  targetsDeletedApp?: boolean;
  /**
   * Runs in the console after the owner approved; `who` is the MCP identity. `app` is the app
   * the approval is bound to (slug + id), for actions with appSlug.
   */
  execute: (
    ctx: ServiceCtx,
    who: Actor,
    p: z.infer<S>,
    approver: Approver,
    env: ExecEnv,
    app: apps.AppRef,
  ) => Promise<ExecOutcome>;
}

const def = <S extends z.ZodType>(d: ActionDef<S>) => d;

const slugParam = z.string().max(64);
const credId = z.string().regex(account.CRED_ID_RE);

export const APPROVAL_ACTIONS = {
  'env.reveal': def({
    schema: z.strictObject({ slug: slugParam, key: envKeyFormatSchema }),
    summary: (p) => `Reveal the value of ${p.key} of app ${p.slug} to the AI client (once, within 5 minutes)`,
    appSlug: (p) => p.slug,
    execute: async (ctx, who, p, _a, _e, app) => {
      const r = await apps.revealEnv(ctx, who, app, p.key);
      return { result: { key: r.key, is_secret: r.is_secret }, secret: r.value };
    },
  }),
  'env.change': def({
    schema: z.strictObject({ slug: slugParam, change: envChangeSchema }),
    mask: (p) => ({
      ...p,
      change: {
        ...p.change,
        set: p.change.set.map((s) => ({ ...s, value: s.is_secret ? MASK : s.value })),
      },
    }),
    summary: (p) => {
      const parts: string[] = [];
      if (p.change.set.length)
        parts.push(`set ${p.change.set.map((s) => `${s.key}${s.is_secret ? ' (secret)' : ''}`).join(', ')}`);
      if (p.change.delete.length) parts.push(`delete ${p.change.delete.join(', ')}`);
      const runtime = p.change.set.filter((v) => apps.isRuntimeEnvKey(v.key)).map((v) => v.key);
      const warn = runtime.length
        ? ` — ${runtime.join(', ')} change${runtime.length === 1 ? 's' : ''} which code runs or where its traffic goes`
        : '';
      return `Change environment variables of app ${p.slug}: ${parts.join('; ')} (then redeploy)${warn}`;
    },
    appSlug: (p) => p.slug,
    execute: async (ctx, who, p, _a, _e, app) => ({
      result: await apps.changeEnv(ctx, who, app, p.change, { confirmed: true }),
    }),
  }),
  'app.update': def({
    schema: z.strictObject({ slug: slugParam, changes: updateAppSchema }),
    summary: (p) =>
      `Change settings of app ${p.slug} (including which code is built): ${Object.entries(p.changes)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(', ')}`,
    appSlug: (p) => p.slug,
    execute: async (ctx, who, p, _a, _e, app) => ({
      result: await apps.updateApp(ctx, who, app, p.changes, { confirmed: true }),
    }),
  }),
  'app.deploy_ref': def({
    schema: z.strictObject({ slug: slugParam, ref: z.string().regex(REF_RE) }),
    summary: (p) =>
      `Deploy ${p.ref} on app ${p.slug} — not its branch nor a commit it already ran: ` +
      'this code will receive the app secrets',
    appSlug: (p) => p.slug,
    execute: async (ctx, who, p, _a, _e, app) => ({ result: await apps.deployApp(ctx, who, app, p.ref) }),
  }),
  'app.delete': def({
    schema: z.strictObject({ slug: slugParam, drop_database: z.boolean() }),
    summary: (p) =>
      `DELETE app ${p.slug}${
        p.drop_database
          ? ' AND DROP ITS DATA: database and Redis keys (irreversible; frees the slug)'
          : ' (its database and Redis keys are kept: the slug stays reserved until that data is purged)'
      }`,
    appSlug: (p) => p.slug,
    execute: async (ctx, who, p, _a, _e, app) => ({
      result: await apps.deleteApp(ctx, who, app, {
        confirm_slug: p.slug,
        drop_database: p.drop_database,
        confirm_drop: p.drop_database ? `DROP DATABASE ${p.slug}` : undefined,
      }),
    }),
  }),
  'app.purge': def({
    schema: z.strictObject({ slug: slugParam }),
    summary: (p) =>
      `PURGE THE DATA of the deleted app ${p.slug}: drop its database and role and delete its Redis keys ` +
      '(irreversible), then free its slug for a new app',
    appSlug: (p) => p.slug,
    targetsDeletedApp: true,
    execute: async (ctx, who, p, _a, _e, app) => ({
      result: await apps.purgeDeletedApp(ctx, who, app, { confirm_slug: p.slug }),
    }),
  }),
  'github.set_token': def({
    schema: z.strictObject({ token: githubTokenSchema }),
    mask: () => ({ token: MASK }),
    summary: () => 'Replace the GitHub read-only token used to fetch app repositories',
    execute: async (ctx, who, p) => {
      const info = await settings.setGithubToken(ctx, who, p.token);
      return {
        result: { ok: true, login: info.login, expires_at: info.expiresAt, token_type: info.tokenType },
      };
    },
  }),
  'github.delete_token': def({
    schema: z.strictObject({}),
    summary: () => 'Remove the GitHub token (deployments from GitHub stop working)',
    execute: async (ctx, who) => ({ result: await settings.deleteGithubToken(ctx, who) }),
  }),
  'cloudflare.set_token': def({
    schema: z.strictObject({ token: cloudflareTokenSchema }),
    mask: () => ({ token: MASK }),
    summary: () => 'Replace the Cloudflare API token used to create and delete app DNS records',
    execute: async (ctx, who, p) => {
      const m = await cloudflare.setCloudflareToken(ctx, who, p.token);
      return {
        result: {
          ok: true,
          last4: m.last4,
          checks: m.checks,
          zones: m.zones.map((z) => z.name),
          warnings: m.warnings,
        },
      };
    },
  }),
  'cloudflare.delete_token': def({
    schema: z.strictObject({}),
    summary: () => 'Remove the Cloudflare API token (app DNS records are no longer created or deleted)',
    execute: async (ctx, who) => ({ result: await cloudflare.deleteCloudflareToken(ctx, who) }),
  }),
  'cloudflare.set_domains': def({
    schema: cloudflareDomainsSchema,
    summary: (p) =>
      `Enable app hostnames under the Cloudflare zones [${p.zones.join(', ') || 'none'}]` +
      (p.default_domain
        ? `; default domain of new apps: ${p.default_domain}`
        : '; default domain: the platform base domain'),
    execute: async (ctx, who, p) => ({ result: await cloudflare.setAppDomains(ctx, who, p) }),
  }),
  'admin.invite': def({
    schema: z.strictObject({ email: emailSchema, display_name: displayNameSchema }),
    summary: (p) =>
      `Invite ${p.email} (${JSON.stringify(p.display_name)}) as a console ADMIN (full control of the platform). ` +
      'The enrollment link is shown only to you, here.',
    execute: async (ctx, who, p, approver, env) => {
      const r = await account.inviteAdmin(ctx, who, approver.email, p);
      return {
        result: {
          invited: p.email,
          reinvite: r.reinvite,
          enrollment_link: 'shown to the approver in the console only',
        },
        consoleOnly: { enrollment_link: env.enrollmentLink(r.code), expires_in_seconds: 900 },
      };
    },
  }),
  'admin.disable': def({
    schema: z.strictObject({ admin_id: z.string().regex(UUID_RE) }),
    summary: (p) => `Disable admin ${p.admin_id} (sessions and AI connectors revoked)`,
    execute: async (ctx, who, p, approver) => ({
      result: await account.disableAdmin(ctx, who, approver.userId, p.admin_id),
    }),
  }),
  'admin.enable': def({
    schema: z.strictObject({ admin_id: z.string().regex(UUID_RE) }),
    summary: (p) => `Re-enable admin ${p.admin_id}`,
    execute: async (ctx, who, p) => ({ result: await account.enableAdmin(ctx, who, p.admin_id) }),
  }),
  'passkey.rename': def({
    schema: z.strictObject({ passkey_id: credId, name: passkeyNameSchema }),
    summary: (p) => `Rename your passkey ${p.passkey_id.slice(0, 16)}… to "${p.name}"`,
    execute: async (ctx, who, p, approver) => ({
      result: await account.renamePasskey(ctx, who, approver.userId, p.passkey_id, p.name),
    }),
  }),
  'passkey.remove': def({
    schema: z.strictObject({ passkey_id: credId }),
    summary: (p) => `Remove your passkey ${p.passkey_id.slice(0, 16)}…`,
    execute: async (ctx, who, p, approver) => ({
      result: await account.removePasskey(ctx, who, approver.userId, p.passkey_id),
    }),
  }),
  'sessions.revoke_others': def({
    schema: z.strictObject({}),
    summary: () => 'Sign out all your other console sessions (this one is kept)',
    execute: async (ctx, who, _p, approver) => ({
      result: await account.revokeOtherSessions(ctx, who, approver.userId, approver.tokenHash),
    }),
  }),
  'platform.update_apply': def({
    schema: platform.applyUpdatesSchema,
    summary: (p) =>
      `Apply platform updates to ${p.all ? 'ALL components' : (p.components ?? []).join(', ')}` +
      (p.override_pause ? ' — OVERRIDING the updater pause after a failed update' : ''),
    execute: async (ctx, who, p) => ({ result: await platform.applyUpdates(ctx, who, p) }),
  }),
  'platform.pg_major_upgrade': def({
    schema: z.strictObject({ target_major: z.number().int().min(13).max(30) }),
    summary: (p) => `Upgrade PostgreSQL to major version ${p.target_major} (downtime, backup first)`,
    execute: async (ctx, who, p) => ({
      result: await platform.pgMajorUpgrade(ctx, who, {
        target_major: p.target_major,
        confirm: platform.PG_UPGRADE_CONFIRM(p.target_major),
      }),
    }),
  }),
} as const;

export type ApprovalAction = keyof typeof APPROVAL_ACTIONS;

export function isApprovalAction(a: string): a is ApprovalAction {
  return Object.prototype.hasOwnProperty.call(APPROVAL_ACTIONS, a);
}

function defOf(action: string): ActionDef<z.ZodType> {
  if (!isApprovalAction(action)) throw new Error(`unknown approval action ${action}`);
  return APPROVAL_ACTIONS[action] as unknown as ActionDef<z.ZodType>;
}

export async function httpErrorBody(e: HTTPException): Promise<Record<string, unknown>> {
  try {
    return (await e.getResponse().clone().json()) as Record<string, unknown>;
  } catch {
    return { error: 'request_failed' };
  }
}

export interface Requester {
  grantId: string;
  userId: string;
  clientName: string;
}

/**
 * Record a pending approval. `params` is validated here with the action's schema (the same one
 * used again at execution time). Returns the id the owner approves in the console.
 */
export async function createApproval(
  ctx: ServiceCtx,
  who: Actor,
  req: Requester,
  action: ApprovalAction,
  rawParams: unknown,
) {
  const d = defOf(action);
  const parsed = d.schema.safeParse(rawParams);
  if (!parsed.success)
    fail(400, 'invalid_input', {
      issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  const params = parsed.data;
  const slug = d.appSlug?.(params) ?? null;
  // Bind the approval to the app the slug designates NOW (404 if there is none).
  const appId = slug
    ? (d.targetsDeletedApp ? await apps.getDeletedApp(ctx, slug) : await apps.getApp(ctx, slug)).id
    : null;
  const pending = await ctx.db
    .selectFrom('mcp_approvals')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('grant_id', '=', req.grantId)
    .where('status', '=', 'pending')
    .where('expires_at', '>', ctx.now())
    .executeTakeFirstOrThrow();
  if (Number(pending.n) >= MAX_PENDING_PER_GRANT) fail(429, 'too_many_pending_approvals');
  const masked = d.mask ? d.mask(params) : params;
  const now = ctx.now();
  const row = await ctx.db
    .insertInto('mcp_approvals')
    .values({
      grant_id: req.grantId,
      user_id: req.userId,
      client_name: req.clientName,
      action,
      app_slug: slug,
      app_id: appId,
      params: JSON.stringify(masked),
      summary: cleanSummary(d.summary(params)),
      created_at: now,
      expires_at: new Date(now.getTime() + APPROVAL_TTL_MS),
    })
    .returning(['id', 'expires_at'])
    .executeTakeFirstOrThrow();
  if (d.mask) {
    await ctx.db
      .updateTable('mcp_approvals')
      .set({ params_encrypted: encrypt(ctx.ring, JSON.stringify(params), paramsAad(row.id)) })
      .where('id', '=', row.id)
      .execute();
  }
  await auditAs(
    ctx,
    who,
    'mcp.approval_requested',
    { approval: row.id, action },
    slug && appId ? { slug, id: appId } : null,
  );
  return { id: row.id, expires_at: row.expires_at, summary: cleanSummary(d.summary(params)) };
}

/** Pending approvals past their deadline become "expired"; stale executions "failed". */
export async function sweepApprovals(ctx: Pick<ServiceCtx, 'db' | 'now'>) {
  const now = ctx.now();
  await ctx.db
    .updateTable('mcp_approvals')
    .set({ status: 'expired' })
    .where('status', '=', 'pending')
    .where('expires_at', '<=', now)
    .execute();
  await ctx.db
    .updateTable('mcp_approvals')
    .set({ status: 'failed', result: JSON.stringify({ error: 'interrupted' }) })
    .where('status', '=', 'executing')
    .where('decided_at', '<=', new Date(now.getTime() - EXECUTING_STALE_MS))
    .execute();
  // Undelivered secrets past their window are wiped.
  await ctx.db
    .updateTable('mcp_approvals')
    .set({ result_encrypted: null })
    .where('result_encrypted', 'is not', null)
    .where('result_expires_at', '<=', now)
    .execute();
}

const LIST_COLUMNS = [
  'a.id',
  'a.grant_id',
  'a.user_id',
  'a.client_name',
  'a.action',
  'a.app_slug',
  'a.app_id',
  'a.params',
  'a.summary',
  'a.status',
  'a.created_at',
  'a.expires_at',
  'a.decided_at',
  'a.result',
  'a.result_expires_at',
  'a.result_delivered_at',
] as const;

/** Status as seen now (a pending row past its deadline is expired even before the sweep). */
function effectiveStatus(r: { status: string; expires_at: Date }, now: Date) {
  return r.status === 'pending' && r.expires_at <= now ? 'expired' : r.status;
}

export function approvalView<
  R extends {
    id: string;
    status: string;
    expires_at: Date;
    params: unknown;
    result: unknown;
    result_expires_at?: Date | null;
    result_delivered_at?: Date | null;
  },
>(r: R, now: Date) {
  return {
    ...r,
    status: effectiveStatus(r, now),
    // Defence in depth: params never hold secrets (masked at creation), results neither.
    params: redactObject(r.params),
    result: redactObject(r.result),
    has_secret_result:
      r.result_expires_at != null && r.result_delivered_at == null && r.result_expires_at > now,
  };
}

export async function listApprovals(
  ctx: ServiceCtx,
  opts: { status?: string; limit?: number; grantId?: string; userId?: string } = {},
) {
  const now = ctx.now();
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50) || 50));
  let q = ctx.db
    .selectFrom('mcp_approvals as a')
    .innerJoin('admin_users as u', 'u.id', 'a.user_id')
    .select([...LIST_COLUMNS, 'u.email as requested_for'])
    .orderBy('a.created_at', 'desc')
    .limit(limit);
  if (opts.status === 'pending') q = q.where('a.status', '=', 'pending').where('a.expires_at', '>', now);
  else if (opts.status) q = q.where('a.status', '=', opts.status as 'pending');
  if (opts.grantId) q = q.where('a.grant_id', '=', opts.grantId);
  if (opts.userId) q = q.where('a.user_id', '=', opts.userId);
  return (await q.execute()).map((r) => approvalView(r, now));
}

export async function countPending(ctx: ServiceCtx, userId: string) {
  const r = await ctx.db
    .selectFrom('mcp_approvals')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('user_id', '=', userId)
    .where('status', '=', 'pending')
    .where('expires_at', '>', ctx.now())
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

export async function getApproval(ctx: ServiceCtx, id: string) {
  if (!UUID_RE.test(id)) fail(404, 'not_found');
  const r = await ctx.db
    .selectFrom('mcp_approvals as a')
    .innerJoin('admin_users as u', 'u.id', 'a.user_id')
    .select([...LIST_COLUMNS, 'u.email as requested_for'])
    .where('a.id', '=', id)
    .executeTakeFirst();
  if (!r) fail(404, 'not_found');
  return approvalView(r, ctx.now());
}

/**
 * Execute an approval. The caller (console route) has verified, just before, a passkey assertion
 * of `approver` bound to this approval id. Exactly-once: the pending -> executing transition is a
 * conditional UPDATE, so a double click or a replay cannot run the action twice.
 */
export async function approveAndExecute(
  ctx: ServiceCtx,
  approverActor: Actor,
  approver: Approver,
  id: string,
  env: ExecEnv,
): Promise<{
  status: 'executed' | 'failed';
  result: Record<string, unknown>;
  consoleOnly?: Record<string, unknown>;
}> {
  if (!UUID_RE.test(id)) fail(404, 'not_found');
  const now = ctx.now();
  const claimed = await ctx.db
    .updateTable('mcp_approvals')
    .set({ status: 'executing', decided_by: approver.userId, decided_at: now })
    .where('id', '=', id)
    .where('status', '=', 'pending')
    .where('expires_at', '>', now)
    .where('user_id', '=', approver.userId)
    .returning([
      'id',
      'action',
      'params',
      'params_encrypted',
      'client_name',
      'grant_id',
      'app_slug',
      'app_id',
    ])
    .executeTakeFirst();
  if (!claimed) {
    const cur = await ctx.db
      .selectFrom('mcp_approvals')
      .select(['status', 'expires_at', 'user_id'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!cur) fail(404, 'not_found');
    if (cur.user_id !== approver.userId) fail(403, 'not_your_approval');
    fail(409, 'approval_not_pending', { status: effectiveStatus(cur, now) });
  }
  // The grant must still be alive: a revoked connector's requests are void.
  const grant = claimed.grant_id
    ? await ctx.db
        .selectFrom('mcp_grants')
        .select(['revoked_at', 'expires_at'])
        .where('id', '=', claimed.grant_id)
        .executeTakeFirst()
    : undefined;
  const d = defOf(claimed.action);
  const who: Actor = {
    actor: `mcp:${approver.email}`,
    ip: approverActor.ip,
    log: approverActor.log,
    auditExtra: {
      via: 'mcp_approval',
      approval: id,
      client: claimed.client_name,
      approved_by: approver.email,
    },
  };
  let outcome: ExecOutcome;
  try {
    if (!grant || grant.revoked_at || grant.expires_at <= now) fail(409, 'connector_revoked');
    const raw = claimed.params_encrypted
      ? JSON.parse(decrypt(ctx.ring, claimed.params_encrypted, paramsAad(id)))
      : claimed.params;
    const parsed = d.schema.safeParse(raw);
    if (!parsed.success) fail(400, 'invalid_input');
    // An app action runs only on the app it was requested for: same slug AND same id (the
    // service functions refuse with 409 app_changed if the slug now resolves to another app).
    const slug = d.appSlug?.(parsed.data) ?? null;
    let app: apps.AppRef = '';
    if (slug !== null) {
      if (!claimed.app_id || slug !== claimed.app_slug)
        fail(409, 'app_changed', {
          reason: 'This request is not bound to an app id (made before an update): ask for it again.',
        });
      app = { slug, id: claimed.app_id };
    }
    outcome = await d.execute(ctx, who, parsed.data, approver, env, app);
  } catch (e) {
    if (!(e instanceof HTTPException)) {
      await ctx.db
        .updateTable('mcp_approvals')
        .set({
          status: 'failed',
          result: JSON.stringify({ error: 'internal_error' }),
          params_encrypted: null,
        })
        .where('id', '=', id)
        .execute();
      throw e;
    }
    const body = await httpErrorBody(e);
    const result = {
      error: String(body.error ?? 'request_failed'),
      http_status: e.status,
      ...redactObjectShallow(body),
    };
    await ctx.db
      .updateTable('mcp_approvals')
      .set({ status: 'failed', result: JSON.stringify(result), params_encrypted: null })
      .where('id', '=', id)
      .execute();
    await auditAs(
      ctx,
      approverActor,
      'mcp.approval_failed',
      { approval: id, action: claimed.action, error: result.error },
      auditApp(claimed),
    );
    return { status: 'failed', result };
  }
  const result = JSON.parse(JSON.stringify(outcome.result)) as Record<string, unknown>;
  await ctx.db
    .updateTable('mcp_approvals')
    .set({
      status: 'executed',
      result: JSON.stringify(result),
      // Secret parameters are no longer needed once executed.
      params_encrypted: null,
      result_encrypted:
        outcome.secret !== undefined ? encrypt(ctx.ring, outcome.secret, resultAad(id)) : null,
      result_expires_at: outcome.secret !== undefined ? new Date(ctx.now().getTime() + RESULT_TTL_MS) : null,
    })
    .where('id', '=', id)
    .execute();
  await auditAs(
    ctx,
    approverActor,
    'mcp.approval_approved',
    { approval: id, action: claimed.action },
    auditApp(claimed),
  );
  return { status: 'executed', result, ...(outcome.consoleOnly ? { consoleOnly: outcome.consoleOnly } : {}) };
}

const auditApp = (r: { app_slug: string | null; app_id: string | null }) =>
  r.app_slug && r.app_id ? { slug: r.app_slug, id: r.app_id } : r.app_slug;

function redactObjectShallow(body: Record<string, unknown>) {
  const { error: _e, ...rest } = body;
  return redactObject(rest) as Record<string, unknown>;
}

/** Any admin may reject (safety valve); only the grant's admin may approve. */
export async function rejectApproval(ctx: ServiceCtx, who: Actor, userId: string, id: string) {
  if (!UUID_RE.test(id)) fail(404, 'not_found');
  const now = ctx.now();
  const r = await ctx.db
    .updateTable('mcp_approvals')
    .set({ status: 'rejected', decided_by: userId, decided_at: now, params_encrypted: null })
    .where('id', '=', id)
    .where('status', '=', 'pending')
    .returning(['action', 'app_slug', 'app_id'])
    .executeTakeFirst();
  if (!r) {
    const cur = await ctx.db
      .selectFrom('mcp_approvals')
      .select(['status', 'expires_at'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!cur) fail(404, 'not_found');
    fail(409, 'approval_not_pending', { status: effectiveStatus(cur, now) });
  }
  await auditAs(ctx, who, 'mcp.approval_rejected', { approval: id, action: r.action }, auditApp(r));
  return { ok: true as const };
}

/**
 * The result of an approval for the grant that requested it. A revealed secret is returned
 * exactly once (atomically wiped) and only within RESULT_TTL_MS of the approval.
 */
export async function approvalResultForGrant(ctx: ServiceCtx, grantId: string, id: string) {
  if (!UUID_RE.test(id)) fail(404, 'not_found');
  const now = ctx.now();
  const row = await ctx.db
    .selectFrom('mcp_approvals')
    .select([
      'id',
      'action',
      'summary',
      'status',
      'expires_at',
      'result',
      'result_expires_at',
      'result_delivered_at',
      'created_at',
      'decided_at',
    ])
    .where('id', '=', id)
    .where('grant_id', '=', grantId)
    .executeTakeFirst();
  if (!row) fail(404, 'not_found');
  let secret: string | undefined;
  let secretNote: string | undefined;
  if (row.status === 'executed' && row.result_expires_at) {
    // Exactly once: lock the row, read the ciphertext, wipe it in the same transaction
    // (RETURNING would only show the new, wiped value).
    const taken = await ctx.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('mcp_approvals')
        .select('result_encrypted')
        .where('id', '=', id)
        .where('grant_id', '=', grantId)
        .where('result_encrypted', 'is not', null)
        .where('result_expires_at', '>', now)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return undefined;
      await trx
        .updateTable('mcp_approvals')
        .set({ result_encrypted: null, result_delivered_at: now })
        .where('id', '=', id)
        .execute();
      return row;
    });
    if (taken?.result_encrypted) secret = decrypt(ctx.ring, taken.result_encrypted, resultAad(id));
    else secretNote = row.result_delivered_at ? 'already_delivered' : 'expired';
  }
  return {
    id: row.id,
    action: row.action,
    summary: row.summary,
    status: effectiveStatus(row, now),
    created_at: row.created_at,
    decided_at: row.decided_at,
    expires_at: row.expires_at,
    result: redactObject(row.result),
    ...(secret !== undefined ? { secret } : {}),
    ...(secretNote ? { secret_unavailable: secretNote } : {}),
  };
}
