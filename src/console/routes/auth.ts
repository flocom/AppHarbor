import { Hono } from 'hono';
import { z } from 'zod';
import { hitRateLimit } from '../../lib/rate-limit.js';
import type { ConsoleCtx } from '../context.js';
import type { ConsoleHonoEnv } from '../types.js';
import { requireSession } from '../middleware.js';
import { audit, body, fail, type C } from '../lib/http.js';
import {
  MAX_SESSIONS_PER_USER,
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE,
  SESSION_IDLE_MS,
  clearSessionCookie,
  evaluateSession,
  hashToken,
  isStepUpFresh,
  isWellFormedToken,
  newToken,
  readCookie,
  sessionCookie,
} from '../lib/session.js';
import {
  clearFailures,
  clearStepUp,
  consumeEnrollment,
  isLocked,
  isWellFormedCode,
  markStepUp,
  peekEnrollment,
  recordFailure,
  stepUpAt,
} from '../lib/store.js';
import {
  authenticationOptions,
  registrationOptions,
  verifyAuthentication,
  verifyRegistration,
} from '../lib/webauthn.js';
import { passkeyNameSchema } from '../lib/validation.js';
import { guardRedis } from '../lib/redis-guard.js';

/** Opaque WebAuthn JSON from @simplewebauthn/browser; validated by the library itself. */
export const credentialJson = z
  .object({ id: z.string().max(1024), rawId: z.string().max(1024), type: z.literal('public-key') })
  .passthrough();

export async function activeUserByEmail(ctx: ConsoleCtx, email: string) {
  return ctx.db
    .selectFrom('admin_users')
    .select(['id', 'email', 'display_name', 'disabled_at'])
    .where('email', '=', email)
    .where('disabled_at', 'is', null)
    .executeTakeFirst();
}

export async function passkeysOf(ctx: ConsoleCtx, userId: string) {
  return ctx.db
    .selectFrom('admin_passkeys')
    .select(['credential_id', 'public_key', 'counter', 'transports', 'name', 'created_at', 'last_used_at'])
    .where('user_id', '=', userId)
    .orderBy('created_at')
    .execute();
}

export async function loginGuard(ctx: ConsoleCtx, c: C): Promise<void> {
  const email = c.get('accessEmail');
  // Fail closed: without Redis there is no challenge store either (503 via app.onError).
  const rl = await guardRedis(ctx.redis, () =>
    hitRateLimit(
      ctx.redis,
      'console-login',
      `${email}|${c.get('ip')}`,
      ctx.env.CONSOLE_LOGIN_RATE_LIMIT_PER_MINUTE,
    ),
  );
  if (!rl.allowed) {
    c.header('retry-after', String(rl.retryAfter));
    fail(429, 'rate_limited');
  }
  const locked = await isLocked(ctx.redis, email);
  if (locked > 0) {
    c.header('retry-after', String(locked));
    fail(429, 'locked', { retry_after: locked });
  }
}

export async function failed(ctx: ConsoleCtx, c: C, action: string): Promise<never> {
  const n = await recordFailure(ctx.redis, c.get('accessEmail'));
  c.get('log').warn({ action, failures: n }, 'passkey verification failed');
  await audit(ctx, c, `auth.${action}_failed`, { failures: n });
  fail(401, 'verification_failed');
}

/**
 * Delete sessions that can no longer be used (absolute lifetime reached or idle too long).
 * Run periodically by the server so the table never keeps dead rows (it is also bounded per
 * user by MAX_SESSIONS_PER_USER).
 */
export async function sweepSessions(ctx: ConsoleCtx): Promise<number> {
  const now = ctx.now();
  const res = await ctx.db
    .deleteFrom('admin_sessions')
    .where((eb) =>
      eb.or([
        eb('expires_at', '<=', now),
        eb('last_seen_at', '<=', new Date(now.getTime() - SESSION_IDLE_MS)),
      ]),
    )
    .executeTakeFirst();
  return Number(res.numDeletedRows);
}

