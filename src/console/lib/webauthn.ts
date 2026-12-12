import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { ConsoleCtx } from '../context.js';
import type { ChallengePurpose } from './store.js';
import { saveChallenge, takeChallenge } from './store.js';

/**
 * WebAuthn ceremonies (passkeys, second factor). User verification is REQUIRED (biometric /
 * PIN), RP ID = CONSOLE_HOSTNAME, origin = https://CONSOLE_HOSTNAME. Challenges live in Redis
 * for 5 minutes and are single use. Signature counters are checked by the library and stored.
 */
const RP_NAME = 'AppHarbor console';
const TIMEOUT_MS = 120_000;

export interface PasskeyRow {
  credential_id: string;
  public_key: Buffer;
  counter: string;
  transports: string[];
}

function uuidBytes(id: string): Uint8Array<ArrayBuffer> {
  const hex = id.replace(/-/g, '');
  const out = new Uint8Array(new ArrayBuffer(16));
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function registrationOptions(
  ctx: ConsoleCtx,
  purpose: Extract<ChallengePurpose, 'enroll' | 'add-passkey'>,
  user: { id: string; email: string; display_name: string },
  existing: PasskeyRow[],
) {
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: ctx.env.rpId,
    userName: user.email,
    userID: uuidBytes(user.id),
    userDisplayName: user.display_name,
    timeout: TIMEOUT_MS,
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: p.credential_id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
  });
  await saveChallenge(ctx.redis, purpose, user.email, options.challenge);
  return options;
}

export async function verifyRegistration(
  ctx: ConsoleCtx,
  purpose: Extract<ChallengePurpose, 'enroll' | 'add-passkey'>,
  email: string,
  response: RegistrationResponseJSON,
) {
  const expectedChallenge = await takeChallenge(ctx.redis, purpose, email);
  if (!expectedChallenge) return null;
  try {
    const v = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: ctx.env.origin,
      expectedRPID: ctx.env.rpId,
      requireUserVerification: true,
    });
    if (!v.verified || !v.registrationInfo.userVerified) return null;
    const cred = v.registrationInfo.credential;
    return {
      credentialId: cred.id,
      publicKey: Buffer.from(cred.publicKey),
      counter: cred.counter,
      transports: (cred.transports ?? []).filter((t) => /^[a-z-]{1,20}$/.test(t)),
    };
  } catch {
    return null;
  }
}

export async function authenticationOptions(
  ctx: ConsoleCtx,
  purpose: Extract<ChallengePurpose, 'login' | 'stepup' | 'confirm'>,
  email: string,
  passkeys: PasskeyRow[],
  binding?: string,
) {
  const options = await generateAuthenticationOptions({
    rpID: ctx.env.rpId,
    allowCredentials: passkeys.map((p) => ({ id: p.credential_id, transports: p.transports })),
    userVerification: 'required',
    timeout: TIMEOUT_MS,
  });
  await saveChallenge(ctx.redis, purpose, challengeSubject(purpose, email, binding), options.challenge);
  return options;
}

/**
 * 'confirm' assertions approve ONE object (an MCP approval, an OAuth consent): the challenge is
 * stored under that object, so an assertion made for one can never be replayed for another.
 */
function challengeSubject(purpose: ChallengePurpose, email: string, binding?: string): string {
  if (purpose !== 'confirm') return email;
  if (!binding || !/^[a-z]+:[A-Za-z0-9_-]{1,64}$/.test(binding)) throw new Error('confirm needs a binding');
  return `${email}#${binding}`;
}

/**
 * Verify an assertion against one of the user's passkeys and persist the new counter
 * (compare-and-set so two concurrent uses of a cloned key cannot both pass).
 */
export async function verifyAuthentication(
  ctx: ConsoleCtx,
  purpose: Extract<ChallengePurpose, 'login' | 'stepup' | 'confirm'>,
  user: { id: string; email: string },
  response: AuthenticationResponseJSON,
  binding?: string,
): Promise<{ credentialId: string } | null> {
  const expectedChallenge = await takeChallenge(
    ctx.redis,
    purpose,
    challengeSubject(purpose, user.email, binding),
  );
  if (!expectedChallenge) return null;
  if (typeof response?.id !== 'string' || response.id.length > 1024) return null;
  const pk = await ctx.db
    .selectFrom('admin_passkeys')
    .selectAll()
    .where('credential_id', '=', response.id)
    .where('user_id', '=', user.id)
    .executeTakeFirst();
  if (!pk) return null;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: ctx.env.origin,
      expectedRPID: ctx.env.rpId,
      requireUserVerification: true,
      credential: {
        id: pk.credential_id,
        publicKey: new Uint8Array(pk.public_key),
        counter: Number(pk.counter),
        transports: pk.transports,
      },
    });
    if (!v.verified || !v.authenticationInfo.userVerified) return null;
    const res = await ctx.db
      .updateTable('admin_passkeys')
      .set({ counter: String(v.authenticationInfo.newCounter), last_used_at: ctx.now() })
      .where('credential_id', '=', pk.credential_id)
      .where('counter', '=', pk.counter)
      .executeTakeFirst();
    if (Number(res.numUpdatedRows) !== 1) return null;
    return { credentialId: pk.credential_id };
  } catch {
    return null;
  }
}
