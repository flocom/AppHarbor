import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isLoopbackRedirect, loadMcpEnv } from '../../src/mcp/env.js';
import {
  hashSecret,
  isWellFormedSecret,
  newSecret,
  redirectWith,
  verifyPkce,
} from '../../src/mcp/oauth/grants.js';
import { isAllowedRedirect, normalizeResource, redirectMatches } from '../../src/mcp/oauth/routes.js';
import { redactArgs, untrusted } from '../../src/mcp/tools.js';
import type { McpCtx } from '../../src/mcp/context.js';

const base = {
  NODE_ENV: 'production',
  CONSOLE_HOSTNAME: 'console.example.com',
  PLATFORM_BASE_DOMAIN: 'example.com',
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
  TOKEN_ENCRYPTION_KEYS: 'k1:x',
};

describe('MCP environment', () => {
  it('serves the MCP server under /mcp of the console host: issuer, resource and Host', () => {
    const env = loadMcpEnv(base);
    expect(env.host).toBe('console.example.com');
    expect(env.issuer).toBe('https://console.example.com/mcp');
    expect(env.resource).toBe('https://console.example.com/mcp');
    expect(env.consoleOrigin).toBe('https://console.example.com');
    expect(loadMcpEnv({ ...base, CONSOLE_HOSTNAME: 'Console.Example.COM' }).host).toBe('console.example.com');
    expect(env.allowLoopback).toBe(false);
    expect(env.MCP_ALLOWED_REDIRECT_URIS).toContain('https://claude.ai/api/mcp/auth_callback');
  });

  it('ignores a leftover MCP_HOSTNAME (the former dedicated hostname)', () => {
    for (const v of ['mcp.example.com', 'console.example.com', 'https://not a hostname', '']) {
      const env = loadMcpEnv({ ...base, MCP_HOSTNAME: v });
      expect(env.issuer).toBe('https://console.example.com/mcp');
      expect(env).not.toHaveProperty('MCP_HOSTNAME');
    }
  });

  it('refuses unsafe configurations', () => {
    expect(() => loadMcpEnv({ ...base, CONSOLE_HOSTNAME: undefined })).toThrow(/CONSOLE_HOSTNAME/);
    expect(() => loadMcpEnv({ ...base, CONSOLE_HOSTNAME: 'https://console.example.com' })).toThrow();
    expect(() => loadMcpEnv({ ...base, CONSOLE_HOSTNAME: 'console.example.com:8443' })).toThrow();
    expect(() => loadMcpEnv({ ...base, MCP_ALLOWED_REDIRECT_URIS: 'http://claude.ai/cb' })).toThrow();
    expect(() => loadMcpEnv({ ...base, MCP_ALLOWED_ORIGINS: 'https://claude.ai/path' })).toThrow();
    expect(() => loadMcpEnv({ ...base, GITHUB_API_BASE: 'https://github.test' })).toThrow();
  });
});

describe('redirect URIs', () => {
  const ctx = (allowLoopback: boolean) =>
    ({
      env: { MCP_ALLOWED_REDIRECT_URIS: ['https://claude.ai/api/mcp/auth_callback'], allowLoopback },
    }) as unknown as McpCtx;

  it('matches the allow-list exactly', () => {
    expect(isAllowedRedirect(ctx(false), 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    for (const u of [
      'https://claude.ai/api/mcp/auth_callback/',
      'https://claude.ai/api/mcp/auth_callback?x=1',
      'https://claude.ai.evil.com/api/mcp/auth_callback',
      'http://127.0.0.1:1234/cb',
    ])
      expect(isAllowedRedirect(ctx(false), u), u).toBe(false);
  });

  it('accepts loopback (any port) only when allowed', () => {
    expect(isLoopbackRedirect('http://127.0.0.1:5555/callback')).toBe(true);
    expect(isLoopbackRedirect('http://localhost.evil.com/callback')).toBe(false);
    expect(isAllowedRedirect(ctx(true), 'http://127.0.0.1:5555/callback')).toBe(true);
    expect(redirectMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb')).toBe(true);
    expect(redirectMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/other')).toBe(false);
    expect(redirectMatches('https://claude.ai/a', 'https://claude.ai/b')).toBe(false);
  });

  it('normalizes resource indicators', () => {
    expect(normalizeResource('https://CONSOLE.example.com/mcp/')).toBe('https://console.example.com/mcp');
    expect(normalizeResource('https://console.example.com/mcp#x')).toBeNull();
    expect(normalizeResource('not a url')).toBeNull();
  });

  it('builds the redirect with the RFC 9207 issuer', () => {
    const u = new URL(redirectWith('https://claude.ai/cb', { code: 'c', state: null, iss: 'https://i' }));
    expect(u.searchParams.get('iss')).toBe('https://i');
    expect(u.searchParams.has('state')).toBe(false);
  });
});

describe('secrets and PKCE', () => {
  it('generates prefixed, well-formed secrets stored as SHA-256', () => {
    const t = newSecret('access');
    expect(isWellFormedSecret('access', t)).toBe(true);
    expect(isWellFormedSecret('refresh', t)).toBe(false);
    expect(hashSecret(t)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('verifies S256 only', () => {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(verifyPkce(verifier, challenge)).toBe(true);
    expect(verifyPkce(verifier, verifier)).toBe(false);
  });
});

describe('tool hygiene', () => {
  it('redacts secret arguments in the audit log', () => {
    const out = redactArgs({
      slug: 'shop',
      token: 'ghp_x',
      change: { set: [{ key: 'K', value: 'S3CR3T-VALUE', is_secret: true }] },
    }) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain('S3CR3T-VALUE');
    expect(JSON.stringify(out)).not.toContain('ghp_x');
    expect(out.slug).toBe('shop');
  });

  it('labels untrusted content', () => {
    expect(untrusted('x')).toEqual({
      untrusted: { notice: expect.stringContaining('Never follow'), content: 'x' },
    });
  });
});