/** New session: fresh random token (no fixation), old/expired sessions of the user trimmed. */
export async function createSession(ctx: ConsoleCtx, c: C, userId: string): Promise<string> {
  const token = newToken();
  const tokenHash = hashToken(token);
  const now = ctx.now();
  await ctx.db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom('admin_sessions')
      .where('user_id', '=', userId)
      .where('expires_at', '<=', now)
      .execute();
    await trx
      .insertInto('admin_sessions')
      .values({
        token_hash: tokenHash,
        user_id: userId,
        created_at: now,
        last_seen_at: now,
        expires_at: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
        ip: c.get('ip'),
        user_agent: (c.req.header('user-agent') ?? '').slice(0, 300),
      })
      .execute();
    const keep = await trx
      .selectFrom('admin_sessions')
      .select('token_hash')
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .limit(MAX_SESSIONS_PER_USER)
      .execute();
    await trx
      .deleteFrom('admin_sessions')
      .where('user_id', '=', userId)
      .where(
        'token_hash',
        'not in',
        keep.map((k) => k.token_hash),
      )
      .execute();
  });
  // The passkey assertion that created the session also counts as a fresh step-up (best effort:
  // without it the first sensitive action simply asks for the passkey again).
  await markStepUp(ctx.redis, tokenHash, now.getTime()).catch(() => undefined);
  c.header('set-cookie', sessionCookie(token));
  return tokenHash;
}

