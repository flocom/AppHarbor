import { describe, expect, it } from 'vitest';
import { checkCsrf } from '../../../src/console/lib/csrf.js';
import {
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE,
  SESSION_IDLE_MS,
  STEP_UP_WINDOW_MS,
  clearSessionCookie,
  evaluateSession,
  hashToken,
  isStepUpFresh,
  isWellFormedToken,
  needsTouch,
  newToken,
  publicSessionId,
  readCookie,
  sessionCookie,
} from '../../../src/console/lib/session.js';
import { lockSeconds } from '../../../src/console/lib/store.js';

const T0 = new Date('2026-12-08T10:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const row = (lastSeenMs = 0) => ({
  created_at: T0,
  expires_at: at(SESSION_ABSOLUTE_MS),
  last_seen_at: at(lastSeenMs),
});
const user = { email: 'admin@example.com', disabled_at: null };

describe('session tokens and cookie', () => {
  it('generates 256-bit base64url tokens, stored only as sha256', () => {
    const t = newToken();
    expect(isWellFormedToken(t)).toBe(true);
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(t)).not.toContain(t);
    expect(newToken()).not.toBe(t);
    expect(publicSessionId(hashToken(t))).toHaveLength(22);
  });

  it('rejects malformed tokens', () => {
    expect(isWellFormedToken(undefined)).toBe(false);
    expect(isWellFormedToken('short')).toBe(false);
    expect(isWellFormedToken('x'.repeat(42) + '!')).toBe(false);
  });

  it('uses a __Host- cookie: Secure, HttpOnly, SameSite=Strict, Path=/, no Domain', () => {
    const c = sessionCookie('tok');
    expect(c.startsWith(`${SESSION_COOKIE}=tok;`)).toBe(true);
    expect(SESSION_COOKIE.startsWith('__Host-')).toBe(true);
    for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Max-Age=43200'])
      expect(c).toContain(attr);
    expect(c).not.toMatch(/Domain=/i);
    expect(clearSessionCookie()).toContain('Max-Age=0');
  });

  it('reads cookies', () => {
    expect(readCookie(`a=1; ${SESSION_COOKIE}=abc; b=2`, SESSION_COOKIE)).toBe('abc');
    expect(readCookie('a=1', SESSION_COOKIE)).toBeUndefined();
    expect(readCookie(undefined, SESSION_COOKIE)).toBeUndefined();
  });
});

describe('session lifecycle', () => {
  it('is valid when fresh and bound to the same Access email (case-insensitive)', () => {
    expect(evaluateSession(row(), user, 'ADMIN@example.com', at(1000))).toBe('ok');
  });
  it('expires after the idle timeout', () => {
    expect(evaluateSession(row(), user, user.email, at(SESSION_IDLE_MS - 1))).toBe('ok');
    expect(evaluateSession(row(), user, user.email, at(SESSION_IDLE_MS))).toBe('idle');
  });
  it('expires after the 12h absolute lifetime even when active', () => {
    expect(evaluateSession(row(SESSION_ABSOLUTE_MS - 1000), user, user.email, at(SESSION_ABSOLUTE_MS))).toBe(
      'expired',
    );
  });
  it('honours an earlier expires_at', () => {
    const r = { ...row(), expires_at: at(1000) };
    expect(evaluateSession(r, user, user.email, at(1000))).toBe('expired');
  });
  it('is refused for disabled users and a different Access identity', () => {
    expect(evaluateSession(row(), { ...user, disabled_at: T0 }, user.email, at(1))).toBe('disabled');
    expect(evaluateSession(row(), user, 'other@example.com', at(1))).toBe('email_mismatch');
  });
  it('touches last_seen_at at most once a minute', () => {
    expect(needsTouch(T0, at(59_000))).toBe(false);
    expect(needsTouch(T0, at(60_000))).toBe(true);
  });
});

describe('step-up window', () => {
  const now = T0.getTime();
  it('is fresh for 5 minutes after a passkey assertion', () => {
    expect(isStepUpFresh(now, now)).toBe(true);
    expect(isStepUpFresh(now - STEP_UP_WINDOW_MS + 1, now)).toBe(true);
    expect(isStepUpFresh(now - STEP_UP_WINDOW_MS, now)).toBe(false);
  });
  it('rejects missing, garbage and future values', () => {
    expect(isStepUpFresh(null, now)).toBe(false);
    expect(isStepUpFresh(undefined, now)).toBe(false);
    expect(isStepUpFresh(Number.NaN, now)).toBe(false);
    expect(isStepUpFresh(now + 60_000, now)).toBe(false);
  });
});

describe('login backoff', () => {
  it('allows 4 free failures, locks from the 5th with exponential backoff, capped at 1h', () => {
    expect(lockSeconds(4)).toBe(0);
    expect(lockSeconds(5)).toBe(30);
    expect(lockSeconds(6)).toBe(60);
    expect(lockSeconds(50)).toBe(3600);
  });
});

describe('CSRF', () => {
  const base = {
    path: '/api/apps',
    expectedOrigin: 'https://console.example.com',
    requestedWith: 'XMLHttpRequest',
    contentType: 'application/json',
    hasBody: true,
  };
  it('accepts same-origin JSON API writes', () => {
    expect(checkCsrf({ ...base, method: 'POST', origin: 'https://console.example.com' })).toBe('ok');
    expect(checkCsrf({ ...base, method: 'DELETE', secFetchSite: 'same-origin', hasBody: false })).toBe('ok');
  });
  it('rejects a foreign or missing origin on writes', () => {
    expect(checkCsrf({ ...base, method: 'POST', origin: 'https://evil.example' })).toBe('bad_origin');
    expect(checkCsrf({ ...base, method: 'POST', origin: 'null' })).toBe('bad_origin');
    expect(checkCsrf({ ...base, method: 'POST' })).toBe('bad_origin');
    expect(checkCsrf({ ...base, method: 'POST', secFetchSite: 'cross-site' })).toBe('bad_origin');
  });
  it('requires the X-Requested-With header on every API call', () => {
    expect(
      checkCsrf({ ...base, method: 'POST', origin: base.expectedOrigin, requestedWith: undefined }),
    ).toBe('missing_header');
    expect(checkCsrf({ ...base, method: 'GET', requestedWith: undefined })).toBe('missing_header');
  });
  it('refuses form-encoded bodies', () => {
    expect(
      checkCsrf({
        ...base,
        method: 'POST',
        origin: base.expectedOrigin,
        contentType: 'application/x-www-form-urlencoded',
      }),
    ).toBe('bad_content_type');
  });
  it('refuses cross-site GETs to the API but allows page navigations', () => {
    expect(checkCsrf({ ...base, method: 'GET', secFetchSite: 'cross-site' })).toBe('bad_origin');
    expect(
      checkCsrf({
        method: 'GET',
        path: '/apps',
        expectedOrigin: base.expectedOrigin,
        secFetchSite: 'cross-site',
      }),
    ).toBe('ok');
  });
});
