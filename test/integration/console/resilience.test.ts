import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAdmin } from '../../../src/console/cli/bootstrap.js';
import { createRedis } from '../../../src/lib/redis.js';
import { sweepSessions } from '../../../src/console/routes/auth.js';
import { createEnrollment, isLocked, recordFailure } from '../../../src/console/lib/store.js';
import { SESSION_IDLE_MS } from '../../../src/console/lib/session.js';
import { SoftAuthenticator } from '../../helpers/soft-authenticator.js';
import { HOST, ORIGIN, setupConsole } from './setup.js';

const ADMIN = 'resilience-admin@example.com';
type Env = Awaited<ReturnType<typeof setupConsole>>;
let env: Env;
let admin: ReturnType<Env['client']>;
const key = new SoftAuthenticator(ORIGIN, HOST);

async function enroll(client: ReturnType<Env['client']>, email: string, k: SoftAuthenticator) {
  const code = await createEnrollment(env.ctx.redis, email, 'test');
  const opts = await client.post('/api/auth/enroll/options', { code });
  expect(opts.status).toBe(200);
  const r = await client.post('/api/auth/enroll/verify', { code, response: k.register(opts.json as never) });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  env = await setupConsole();
  await env.ctx.db.insertInto('admin_users').values({ email: ADMIN, display_name: 'Admin' }).execute();
  admin = env.client(ADMIN);
  await enroll(admin, ADMIN, key);
});

afterAll(async () => {
  await env?.close();
});

