import { Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { audit, body, fail, UUID_RE } from '../lib/http.js';
import { SESSION_IDLE_MS, publicSessionId } from '../lib/session.js';
import { clearStepUp, createEnrollment } from '../lib/store.js';
import { registrationOptions, verifyRegistration } from '../lib/webauthn.js';
import { displayNameSchema, emailSchema, passkeyNameSchema } from '../lib/validation.js';
import { passkeysOf } from './auth.js';

const credentialJson = z
  .object({ id: z.string().max(1024), rawId: z.string().max(1024), type: z.literal('public-key') })
  .passthrough();

const credIdParam = (v: string) => {
  if (!/^[A-Za-z0-9_-]{16,1024}$/.test(v)) fail(404, 'not_found');
  return v;
};

export function enrollmentLink(ctx: ConsoleCtx, code: string): string {
  // The code travels in the URL fragment: never sent to a server, a proxy log or a Referer.
  return `${ctx.env.origin}/enroll#code=${code}`;
}

/** /api/me (own passkeys and sessions) and /api/admins. */
export function accountRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);

  r.get('/me', (c) => c.json(c.get('user')));

  // ---- passkeys ----

  r.get('/me/passkeys', async (c) => {
    const keys = await passkeysOf(ctx, c.get('user').id);
    return c.json(
      keys.map((k) => ({
        id: k.credential_id,
        name: k.name,
        transports: k.transports,
        created_at: k.created_at,
        last_used_at: k.last_used_at,
      })),
    );
  });

  r.post('/me/passkeys/options', stepUp, async (c) => {
    const user = c.get('user');
    const keys = await passkeysOf(ctx, user.id);
    if (keys.length >= 20) fail(409, 'too_many_passkeys');
    return c.json(await registrationOptions(ctx, 'add-passkey', user, keys));
  });

  r.post('/me/passkeys', stepUp, async (c) => {
    const input = await body(c, z.object({ response: credentialJson, name: passkeyNameSchema }));
    const user = c.get('user');
    const reg = await verifyRegistration(ctx, 'add-passkey', user.email, input.response as never);
    if (!reg) fail(400, 'verification_failed');
    await ctx.db
      .insertInto('admin_passkeys')
      .values({
        credential_id: reg.credentialId,
        user_id: user.id,
        public_key: reg.publicKey,
        counter: String(reg.counter),
        transports: reg.transports,
        name: input.name,
      })
      .execute()
      .catch((e: unknown) => {
        // The same authenticator credential registered twice (another admin's or a retry).
        if ((e as { code?: string }).code === '23505') fail(409, 'passkey_exists');
        throw e;
      });
    await audit(ctx, c, 'passkey.add', { name: input.name, credential: reg.credentialId.slice(0, 16) });
    return c.json({ ok: true }, 201);
  });

  r.patch('/me/passkeys/:id', async (c) => {
    const id = credIdParam(c.req.param('id'));
    const { name } = await body(c, z.object({ name: passkeyNameSchema }));
    const res = await ctx.db
      .updateTable('admin_passkeys')
      .set({ name })
      .where('credential_id', '=', id)
      .where('user_id', '=', c.get('user').id)
      .executeTakeFirst();
    if (Number(res.numUpdatedRows) !== 1) fail(404, 'not_found');
    await audit(ctx, c, 'passkey.rename', { credential: id.slice(0, 16), name });
    return c.json({ ok: true });
  });

  r.delete('/me/passkeys/:id', stepUp, async (c) => {
    const id = credIdParam(c.req.param('id'));
    const userId = c.get('user').id;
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
    await audit(ctx, c, 'passkey.remove', { credential: id.slice(0, 16) });
    return c.json({ ok: true });
  });

  // ---- sessions ----

  r.get('/me/sessions', async (c) => {
    const rows = await ctx.db
      .selectFrom('admin_sessions')
      .select(['token_hash', 'created_at', 'expires_at', 'last_seen_at', 'ip', 'user_agent'])
      .where('user_id', '=', c.get('user').id)
      .where('expires_at', '>', ctx.now())
      // Idle sessions are dead (requireSession refuses them): do not list them as active.
      .where('last_seen_at', '>', new Date(ctx.now().getTime() - SESSION_IDLE_MS))
      .orderBy('last_seen_at', 'desc')
      .execute();
    return c.json(
      rows.map((s) => ({
        id: publicSessionId(s.token_hash),
        current: s.token_hash === c.get('tokenHash'),
        created_at: s.created_at,
        expires_at: s.expires_at,
        last_seen_at: s.last_seen_at,
        ip: s.ip,
        user_agent: s.user_agent,
      })),
    );
  });

  r.delete('/me/sessions/:id', async (c) => {
    const id = c.req.param('id');
    const rows = await ctx.db
      .selectFrom('admin_sessions')
      .select('token_hash')
      .where('user_id', '=', c.get('user').id)
      .execute();
    const target = rows.find((s) => publicSessionId(s.token_hash) === id);
    if (!target) fail(404, 'not_found');
    await ctx.db.deleteFrom('admin_sessions').where('token_hash', '=', target.token_hash).execute();
    await clearStepUp(ctx.redis, target.token_hash).catch(() => undefined);
    await audit(ctx, c, 'session.revoke', { session: id });
    return c.json({ ok: true, current: target.token_hash === c.get('tokenHash') });
  });

  r.post('/me/sessions/revoke-others', async (c) => {
    const others = await ctx.db
      .deleteFrom('admin_sessions')
      .where('user_id', '=', c.get('user').id)
      .where('token_hash', '!=', c.get('tokenHash'))
      .returning('token_hash')
      .execute();
    for (const s of others) await clearStepUp(ctx.redis, s.token_hash).catch(() => undefined);
    await audit(ctx, c, 'session.revoke_others', { count: others.length });
    return c.json({ ok: true, revoked: others.length });
  });

  // ---- admins ----

  r.get('/admins', async (c) => {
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
    return c.json(rows.map((u) => ({ ...u, me: u.id === c.get('user').id })));
  });

  /** Invite (or re-invite) an admin: returns a one-time enrollment link, valid 15 minutes. */
  r.post('/admins/invite', stepUp, async (c) => {
    const input = await body(c, z.object({ email: emailSchema, display_name: displayNameSchema }));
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
    const code = await createEnrollment(ctx.redis, input.email, c.get('user').email, ctx.now());
    await audit(ctx, c, existing ? 'admin.reinvite' : 'admin.invite', { email: input.email });
    return c.json({ link: enrollmentLink(ctx, code), expires_in_seconds: 900 }, 201);
  });

  r.post('/admins/:id/disable', stepUp, async (c) => {
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) fail(404, 'not_found');
    if (id === c.get('user').id) fail(409, 'cannot_disable_self');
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
      await trx.updateTable('admin_users').set({ disabled_at: ctx.now() }).where('id', '=', id).execute();
      await trx.deleteFrom('admin_sessions').where('user_id', '=', id).execute();
      return t;
    });
    if (!target) fail(404, 'not_found');
    if (target === 'last') fail(409, 'last_admin');
    await audit(ctx, c, 'admin.disable', { email: target.email });
    return c.json({ ok: true });
  });

  r.post('/admins/:id/enable', stepUp, async (c) => {
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) fail(404, 'not_found');
    const res = await ctx.db
      .updateTable('admin_users')
      .set({ disabled_at: null })
      .where('id', '=', id)
      .where('disabled_at', 'is not', null)
      .returning('email')
      .executeTakeFirst();
    if (!res) fail(404, 'not_found');
    await audit(ctx, c, 'admin.enable', { email: res.email });
    return c.json({ ok: true });
  });

  return r;
}