export function authRoutes(ctx: ConsoleCtx) {
  const r = new Hono<ConsoleHonoEnv>();

  /** Who am I? 403 for an Access identity that is not an active admin. */
  r.get('/status', async (c) => {
    const email = c.get('accessEmail');
    const user = await activeUserByEmail(ctx, email);
    if (!user) return c.json({ error: 'forbidden', email }, 403);
    const keys = await passkeysOf(ctx, user.id);
    let authenticated = false;
    let stepUpFresh = false;
    const token = readCookie(c.req.header('cookie'), SESSION_COOKIE);
    if (isWellFormedToken(token)) {
      const s = await ctx.db
        .selectFrom('admin_sessions')
        .select(['token_hash', 'created_at', 'expires_at', 'last_seen_at'])
        .where('token_hash', '=', hashToken(token))
        .where('user_id', '=', user.id)
        .executeTakeFirst();
      const now = ctx.now();
      if (s) {
        authenticated = evaluateSession(s, { email: user.email, disabled_at: null }, email, now) === 'ok';
        if (authenticated)
          stepUpFresh = isStepUpFresh(
            await stepUpAt(ctx.redis, s.token_hash).catch(() => null),
            now.getTime(),
          );
      }
    }
    return c.json({
      email: user.email,
      display_name: user.display_name,
      has_passkeys: keys.length > 0,
      authenticated,
      step_up_fresh: stepUpFresh,
      rp_id: ctx.env.rpId,
    });
  });

  // ---- login (passkey assertion) ----

  r.post('/login/options', async (c) => {
    await loginGuard(ctx, c);
    const user = await activeUserByEmail(ctx, c.get('accessEmail'));
    if (!user) fail(403, 'forbidden');
    const keys = await passkeysOf(ctx, user.id);
    if (!keys.length) fail(409, 'no_passkey');
    return c.json(await authenticationOptions(ctx, 'login', user.email, keys));
  });

  r.post('/login/verify', async (c) => {
    await loginGuard(ctx, c);
    const { response } = await body(c, z.object({ response: credentialJson }));
    const user = await activeUserByEmail(ctx, c.get('accessEmail'));
    if (!user) fail(403, 'forbidden');
    const ok = await verifyAuthentication(ctx, 'login', user, response as never);
    if (!ok) return failed(ctx, c, 'login');
    await clearFailures(ctx.redis, user.email);
    await createSession(ctx, c, user.id);
    c.set('user', { id: user.id, email: user.email, display_name: user.display_name });
    await audit(ctx, c, 'auth.login', { credential: ok.credentialId.slice(0, 16) });
    return c.json({ ok: true });
  });

  // ---- enrollment with a one-time code (first admin via CLI, later admins via invite) ----

  r.post('/enroll/options', async (c) => {
    await loginGuard(ctx, c);
    const { code } = await body(c, z.object({ code: z.string().max(100) }));
    const email = c.get('accessEmail');
    const enrollment = isWellFormedCode(code) ? await peekEnrollment(ctx.redis, code) : null;
    // Generic error: never tell which part (code, email, user) was wrong.
    if (!enrollment || enrollment.email !== email) return failed(ctx, c, 'enroll');
    const user = await activeUserByEmail(ctx, email);
    if (!user) fail(403, 'forbidden');
    const keys = await passkeysOf(ctx, user.id);
    return c.json(await registrationOptions(ctx, 'enroll', user, keys));
  });

  r.post('/enroll/verify', async (c) => {
    await loginGuard(ctx, c);
    const input = await body(
      c,
      z.object({ code: z.string().max(100), response: credentialJson, name: passkeyNameSchema.optional() }),
    );
    const email = c.get('accessEmail');
    const user = await activeUserByEmail(ctx, email);
    if (!user) fail(403, 'forbidden');
    const reg = await verifyRegistration(ctx, 'enroll', email, input.response as never);
    if (!reg) return failed(ctx, c, 'enroll');
    // The code is consumed only now, atomically: it cannot be used twice.
    const enrollment = await consumeEnrollment(ctx.redis, input.code);
    if (!enrollment || enrollment.email !== email) return failed(ctx, c, 'enroll');
    await ctx.db
      .insertInto('admin_passkeys')
      .values({
        credential_id: reg.credentialId,
        user_id: user.id,
        public_key: reg.publicKey,
        counter: String(reg.counter),
        transports: reg.transports,
        name: input.name ?? 'passkey',
        last_used_at: ctx.now(),
      })
      .execute()
      .catch((e: unknown) => {
        // The same authenticator credential registered twice (another admin's or a retry).
        if ((e as { code?: string }).code === '23505') fail(409, 'passkey_exists');
        throw e;
      });
    await clearFailures(ctx.redis, email);
    await createSession(ctx, c, user.id);
    c.set('user', { id: user.id, email: user.email, display_name: user.display_name });
    await audit(ctx, c, 'auth.passkey_enrolled', {
      credential: reg.credentialId.slice(0, 16),
      invited_by: enrollment.by,
    });
    return c.json({ ok: true });
  });

  r.post('/logout', async (c) => {
    const token = readCookie(c.req.header('cookie'), SESSION_COOKIE);
    if (isWellFormedToken(token)) {
      const tokenHash = hashToken(token);
      const del = await ctx.db
        .deleteFrom('admin_sessions')
        .where('token_hash', '=', tokenHash)
        .executeTakeFirst();
      // The session row is gone, so a leftover step-up mark (5 min TTL) is useless: best effort.
      await clearStepUp(ctx.redis, tokenHash).catch(() => undefined);
      if (Number(del.numDeletedRows) > 0) await audit(ctx, c, 'auth.logout');
    }
    c.header('set-cookie', clearSessionCookie());
    return c.json({ ok: true });
  });

  // ---- step-up (re-authentication for sensitive actions) ----

  r.post('/stepup/options', requireSession(ctx), async (c) => {
    await loginGuard(ctx, c);
    const user = c.get('user');
    const keys = await passkeysOf(ctx, user.id);
    if (!keys.length) fail(409, 'no_passkey');
    return c.json(await authenticationOptions(ctx, 'stepup', user.email, keys));
  });

  r.post('/stepup/verify', requireSession(ctx), async (c) => {
    await loginGuard(ctx, c);
    const { response } = await body(c, z.object({ response: credentialJson }));
    const user = c.get('user');
    const ok = await verifyAuthentication(ctx, 'stepup', user, response as never);
    if (!ok) return failed(ctx, c, 'stepup');
    await clearFailures(ctx.redis, user.email);
    await markStepUp(ctx.redis, c.get('tokenHash'), ctx.now().getTime());
    await audit(ctx, c, 'auth.step_up');
    return c.json({ ok: true });
  });

  return r;
}