describe('Redis outage', () => {
  it('degrades with clear 503s instead of hanging, and keeps read-only pages working', async () => {
    const real = env.ctx.redis;
    const dead = createRedis('redis://127.0.0.1:1/0', { maxRetriesPerRequest: 1 });
    await new Promise((r) => setTimeout(r, 200));
    env.ctx.redis = dead;
    try {
      const started = Date.now();
      // Pages backed by Postgres only: still served (the per-IP limit fails open).
      expect((await admin.get('/api/apps')).status).toBe(200);
      const status = await admin.get('/api/auth/status');
      expect(status.status).toBe(200);
      expect(status.json).toMatchObject({ authenticated: true, step_up_fresh: false });
      // Login needs Redis (challenges): an explicit 503, fail closed.
      const fresh = env.client(ADMIN);
      const login = await fresh.post('/api/auth/login/options');
      expect(login.status).toBe(503);
      expect(login.json.error).toBe('service_unavailable');
      // Step-up protected action: refused (503), never allowed without the step-up check.
      const del = await admin.call('DELETE', '/api/settings/github');
      expect(del.status).toBe(503);
      // Logout still works.
      expect((await env.client(ADMIN).post('/api/auth/logout')).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      env.ctx.redis = real;
      dead.disconnect();
    }
  });
});

describe('sessions', () => {
  it('lists only live sessions and sweeps dead ones', async () => {
    const userId = (await env.ctx.db
      .selectFrom('admin_users')
      .select('id')
      .where('email', '=', ADMIN)
      .executeTakeFirstOrThrow())!.id;
    const old = new Date(Date.now() - SESSION_IDLE_MS - 60_000);
    await env.ctx.db
      .insertInto('admin_sessions')
      .values([
        {
          token_hash: 'a'.repeat(64),
          user_id: userId,
          created_at: old,
          last_seen_at: old,
          expires_at: new Date(Date.now() + 3600_000),
          ip: null,
          user_agent: 'idle',
        },
        {
          token_hash: 'b'.repeat(64),
          user_id: userId,
          created_at: new Date(Date.now() - 13 * 3600_000),
          last_seen_at: new Date(),
          expires_at: new Date(Date.now() - 1000),
          ip: null,
          user_agent: 'expired',
        },
      ])
      .execute();
    const list = await admin.get('/api/me/sessions');
    expect(list.status).toBe(200);
    expect((list.json as unknown as { user_agent: string }[]).map((s) => s.user_agent)).not.toContain('idle');
    expect(await sweepSessions(env.ctx)).toBe(2);
    expect((await admin.get('/api/me')).status).toBe(200);
  });
});

describe('apps being deleted', () => {
  it('only accept reads (no deploy / restart / env change racing the deleter)', async () => {
    const created = await admin.post('/api/apps', {
      name: 'Doomed',
      slug: 'res-doomed',
      repo_full_name: 'o/r',
    });
    expect(created.status).toBe(201);
    await env.ctx.db
      .updateTable('deployed_apps')
      .set({ status: 'deleting' })
      .where('slug', '=', 'res-doomed')
      .execute();
    for (const [method, path, body] of [
      ['POST', '/api/apps/res-doomed/deploy', {}],
      ['POST', '/api/apps/res-doomed/restart', {}],
      ['PATCH', '/api/apps/res-doomed', { auto_deploy: true }],
      ['PUT', '/api/apps/res-doomed/env', { set: [{ key: 'A', value: 'b', is_secret: false }] }],
    ] as const) {
      const r = await admin.call(method, path, body);
      expect(r.status).toBe(409);
      expect(r.json.error).toBe('app_deleting');
    }
    expect((await admin.get('/api/apps/res-doomed')).status).toBe(200);
  });

  it('refuses reserved slugs and reserved variable names', async () => {
    const r = await admin.post('/api/apps', { name: 'X', slug: 'console', repo_full_name: 'o/r' });
    expect(r.status).toBe(400);
    await admin.post('/api/apps', { name: 'Env', slug: 'res-env', repo_full_name: 'o/r' });
    const e = await admin.put('/api/apps/res-env/env', {
      set: [{ key: 'DATABASE_URL', value: 'postgres://evil', is_secret: false }],
    });
    expect(e.status).toBe(400);
  });
});

describe('recovery from the server shell (all passkeys lost / locked out / disabled)', () => {
  it('re-issues an enrollment link, clears the lockout and can re-enable a disabled admin', async () => {
    const email = 'res-lost@example.com';
    await env.ctx.db.insertInto('admin_users').values({ email, display_name: 'Lost' }).execute();
    for (let i = 0; i < 6; i++) await recordFailure(env.ctx.redis, email);
    expect(await isLocked(env.ctx.redis, email)).toBeGreaterThan(0);
    await env.ctx.db
      .updateTable('admin_users')
      .set({ disabled_at: new Date() })
      .where('email', '=', email)
      .execute();
    const source = {
      NODE_ENV: 'test',
      CONSOLE_HOSTNAME: HOST,
      PLATFORM_BASE_DOMAIN: 'apps.example.com',
      CF_ACCESS_TEAM_DOMAIN: 'acme.cloudflareaccess.com',
      CF_ACCESS_AUD: 'c'.repeat(64),
      DATABASE_URL: env.ctx.env.DATABASE_URL,
      REDIS_URL: env.ctx.env.REDIS_URL,
      TOKEN_ENCRYPTION_KEYS: env.ctx.env.TOKEN_ENCRYPTION_KEYS,
    };
    await expect(bootstrapAdmin({ email, name: 'Lost', source })).rejects.toThrow(/--enable/);
    const res = await bootstrapAdmin({ email, name: 'Lost', enable: true, source });
    expect(res).toMatchObject({ created: false, reenabled: true });
    expect(await isLocked(env.ctx.redis, email)).toBe(0);
    const k = new SoftAuthenticator(ORIGIN, HOST);
    const c = env.client(email);
    const opts = await c.post('/api/auth/enroll/options', { code: res.code });
    expect(opts.status).toBe(200);
    const v = await c.post('/api/auth/enroll/verify', {
      code: res.code,
      response: k.register(opts.json as never),
    });
    expect(v.status).toBe(200);
    expect((await c.get('/api/me')).status).toBe(200);
  });
});

describe('updater pause seen through a refused job', () => {
  it('offers the override when a check reset the published state to idle', async () => {
    await env.ctx.db
      .insertInto('platform_status')
      .values({ component: 'updater', state: JSON.stringify({ state: 'idle' }) as never })
      .onConflict((oc) =>
        oc.column('component').doUpdateSet({ state: JSON.stringify({ state: 'idle' }) as never }),
      )
      .execute();
    await env.ctx.db
      .insertInto('platform_jobs')
      .values({
        kind: 'platform_update',
        payload: JSON.stringify({ components: ['app-host'] }) as never,
        requested_by: 'test',
        status: 'failed',
        finished_at: new Date(),
        result: JSON.stringify({ error: 'updates are paused on the host', paused: true }) as never,
      })
      .execute();
    const v = await admin.get('/api/platform/updates');
    expect((v.json.updater as { state: string }).state).toBe('paused');
    expect((await admin.get('/api/platform/updates/summary')).json.updater_state).toBe('paused');
    const r = await admin.post('/api/platform/updates/apply', { all: true });
    expect(r.json.error).toBe('updater_paused');
  });
});
