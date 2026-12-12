import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { sql } from 'kysely';
import { buildConsoleApp } from '../../../src/console/app.js';
import type { ConsoleCtx } from '../../../src/console/context.js';
import { loadConsoleEnv } from '../../../src/console/env.js';
import { createAccessVerifier } from '../../../src/console/lib/access-jwt.js';
import { GithubClient } from '../../../src/console/lib/github.js';
import { createConsoleContext } from '../../../src/console/server.js';
import { migrate } from '../../../src/db/migrate.js';
import { CloudflareApi } from '../../../src/platform/shared/cloudflare.js';

export const HOST = 'console.example.com';
export const ORIGIN = `https://${HOST}`;
export const TEAM = 'acme.cloudflareaccess.com';
export const AUD = 'c'.repeat(64);

/** Console app wired to the real Postgres/Redis test services, with a local Access JWKS. */
export async function setupConsole(
  fetchImpl: typeof fetch = async () => new Response('{}', { status: 404 }),
  opts: { cloudflare?: CloudflareApi } = {},
) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] };
  const env = loadConsoleEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    CONSOLE_HOSTNAME: HOST,
    PLATFORM_BASE_DOMAIN: 'apps.example.com',
    PUBLIC_URL: 'https://platform.apps.example.com',
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
    DATABASE_URL:
      process.env.CONSOLE_TEST_DATABASE_URL ??
      process.env.TEST_DATABASE_URL ??
      'postgres://apphost:apphost@127.0.0.1:55432/apphost_test',
    REDIS_URL:
      process.env.CONSOLE_TEST_REDIS_URL ?? process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/0',
    TOKEN_ENCRYPTION_KEYS: `k1:${randomBytes(32).toString('base64')}`,
    CONSOLE_RATE_LIMIT_PER_MINUTE: '100000',
    CONSOLE_LOGIN_RATE_LIMIT_PER_MINUTE: '100000',
  });
  const ctx: ConsoleCtx = createConsoleContext(env, {
    access: createAccessVerifier({ teamDomain: TEAM, audience: AUD, keys: createLocalJWKSet(jwks) }),
    github: new GithubClient(fetchImpl, 'https://github.test'),
    // Never the real API in tests: a local fake (or an address that answers nothing).
    cloudflare: opts.cloudflare ?? new CloudflareApi(fetchImpl, 'https://cloudflare.test/client/v4'),
  });
  await sql`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`.execute(ctx.db);
  await migrate(ctx.pool, resolve('migrations'));
  await ctx.redis.flushdb();
  const app = buildConsoleApp(ctx, { index: '<!doctype html><title>t</title>', assets: new Map() });

  async function accessJwt(email: string, aud = AUD) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(`https://${TEAM}`)
      .setAudience(aud)
      .setSubject(`sub-${email}`)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(privateKey);
  }

  /** A browser-like client: Access JWT, same-origin headers, cookie jar. */
  function client(email: string, opts: { aud?: string } = {}) {
    let cookie = '';
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string | undefined> = {},
    ) => {
      const h: Record<string, string> = {
        'cf-access-jwt-assertion': await accessJwt(email, opts.aud),
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        'x-requested-with': 'XMLHttpRequest',
        'cf-connecting-ip': '203.0.113.7',
        'user-agent': 'vitest',
      };
      if (body !== undefined) h['content-type'] = 'application/json';
      if (cookie) h.cookie = cookie;
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) delete h[k];
        else h[k] = v;
      }
      const res = await app.request(path, {
        method,
        headers: h,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const set = res.headers.get('set-cookie');
      if (set) {
        const m = /^(__Host-console_session=[^;]*)/.exec(set);
        if (m) cookie = m[1]!.endsWith('=') ? '' : m[1]!;
      }
      const text = await res.text();
      let json: Record<string, unknown> & unknown[];
      try {
        json = text ? JSON.parse(text) : ({} as never);
      } catch {
        json = { raw: text } as never;
      }
      return { status: res.status, json, headers: res.headers };
    };
    return {
      call,
      get: (p: string) => call('GET', p),
      post: (p: string, b: unknown = {}) => call('POST', p, b),
      put: (p: string, b: unknown) => call('PUT', p, b),
      get cookie() {
        return cookie;
      },
    };
  }

  return {
    ctx,
    app,
    client,
    accessJwt,
    async close() {
      ctx.redis.disconnect();
      await ctx.db.destroy();
    },
  };
}
