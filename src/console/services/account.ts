import { sql } from 'kysely';
import { auditAs, type Actor, type ServiceCtx } from '../lib/actor.js';
import { fail, UUID_RE } from '../lib/http.js';
import { SESSION_IDLE_MS, publicSessionId } from '../lib/session.js';
import { clearStepUp, createEnrollment } from '../lib/store.js';

/**
 * Admins, passkeys and console sessions: shared by the console routes, the MCP tools (read
 * only) and the MCP approvals executed by the console.
 */

export const CRED_ID_RE = /^[A-Za-z0-9_-]{16,1024}$/;

export async function listPasskeys(ctx: ServiceCtx, userId: string) {
  const keys = await ctx.db
    .selectFrom('admin_passkeys')
    .select(['credential_id', 'transports', 'name', 'created_at', 'last_used_at'])
    .where('user_id', '=', userId)
    .orderBy('created_at')
    .execute();
  return keys.map((k) => ({
    id: k.credential_id,
    name: k.name,
    transports: k.transports,
    created_at: k.created_at,
    last_used_at: k.last_used_at,
  }));
}

export async function renamePasskey(ctx: ServiceCtx, who: Actor, userId: string, id: string, name: string) {
  if (!CRED_ID_RE.test(id)) fail(404, 'not_found');
  const res = await ctx.db
    .updateTable('admin_passkeys')
    .set({ name })
    .where('credential_id', '=', id)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) !== 1) fail(404, 'not_found');
  await auditAs(ctx, who, 'passkey.rename', { credential: id.slice(0, 16), name });
  return { ok: true as const };
}

/** Callers proved a fresh passkey assertion. The last passkey of an admin can never be removed. */
export async function removePasskey(ctx: ServiceCtx, who: Actor, userId: string, id: string) {
  if (!CRED_ID_RE.test(id)) fail(404, 'not_found');
  const deleted = await ctx.db.transaction().execute(async (trx) => {
    // Lock the user's passkeys so two concurrent deletes cannot remove the last two.
    const keys = await trx
      .selectFrom('admin_passkeys')
      .select('credential_id')
      .where('user_id', '=', userId)
      .forUpdate()
      .execute();
    if (!keys.some((k) => k.credential_id === id)) return 'not_found' as const;
    if (keys.length <= 1) return 'last' as const;
    await trx
      .deleteFrom('admin_passkeys')
      .where('credential_id', '=', id)
      .where('user_id', '=', userId)
      .execute();
    return 'ok' as const;
  });
  if (deleted === 'not_found') fail(404, 'not_found');
  if (deleted === 'last') fail(409, 'last_passkey');
  await auditAs(ctx, who, 'passkey.remove', { credential: id.slice(0, 16) });
  return { ok: true as const };
}

/** Active console sessions of an admin (idle or expired ones are dead and not listed). */
export async function listSessions(ctx: ServiceCtx, userId: string, currentTokenHash: string | null) {
  const rows = await ctx.db
    .selectFrom('admin_sessions')
    .select(['token_hash', 'created_at', 'expires_at', 'last_seen_at', 'ip', 'user_agent'])
    .where('user_id', '=', userId)
    .where('expires_at', '>', ctx.now())
    .where('last_seen_at', '>', new Date(ctx.now().getTime() - SESSION_IDLE_MS))
    .orderBy('last_seen_at', 'desc')
    .execute();
  return rows.map((s) => ({
    id: publicSessionId(s.token_hash),
    current: s.token_hash === currentTokenHash,
    created_at: s.created_at,
    expires_at: s.expires_at,
    last_seen_at: s.last_seen_at,
    ip: s.ip,
    user_agent: s.user_agent,
  }));
}

export async function revokeSession(ctx: ServiceCtx, who: Actor, userId: string, id: string) {
  const rows = await ctx.db
    .selectFrom('admin_sessions')
    .select('token_hash')
    .where('user_id', '=', userId)
    .execute();
  const target = rows.find((s) => publicSessionId(s.token_hash) === id);
  if (!target) fail(404, 'not_found');
  await ctx.db.deleteFrom('admin_sessions').where('token_hash', '=', target.token_hash).execute();
  await clearStepUp(ctx.redis, target.token_hash).catch(() => undefined);
  await auditAs(ctx, who, 'session.revoke', { session: id });
  return { tokenHash: target.token_hash };
}

