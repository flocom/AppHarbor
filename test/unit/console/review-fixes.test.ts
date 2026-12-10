import { describe, expect, it } from 'vitest';
import { buildUnconfiguredApp } from '../../../src/console/app.js';
import { guardRedis, RedisUnavailableError } from '../../../src/console/lib/redis-guard.js';
import { parseAppLogEntry } from '../../../src/console/lib/status.js';
import { isUpdaterPaused } from '../../../src/console/lib/updates.js';
import { staticRoutes } from '../../../src/console/static.js';
import {
  branchSchema,
  createAppSchema,
  envChangeSchema,
  REF_RE,
} from '../../../src/console/lib/validation.js';

describe('runtime log entries (untrusted app output)', () => {
  it('parses the deployer format "<ISO> <stream> <line>"', () => {
    expect(parseAppLogEntry('2026-12-08T10:00:00.123456789Z stderr boom: failed')).toEqual({
      ts: '2026-12-08T10:00:00.123Z',
      stream: 'stderr',
      line: 'boom: failed',
    });
    expect(parseAppLogEntry('2026-12-08T10:00:00Z stdout ').line).toBe('');
  });

  it('never throws on a JSON line with an invalid timestamp', () => {
    expect(parseAppLogEntry('{"ts":"not a date","line":"x"}')).toEqual({
      ts: null,
      stream: 'stdout',
      line: 'x',
    });
    expect(parseAppLogEntry('{"ts":1e999,"line":"x"}').ts).toBeNull();
  });
});

describe('console input rules = deployer rules (src/platform/shared)', () => {
  const app = (slug: string) => ({ name: 'A', slug, repo_full_name: 'octo/app' });

  it('refuses reserved slugs and "--" (the deployer would never route them)', () => {
    for (const slug of ['console', 'api', 'admin', 'www', 'my--app'])
      expect(createAppSchema.safeParse(app(slug)).success).toBe(false);
    expect(createAppSchema.safeParse(app('my-app')).success).toBe(true);
  });

  it('refuses platform-reserved variable names and NUL bytes, but allows deleting old ones', () => {
    for (const key of ['PORT', 'DATABASE_URL', 'NODE_ENV', 'APPHARBOR_APP_SLUG'])
      expect(envChangeSchema.safeParse({ set: [{ key, value: 'x', is_secret: false }] }).success).toBe(false);
    expect(
      envChangeSchema.safeParse({ set: [{ key: 'MY_KEY', value: 'a\0b', is_secret: false }] }).success,
    ).toBe(false);
    // 32 KiB is a byte limit (multi-byte characters count for more than one).
    expect(
      envChangeSchema.safeParse({ set: [{ key: 'K', value: 'é'.repeat(20_000), is_secret: false }] }).success,
    ).toBe(false);
    expect(envChangeSchema.safeParse({ delete: ['DATABASE_URL'] }).success).toBe(true);
  });

  it('refuses branches and refs the deployer refuses (leading "-", hidden segments)', () => {
    for (const b of ['-x', 'feat/.hidden', '.git']) expect(branchSchema.safeParse(b).success).toBe(false);
    expect(branchSchema.safeParse('feature/new-ui').success).toBe(true);
    expect(REF_RE.test('--upload-pack=x')).toBe(false);
    expect(REF_RE.test('v1.2.3')).toBe(true);
  });
});

describe('updater pause detection', () => {
  const at = (s: string) => new Date(s);
  const row = (state: string, updated: string) => ({ state: { state }, updated_at: at(updated) });

  it('trusts an explicit paused state', () => {
    expect(isUpdaterPaused(row('paused', '2026-12-08T10:00:00Z'), undefined)).toBe(true);
  });

  it('sees the pause from the refused job when a later check reset the state to idle', () => {
    const refused = { status: 'failed', result: { paused: true }, finished_at: at('2026-12-08T10:00:01Z') };
    expect(isUpdaterPaused(row('idle', '2026-12-08T10:00:00Z'), refused)).toBe(true);
    // A host run republished the state afterwards: that one wins.
    expect(isUpdaterPaused(row('idle', '2026-12-08T12:00:00Z'), refused)).toBe(false);
    expect(isUpdaterPaused(row('idle', '2026-12-08T10:00:00Z'), { ...refused, result: {} })).toBe(false);
  });
});

describe('bounded Redis calls', () => {
  it('fails at once while the client is reconnecting', async () => {
    let called = false;
    await expect(
      guardRedis({ status: 'reconnecting' } as never, async () => {
        called = true;
      }),
    ).rejects.toBeInstanceOf(RedisUnavailableError);
    expect(called).toBe(false);
  });

  it('times out a command that does not answer', async () => {
    const started = Date.now();
    await expect(
      guardRedis({ status: 'ready' } as never, () => new Promise(() => undefined), 50),
    ).rejects.toBeInstanceOf(RedisUnavailableError);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('unconfigured console (e.g. CF_ACCESS_AUD missing)', () => {
  it('stays healthy for the orchestrator but refuses everything else, with security headers', async () => {
    const app = buildUnconfiguredApp();
    const health = await app.request('/healthz');
    expect(health.status).toBe(200);
    for (const path of ['/', '/api/auth/status', '/assets/x.js']) {
      const res = await app.request(path);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'console_not_configured' });
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('x-frame-options')).toBe('DENY');
    }
  });
});

describe('static assets', () => {
  it('are never stored by a shared cache (the console sits behind Access)', async () => {
    const app = staticRoutes({
      index: '<!doctype html>',
      assets: new Map([['app-abc.js', { body: Buffer.from('x'), type: 'text/javascript' }]]),
    });
    const res = await app.request('/assets/app-abc.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect((await app.request('/')).headers.get('cache-control')).toBe('no-store');
  });
});
