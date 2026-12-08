import { describe, expect, it } from 'vitest';
import { loadConsoleEnv } from '../../../src/console/env.js';
import {
  appHostname,
  createAppSchema,
  envChangeSchema,
  githubTokenSchema,
  isSafeRelativePath,
  isValidEnvKey,
  isValidRepo,
  isValidSlug,
  slugify,
} from '../../../src/console/lib/validation.js';
import { parseGithubExpiration, tokenType } from '../../../src/console/lib/github.js';

describe('slug / env key / repo rules', () => {
  it('validates slugs', () => {
    for (const s of ['abc', 'my-app', 'a1b', 'x'.repeat(40)]) expect(isValidSlug(s)).toBe(true);
    for (const s of ['ab', '1abc', 'abc-', 'Abc', 'a_b', 'x'.repeat(41), '-abc', 'a.b'])
      expect(isValidSlug(s)).toBe(false);
  });
  it('validates env keys', () => {
    for (const k of ['A', '_X', 'DATABASE_URL', 'K' + '1'.repeat(127)]) expect(isValidEnvKey(k)).toBe(true);
    for (const k of ['', 'a', '1A', 'A-B', 'A B', 'K' + '1'.repeat(128)])
      expect(isValidEnvKey(k)).toBe(false);
  });
  it('validates repositories', () => {
    expect(isValidRepo('flocom/app-one')).toBe(true);
    for (const r of ['flocom', 'a/b/c', '../x', 'a/..', 'a b/c']) expect(isValidRepo(r)).toBe(false);
  });
  it('builds the hostname', () => {
    expect(appHostname('my-app', 'apps.example.com')).toBe('my-app.apps.example.com');
  });
  it('rejects path traversal', () => {
    expect(isSafeRelativePath('apps/web')).toBe(true);
    for (const p of ['../x', '/abs', 'a/../../b', 'a\\b']) expect(isSafeRelativePath(p)).toBe(false);
  });
  it('slugifies names', () => {
    expect(isValidSlug(slugify('My Great App!'))).toBe(true);
  });
});

describe('API schemas', () => {
  it('requires name, slug and repository on create and rejects unknown fields', () => {
    expect(createAppSchema.safeParse({ name: 'A', slug: 'my-app', repo_full_name: 'o/r' }).success).toBe(
      true,
    );
    expect(createAppSchema.safeParse({ name: 'A', slug: 'my-app' }).success).toBe(false);
    expect(
      createAppSchema.safeParse({ name: 'A', slug: 'my-app', repo_full_name: 'o/r', evil: 1 }).success,
    ).toBe(false);
  });
  it('validates env changes', () => {
    expect(
      envChangeSchema.safeParse({ set: [{ key: 'A_B', value: 'x', is_secret: true }], delete: [] }).success,
    ).toBe(true);
    expect(
      envChangeSchema.safeParse({ set: [{ key: 'bad-key', value: 'x', is_secret: true }] }).success,
    ).toBe(false);
  });
  it('accepts only GitHub token formats', () => {
    expect(githubTokenSchema.safeParse('github_pat_' + 'A'.repeat(60)).success).toBe(true);
    expect(githubTokenSchema.safeParse('ghp_' + 'a'.repeat(36)).success).toBe(true);
    expect(githubTokenSchema.safeParse('hunter2').success).toBe(false);
  });
});

describe('GitHub helpers', () => {
  it('parses the token expiration header', () => {
    expect(parseGithubExpiration('2026-03-10 18:34:21 UTC')).toBe('2026-03-10T18:34:21.000Z');
    expect(parseGithubExpiration('2026-03-10 18:34:21 +0100')).toBe('2026-03-10T17:34:21.000Z');
    expect(parseGithubExpiration('garbage')).toBeNull();
    expect(parseGithubExpiration(null)).toBeNull();
  });
  it('detects token types', () => {
    expect(tokenType('github_pat_x')).toBe('fine-grained');
    expect(tokenType('ghp_x')).toBe('classic');
  });
});

describe('console environment', () => {
  const base = {
    CONSOLE_HOSTNAME: 'console.example.com',
    PLATFORM_BASE_DOMAIN: 'apps.example.com',
    DATABASE_URL: 'postgres://x',
    REDIS_URL: 'redis://x',
    TOKEN_ENCRYPTION_KEYS: 'k1:abc',
  };
  it('requires Cloudflare Access settings by default', () => {
    expect(() => loadConsoleEnv({ ...base, NODE_ENV: 'production' })).toThrow(/CF_ACCESS/);
    const env = loadConsoleEnv({
      ...base,
      NODE_ENV: 'production',
      CF_ACCESS_TEAM_DOMAIN: 'https://acme.cloudflareaccess.com/',
      CF_ACCESS_AUD: 'a'.repeat(64),
    });
    expect(env.CF_ACCESS_TEAM_DOMAIN).toBe('acme.cloudflareaccess.com');
    expect(env.origin).toBe('https://console.example.com');
    expect(env.rpId).toBe('console.example.com');
    expect(env.accessDisabled).toBe(false);
  });
  it('refuses the insecure dev flags in production', () => {
    const insecure = { ...base, CONSOLE_DEV_INSECURE_NO_ACCESS: '1', CONSOLE_DEV_ACCESS_EMAIL: 'a@b.co' };
    expect(() => loadConsoleEnv({ ...insecure, NODE_ENV: 'production' })).toThrow(/refused/);
    expect(loadConsoleEnv({ ...insecure, NODE_ENV: 'development' }).accessDisabled).toBe(true);
    expect(() =>
      loadConsoleEnv({
        ...base,
        NODE_ENV: 'production',
        CF_ACCESS_TEAM_DOMAIN: 'acme.cloudflareaccess.com',
        CF_ACCESS_AUD: 'a'.repeat(64),
        CONSOLE_DEV_ORIGIN: 'http://localhost:3100',
      }),
    ).toThrow(/refused/);
  });
  it('rejects a hostname with a scheme', () => {
    expect(() => loadConsoleEnv({ ...base, CONSOLE_HOSTNAME: 'https://console.example.com' })).toThrow();
  });
});