/** Revoke every console session of the admin except `keepTokenHash` (null: all of them). */
export async function revokeOtherSessions(
  ctx: ServiceCtx,
  who: Actor,
  userId: string,
  keepTokenHash: string | null,
) {
  let q = ctx.db.deleteFrom('admin_sessions').where('user_id', '=', userId);
  if (keepTokenHash) q = q.where('token_hash', '!=', keepTokenHash);
  const others = await q.returning('token_hash').execute();
  for (const s of others) await clearStepUp(ctx.redis, s.token_hash).catch(() => undefined);
  await auditAs(ctx, who, 'session.revoke_others', { count: others.length });
  return { ok: true as const, revoked: others.length };
}

export async function listAdmins(ctx: ServiceCtx, meId: string | null) {
  const rows = await ctx.db
    .selectFrom('admin_users as u')
    .select((eb) => [
      'u.id',
      'u.email',
      'u.display_name',
      'u.created_at',
      'u.disabled_at',
      eb
        .selectFrom('admin_passkeys as p')
        .select(sql<number>`count(*)::int`.as('n'))
        .whereRef('p.user_id', '=', 'u.id')
        .as('passkeys'),
      eb
        .selectFrom('admin_sessions as s')
        .select(sql<Date | null>`max(s.last_seen_at)`.as('m'))
        .whereRef('s.user_id', '=', 'u.id')
        .as('last_seen_at'),
    ])
    .orderBy('u.created_at')
    .execute();
  return rows.map((u) => ({ ...u, me: u.id === meId }));
}

/**
 * Invite (or re-invite) an admin. Returns the one-time enrollment code (valid 15 minutes): the
 * caller turns it into a link shown ONLY to the admin who confirmed with a passkey.
 */
export async function inviteAdmin(
  ctx: ServiceCtx,
  who: Actor,
  inviterEmail: string,
  input: { email: string; display_name: string },
) {
  const existing = await ctx.db
    .selectFrom('admin_users')
    .select(['id', 'disabled_at'])
    .where('email', '=', input.email)
    .executeTakeFirst();
  if (existing?.disabled_at) fail(409, 'admin_disabled');
  if (!existing)
    await ctx.db
      .insertInto('admin_users')
      .values({ email: input.email, display_name: input.display_name })
      .execute();
  const code = await createEnrollment(ctx.redis, input.email, inviterEmail, ctx.now());
  await auditAs(ctx, who, existing ? 'admin.reinvite' : 'admin.invite', { email: input.email });
  return { code, reinvite: Boolean(existing) };
}

/** Disabling an admin also kills their console sessions and every MCP grant they gave. */
export async function disableAdmin(ctx: ServiceCtx, who: Actor, selfId: string, id: string) {
  if (!UUID_RE.test(id)) fail(404, 'not_found');
  if (id === selfId) fail(409, 'cannot_disable_self');
  const target = await ctx.db.transaction().execute(async (trx) => {
    const active = await trx
      .selectFrom('admin_users')
      .select(['id', 'email'])
      .where('disabled_at', 'is', null)
      .forUpdate()
      .execute();
    const t = active.find((u) => u.id === id);
    if (!t) return null;
    if (active.length <= 1) return 'last' as const;
    const now = ctx.now();
    await trx.updateTable('admin_users').set({ disabled_at: now }).where('id', '=', id).execute();
    await trx.deleteFrom('admin_sessions').where('user_id', '=', id).execute();
    await trx
      .updateTable('mcp_grants')
      .set({ revoked_at: now, revoked_reason: 'admin_disabled' })
      .where('user_id', '=', id)
      .where('revoked_at', 'is', null)
      .execute();
    await trx
      .updateTable('mcp_approvals')
      .set({ status: 'rejected', decided_at: now })
      .where('user_id', '=', id)
      .where('status', '=', 'pending')
      .execute();
    return t;
  });
  if (!target) fail(404, 'not_found');
  if (target === 'last') fail(409, 'last_admin');
  await auditAs(ctx, who, 'admin.disable', { email: target.email });
  return { ok: true as const, email: target.email };
}

export async function enableAdmin(ctx: ServiceCtx, who: Actor, id: string) {
  if (!UUID_RE.test(id)) fail(404, 'not_found');
  const res = await ctx.db
    .updateTable('admin_users')
    .set({ disabled_at: null })
    .where('id', '=', id)
    .where('disabled_at', 'is not', null)
    .returning('email')
    .executeTakeFirst();
  if (!res) fail(404, 'not_found');
  await auditAs(ctx, who, 'admin.enable', { email: res.email });
  return { ok: true as const, email: res.email };
}
