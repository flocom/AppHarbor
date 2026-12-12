import { Hono } from 'hono';
import { z } from 'zod';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireStepUp } from '../middleware.js';
import { actorFromRequest, audit, body, fail } from '../lib/http.js';
import * as account from '../services/account.js';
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

export function enrollmentLink(ctx: Pick<ConsoleCtx, 'env'>, code: string): string {
  // The code travels in the URL fragment: never sent to a server, a proxy log or a Referer.
  return `${ctx.env.origin}/enroll#code=${code}`;
}

/** /api/me (own passkeys and sessions) and /api/admins. */
export function accountRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();
  const stepUp = requireStepUp(ctx);

  r.get('/me', (c) => c.json(c.get('user')));

  // ---- passkeys ----

  r.get('/me/passkeys', async (c) => c.json(await account.listPasskeys(ctx, c.get('user').id)));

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
    return c.json(await account.renamePasskey(ctx, actorFromRequest(c), c.get('user').id, id, name));
  });

  r.delete('/me/passkeys/:id', stepUp, async (c) => {
    const id = credIdParam(c.req.param('id'));
    return c.json(await account.removePasskey(ctx, actorFromRequest(c), c.get('user').id, id));
  });

  // ---- sessions ----

  r.get('/me/sessions', async (c) =>
    c.json(await account.listSessions(ctx, c.get('user').id, c.get('tokenHash'))),
  );

  r.delete('/me/sessions/:id', async (c) => {
    const { tokenHash } = await account.revokeSession(
      ctx,
      actorFromRequest(c),
      c.get('user').id,
      c.req.param('id'),
    );
    return c.json({ ok: true, current: tokenHash === c.get('tokenHash') });
  });

  r.post('/me/sessions/revoke-others', async (c) =>
    c.json(await account.revokeOtherSessions(ctx, actorFromRequest(c), c.get('user').id, c.get('tokenHash'))),
  );

  // ---- admins ----

  r.get('/admins', async (c) => c.json(await account.listAdmins(ctx, c.get('user').id)));

  /** Invite (or re-invite) an admin: returns a one-time enrollment link, valid 15 minutes. */
  r.post('/admins/invite', stepUp, async (c) => {
    const input = await body(c, z.object({ email: emailSchema, display_name: displayNameSchema }));
    const { code } = await account.inviteAdmin(ctx, actorFromRequest(c), c.get('user').email, input);
    return c.json({ link: enrollmentLink(ctx, code), expires_in_seconds: 900 }, 201);
  });

  r.post('/admins/:id/disable', stepUp, async (c) => {
    await account.disableAdmin(ctx, actorFromRequest(c), c.get('user').id, c.req.param('id'));
    return c.json({ ok: true });
  });

  r.post('/admins/:id/enable', stepUp, async (c) => {
    await account.enableAdmin(ctx, actorFromRequest(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  return r;
}
