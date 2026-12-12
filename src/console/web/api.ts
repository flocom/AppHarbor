import { startAuthentication } from '@simplewebauthn/browser';

/** JSON API client: same-origin, custom CSRF header, transparent step-up re-authentication. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public data: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

let onLoggedOut: () => void = () => undefined;
export function setLoggedOutHandler(fn: () => void) {
  onLoggedOut = fn;
}
/** Called when the Cloudflare Access session is gone (the page must be reloaded to sign in). */
let onAccessExpired: () => void = () => undefined;
export function setAccessExpiredHandler(fn: () => void) {
  onAccessExpired = fn;
}

async function raw<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'x-requested-with': 'XMLHttpRequest',
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    // An expired Cloudflare Access session answers with a redirect to the Access login page:
    // following it cross-origin would only produce an opaque "Failed to fetch".
    redirect: 'manual',
  });
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400))
    throw new ApiError(401, 'access_expired');
  const text = await res.text();
  let data: Record<string, unknown>;
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok)
    throw new ApiError(res.status, typeof data.error === 'string' ? data.error : `http_${res.status}`, data);
  return data as T;
}

type AuthOptions = Parameters<typeof startAuthentication>[0]['optionsJSON'];

/** Passkey re-authentication (step-up), valid 5 minutes on the server. */
export async function stepUp(): Promise<void> {
  const optionsJSON = await raw<AuthOptions>('POST', '/auth/stepup/options', {});
  const response = await startAuthentication({ optionsJSON });
  await raw('POST', '/auth/stepup/verify', { response });
}

/**
 * Passkey confirmation bound to ONE object (an MCP approval or an OAuth consent): the server
 * issues a challenge for that object only and executes on the verified assertion.
 */
export async function confirmWithPasskey<T>(optionsPath: string, confirmPath: string): Promise<T> {
  const optionsJSON = await raw<AuthOptions>('POST', optionsPath, {});
  const response = await startAuthentication({ optionsJSON });
  return raw<T>('POST', confirmPath, { response });
}

export async function api<T = Record<string, unknown>>(
  method: Method,
  path: string,
  body?: unknown,
): Promise<T> {
  try {
    return await raw<T>(method, path, body);
  } catch (e) {
    if (e instanceof ApiError && e.status === 403 && e.code === 'step_up_required') {
      await stepUp();
      return raw<T>(method, path, body);
    }
    if (e instanceof ApiError && e.status === 401 && e.code === 'login_required') onLoggedOut();
    if (
      e instanceof ApiError &&
      e.status === 401 &&
      (e.code === 'access_expired' || e.code === 'unauthorized')
    )
      onAccessExpired();
    throw e;
  }
}

export const get = <T>(p: string) => api<T>('GET', p);
export const post = <T>(p: string, b: unknown = {}) => api<T>('POST', p, b);
export const put = <T>(p: string, b: unknown) => api<T>('PUT', p, b);
export const patch = <T>(p: string, b: unknown) => api<T>('PATCH', p, b);
export const del = <T>(p: string) => api<T>('DELETE', p);

const MESSAGES: Record<string, string> = {
  invalid_input: 'Some fields are invalid.',
  invalid_json: 'Invalid request.',
  verification_failed: 'Passkey verification failed.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
  locked: 'Too many failed attempts. Try again later.',
  forbidden: 'You are not allowed to do this.',
  unauthorized: 'Not authenticated by Cloudflare Access.',
  not_found: 'Not found.',
  slug_taken: 'This slug is already used.',
  confirmation_mismatch: 'The confirmation text does not match.',
  last_passkey: 'You cannot remove your last passkey.',
  last_admin: 'You cannot disable the last active admin.',
  cannot_disable_self: 'You cannot disable yourself.',
  github_token_invalid: 'GitHub rejected this token.',
  github_token_missing: 'Configure a GitHub token in Settings first.',
  github_unavailable: 'GitHub is unreachable right now.',
  not_rollbackable: 'This deployment cannot be rolled back to.',
  already_current: 'This deployment is already live.',
  no_current_deployment: 'The app has no live deployment yet.',
  already_queued: 'A job of this kind is already queued or running.',
  internal_error: 'Something went wrong. Check the server logs.',
  duplicate_key: 'The same key appears twice.',
  admin_disabled: 'This admin is disabled; enable it first.',
  no_passkey: 'No passkey registered.',
  too_many_passkeys: 'Too many passkeys registered.',
  login_required: 'Your session has expired. Sign in again.',
  update_in_progress: 'An update job is already queued or running.',
  updater_paused: 'The updater is paused. Use "Update anyway" to override.',
  unknown_component: 'Unknown component.',
  access_expired: 'Your Cloudflare Access session has expired. Reload the page to sign in again.',
  service_unavailable: 'A platform service (Redis) is unavailable right now. Try again in a moment.',
  console_not_configured: 'The console is not configured yet (see the server logs).',
  app_deleting: 'This app is being deleted.',
  app_changed: 'The app this request was made for no longer exists under this slug.',
  deletion_in_progress: 'A deletion of this app is already queued or running.',
  passkey_exists: 'This passkey is already registered.',
  too_many_env_vars: 'Too many environment variables (200 at most).',
  step_up_required: 'Confirm with your passkey to continue.',
  not_pending: 'This request is no longer pending.',
  not_your_approval: 'Only the admin who authorized this connector can approve its requests.',
  client_gone: 'This connector registration no longer exists. Start the connection again from Claude.',
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    let msg = MESSAGES[e.code] ?? `Request failed (${e.code}).`;
    const issues = e.data.issues as { path: string; message: string }[] | undefined;
    if (issues?.length) msg += ' ' + issues.map((i) => `${i.path || 'input'}: ${i.message}`).join('; ');
    if (typeof e.data.reason === 'string') msg += ` ${e.data.reason}`;
    return msg;
  }
  if (e instanceof Error && e.name === 'NotAllowedError')
    return 'The passkey prompt was cancelled or timed out.';
  return e instanceof Error ? e.message : String(e);
}
