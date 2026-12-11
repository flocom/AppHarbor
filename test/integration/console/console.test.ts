import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decrypt } from '../../../src/lib/crypto.js';
import { createEnrollment } from '../../../src/console/lib/store.js';
import { hashToken } from '../../../src/console/lib/session.js';
import { SoftAuthenticator } from '../../helpers/soft-authenticator.js';
import { HOST, ORIGIN, setupConsole } from './setup.js';

const ADMIN = 'admin@example.com';
const SECRET_VALUE = 'sk_live_supersecretvalue123456';
const GH_TOKEN = 'github_pat_' + 'A1b2'.repeat(15);

type Env = Awaited<ReturnType<typeof setupConsole>>;
let env: Env;
let admin: ReturnType<Env['client']>;
const key = new SoftAuthenticator(ORIGIN, HOST);

const githubFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get('authorization');
  if (auth !== `Bearer ${GH_TOKEN}`) return new Response('{"message":"Bad credentials"}', { status: 401 });
  if (url.endsWith('/user'))
    return new Response(JSON.stringify({ login: 'octo' }), {
      status: 200,
      headers: { 'github-authentication-token-expiration': '2027-03-01 10:00:00 UTC' },
    });
  if (url.includes('/user/repos'))
    return new Response(
      JSON.stringify([
        { full_name: 'octo/shop-app', private: true, default_branch: 'main', updated_at: null },
      ]),
      { status: 200 },
    );
  return new Response('{}', { status: 404 });
};

async function auditActions() {
  const rows = await env.ctx.db
    .selectFrom('audit_log')
    .select(['action', 'actor', 'details', 'ip'])
    .execute();
  return rows;
}

beforeAll(async () => {
  env = await setupConsole(githubFetch);
  await env.ctx.db.insertInto('admin_users').values({ email: ADMIN, display_name: 'Admin' }).execute();
  admin = env.client(ADMIN);
});

afterAll(async () => {
  await env?.close();
});

describe('Cloudflare Access gate', () => {
  it('returns 401 without a JWT (API and pages)', async () => {
    for (const path of ['/api/auth/status', '/', '/apps']) {
      const res = await env.app.request(path, { headers: { 'x-requested-with': 'XMLHttpRequest' } });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
  });

  it('returns 401 for a JWT with the wrong audience', async () => {
    const r = await env.client(ADMIN, { aud: 'd'.repeat(64) }).get('/api/auth/status');
    expect(r.status).toBe(401);
  });

  it('returns 403 for a valid JWT whose email is not an admin', async () => {
    const r = await env.client('stranger@example.com').get('/api/auth/status');
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('forbidden');
  });

  it('leaves /healthz open and sets the security headers', async () => {
    const res = await env.app.request('/healthz');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  });

  it('requires a passkey session for the API', async () => {
    const r = await admin.get('/api/apps');
    expect(r.status).toBe(401);
    expect(r.json.error).toBe('login_required');
  });
});

describe('passkey enrollment and login (software authenticator)', () => {
  it('rejects a bad enrollment code generically and counts the failure', async () => {
    const r = await admin.post('/api/auth/enroll/options', { code: 'x'.repeat(43) });
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ error: 'verification_failed' });
  });

  it('refuses a code issued for another email', async () => {
    const code = await createEnrollment(env.ctx.redis, 'other@example.com', 'cli');
    const r = await admin.post('/api/auth/enroll/options', { code });
    expect(r.status).toBe(401);
  });

  it('enrolls a passkey with a one-time code, then the code is spent', async () => {
    const code = await createEnrollment(env.ctx.redis, ADMIN, 'cli');
    const opts = await admin.post('/api/auth/enroll/options', { code });
    expect(opts.status).toBe(200);
    expect(opts.json.rp).toMatchObject({ id: HOST });
    expect(opts.json.authenticatorSelection).toMatchObject({ userVerification: 'required' });
    const verify = await admin.post('/api/auth/enroll/verify', {
      code,
      name: 'Laptop',
      response: key.register(opts.json as never),
    });
    expect(verify.status).toBe(200);
    expect(admin.cookie).toMatch(/^__Host-console_session=[A-Za-z0-9_-]{43}$/);
    expect(verify.headers.get('set-cookie')).toMatch(/Secure; HttpOnly; SameSite=Strict/);
    // Session token stored only as a hash.
    const token = admin.cookie.split('=')[1]!;
    const rows = await env.ctx.db.selectFrom('admin_sessions').select('token_hash').execute();
    expect(rows.map((r) => r.token_hash)).toEqual([hashToken(token)]);
    // Code is single use.
    const again = await admin.post('/api/auth/enroll/options', { code });
    expect(again.status).toBe(401);
    const status = await admin.get('/api/auth/status');
    expect(status.json).toMatchObject({ authenticated: true, has_passkeys: true });
  });

  it('rejects an assertion from the wrong origin and without user verification', async () => {
    const fresh = env.client(ADMIN);
    let opts = await fresh.post('/api/auth/login/options');
    let r = await fresh.post('/api/auth/login/verify', {
      response: key.authenticate(opts.json as never, { origin: 'https://evil.example' }),
    });
    expect(r.status).toBe(401);
    key.userVerified = false;
    opts = await fresh.post('/api/auth/login/options');
    r = await fresh.post('/api/auth/login/verify', { response: key.authenticate(opts.json as never) });
    key.userVerified = true;
    expect(r.status).toBe(401);
    // Challenges are single use: replaying a consumed challenge fails.
    r = await fresh.post('/api/auth/login/verify', { response: key.authenticate(opts.json as never) });
    expect(r.status).toBe(401);
    await env.ctx.redis.del(`console:fail:${ADMIN}`, `console:lock:${ADMIN}`);
  });

  it('logs in with the passkey and rejects a replayed (non-increasing) counter', async () => {
    const fresh = env.client(ADMIN);
    const opts = await fresh.post('/api/auth/login/options');
    expect(opts.status).toBe(200);
    const r = await fresh.post('/api/auth/login/verify', { response: key.authenticate(opts.json as never) });
    expect(r.status).toBe(200);
    expect((await fresh.get('/api/me')).json).toMatchObject({ email: ADMIN });

    const cloned = env.client(ADMIN);
    const o2 = await cloned.post('/api/auth/login/options');
    const r2 = await cloned.post('/api/auth/login/verify', {
      response: key.authenticate(o2.json as never, { counter: 1 }),
    });
    expect(r2.status).toBe(401);
    await env.ctx.redis.del(`console:fail:${ADMIN}`, `console:lock:${ADMIN}`);

    // Logout deletes the session server-side.
    await fresh.post('/api/auth/logout');
    expect((await fresh.get('/api/me')).status).toBe(401);
  });
});

describe('CSRF protection', () => {
  it('rejects a foreign Origin', async () => {
    const r = await admin.call('POST', '/api/apps', {}, { origin: 'https://evil.example' });
    expect(r.status).toBe(403);
  });
  it('rejects a write without Origin and without Sec-Fetch-Site same-origin', async () => {
    const r = await admin.call(
      'POST',
      '/api/apps',
      {},
      { origin: undefined, 'sec-fetch-site': 'cross-site' },
    );
    expect(r.status).toBe(403);
  });
  it('rejects API calls without X-Requested-With', async () => {
    const r = await admin.call('GET', '/api/apps', undefined, { 'x-requested-with': undefined });
    expect(r.status).toBe(403);
  });
  it('rejects form-encoded bodies', async () => {
    const r = await admin.call('POST', '/api/apps', undefined, {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': '3',
    });
    expect(r.status).toBe(403);
  });
});

describe('apps, jobs, env vars, step-up and audit', () => {
  let appId = '';

  it('creates an app and enqueues a deploy job', async () => {
    const r = await admin.post('/api/apps', {
      name: 'Shop App',
      slug: 'shop-app',
      repo_full_name: 'octo/shop-app',
    });
    expect(r.status).toBe(201);
    expect(r.json.hostname).toBe('shop-app.apps.example.com');
    appId = String(r.json.id);
    const jobs = await env.ctx.db.selectFrom('platform_jobs').selectAll().execute();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: 'deploy', status: 'queued', requested_by: `console:${ADMIN}` });
    expect(jobs[0]!.payload).toEqual({ app_id: appId, reason: 'create' });
    const dup = await admin.post('/api/apps', { name: 'Again', slug: 'shop-app', repo_full_name: 'octo/x' });
    expect(dup.status).toBe(409);
    const bad = await admin.post('/api/apps', { name: 'Bad', slug: 'Bad_Slug', repo_full_name: 'octo/x' });
    expect(bad.status).toBe(400);
    // The app-host's own hostname (PUBLIC_URL) can never be claimed by an app.
    const hub = await admin.post('/api/apps', { name: 'Hub', slug: 'platform', repo_full_name: 'octo/x' });
    expect(hub.status).toBe(409);
  });

  it('encrypts env vars at rest (AAD bound) and enqueues one config deploy', async () => {
    const r = await admin.put('/api/apps/shop-app/env', {
      set: [
        { key: 'API_SECRET', value: SECRET_VALUE, is_secret: true },
        { key: 'LOG_LEVEL', value: 'debug', is_secret: false },
      ],
      delete: [],
    });
    expect(r.status).toBe(200);
    const rows = await env.ctx.db
      .selectFrom('app_env_vars')
      .selectAll()
      .where('app_id', '=', appId)
      .execute();
    const secret = rows.find((x) => x.key === 'API_SECRET')!;
    expect(secret.value_encrypted).not.toContain(SECRET_VALUE);
    expect(decrypt(env.ctx.ring, secret.value_encrypted, `env:${appId}:API_SECRET`)).toBe(SECRET_VALUE);
    expect(() => decrypt(env.ctx.ring, secret.value_encrypted, `env:${appId}:OTHER`)).toThrow();
    const list = await admin.get('/api/apps/shop-app/env');
    expect(list.json).toEqual([
      expect.objectContaining({ key: 'API_SECRET', is_secret: true, value: null }),
      expect.objectContaining({ key: 'LOG_LEVEL', is_secret: false, value: 'debug' }),
    ]);
    // The create deploy is still queued: it will pick up the new config, so no second job.
    expect(r.json.deduped).toBe(true);
    await env.ctx.db.updateTable('platform_jobs').set({ status: 'done' }).execute();
    const again = await admin.put('/api/apps/shop-app/env', {
      set: [{ key: 'LOG_LEVEL', value: 'warn', is_secret: false }],
      delete: [],
    });
    expect(again.json.deduped).toBe(false);
    const deploys = await env.ctx.db
      .selectFrom('platform_jobs')
      .selectAll()
      .where('kind', '=', 'deploy')
      .execute();
    expect(deploys.map((j) => (j.payload as unknown as { reason: string }).reason).sort()).toEqual([
      'config',
      'create',
    ]);
  });

  it('enforces step-up for secrets, deletion and the GitHub token', async () => {
    // Simulate the 5-minute window having elapsed.
    await env.ctx.redis.del(`console:stepup:${hashToken(admin.cookie.split('=')[1]!)}`);
    expect((await admin.post('/api/apps/shop-app/env/API_SECRET/reveal')).json.error).toBe(
      'step_up_required',
    );
    const edit = await admin.put('/api/apps/shop-app/env', {
      set: [{ key: 'API_SECRET', value: 'new', is_secret: true }],
      delete: [],
    });
    expect(edit.status).toBe(403);
    expect((await admin.post('/api/apps/shop-app/delete', { confirm_slug: 'shop-app' })).status).toBe(403);
    expect((await admin.put('/api/settings/github', { token: GH_TOKEN })).status).toBe(403);
    expect(
      (await admin.post('/api/admins/invite', { email: 'b@example.com', display_name: 'B' })).status,
    ).toBe(403);
    // Changing which code is built decides what receives the secrets: step-up required.
    expect((await admin.call('PATCH', '/api/apps/shop-app', { branch: 'evil' })).status).toBe(403);
    expect((await admin.call('PATCH', '/api/apps/shop-app', { name: 'Shop App 2' })).status).toBe(200);
    // Non-secret edits do not need step-up.
    const plain = await admin.put('/api/apps/shop-app/env', {
      set: [{ key: 'LOG_LEVEL', value: 'info', is_secret: false }],
      delete: [],
    });
    expect(plain.status).toBe(200);

    // Passkey re-authentication.
    const opts = await admin.post('/api/auth/stepup/options');
    const v = await admin.post('/api/auth/stepup/verify', { response: key.authenticate(opts.json as never) });
    expect(v.status).toBe(200);

    const reveal = await admin.post('/api/apps/shop-app/env/API_SECRET/reveal');
    expect(reveal.json).toEqual({ key: 'API_SECRET', value: SECRET_VALUE });
    expect((await admin.call('PATCH', '/api/apps/shop-app', { branch: 'release' })).status).toBe(200);
  });

  it('validates and stores the GitHub token without ever returning it', async () => {
    const bad = await admin.put('/api/settings/github', { token: 'ghp_' + 'z'.repeat(36) });
    expect(bad.status).toBe(422);
    const ok = await admin.put('/api/settings/github', { token: GH_TOKEN });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.json)).not.toContain(GH_TOKEN);
    const status = await admin.get('/api/settings/github');
    expect(status.json).toMatchObject({
      configured: true,
      valid: true,
      login: 'octo',
      expiresAt: '2027-03-01T10:00:00.000Z',
    });
    expect(JSON.stringify(status.json)).not.toContain(GH_TOKEN);
    const row = await env.ctx.db
      .selectFrom('platform_settings')
      .selectAll()
      .where('key', '=', 'github_token')
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain(GH_TOKEN);
    expect(
      decrypt(env.ctx.ring, (row as { value_encrypted: string }).value_encrypted, 'setting:github_token'),
    ).toBe(GH_TOKEN);
    const repos = await admin.get('/api/settings/github/repos');
    expect(repos.json).toEqual([expect.objectContaining({ full_name: 'octo/shop-app' })]);
  });

  it('deletes with typed confirmation and enqueues delete_app', async () => {
    expect((await admin.post('/api/apps/shop-app/delete', { confirm_slug: 'nope' })).status).toBe(400);
    expect(
      (
        await admin.post('/api/apps/shop-app/delete', {
          confirm_slug: 'shop-app',
          drop_database: true,
          confirm_drop: 'x',
        })
      ).status,
    ).toBe(400);
    const r = await admin.post('/api/apps/shop-app/delete', {
      confirm_slug: 'shop-app',
      drop_database: true,
      confirm_drop: 'DROP DATABASE shop-app',
    });
    expect(r.status).toBe(202);
    const job = await env.ctx.db
      .selectFrom('platform_jobs')
      .selectAll()
      .where('kind', '=', 'delete_app')
      .executeTakeFirstOrThrow();
    expect(job.payload).toEqual({ app_id: appId, drop_database: true });
  });

  it('queues platform jobs once and guards the PG major upgrade', async () => {
    const a = await admin.post('/api/platform/backup');
    const b = await admin.post('/api/platform/backup');
    expect(a.json.job_id).toBe(b.json.job_id);
    const wrong = await admin.post('/api/platform/pg-major-upgrade', { target_major: 17, confirm: 'yes' });
    expect(wrong.status).toBe(400);
    const ok = await admin.post('/api/platform/pg-major-upgrade', {
      target_major: 17,
      confirm: 'UPGRADE POSTGRES TO 17',
    });
    expect(ok.status).toBe(202);
  });

  it('runs manual stack updates: check, step-up, pause override and one job at a time', async () => {
    const setStatus = (component: string, state: Record<string, unknown>) =>
      env.ctx.db
        .insertInto('platform_status')
        .values({ component, state: JSON.stringify(state) as never })
        .onConflict((oc) => oc.column('component').doUpdateSet({ state: JSON.stringify(state) as never }))
        .execute();
    await setStatus('app-host', {
      current_version: '2026.12.1',
      available_version: '2026.12.2',
      update_available: true,
      health: 'healthy',
    });
    await setStatus('updater', { state: 'idle', log_tail: ['token ghp_' + 'z'.repeat(36)] });

    const view = await admin.get('/api/platform/updates');
    expect(view.status).toBe(200);
    expect(view.json.update_available).toEqual(['app-host']);
    expect((view.json.updater as { state: string }).state).toBe('idle');
    expect(JSON.stringify(view.json)).not.toContain('z'.repeat(36));
    expect((await admin.get('/api/platform/updates/summary')).json).toMatchObject({
      available: ['app-host'],
      updater_state: 'idle',
      active_job_id: null,
    });

    // Check for updates: one job, a second request is refused while it is active.
    const check = await admin.post('/api/platform/updates/check');
    expect(check.status).toBe(202);
    const again = await admin.post('/api/platform/updates/check');
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('update_in_progress');
    const checkJob = await env.ctx.db
      .selectFrom('platform_jobs')
      .selectAll()
      .where('id', '=', check.json.job_id as string)
      .executeTakeFirstOrThrow();
    expect(checkJob.kind).toBe('platform_update');
    expect(checkJob.payload).toEqual({ check_only: true });
    // Applying while the check is active is refused too.
    expect((await admin.post('/api/platform/updates/apply', { all: true })).status).toBe(409);
    await env.ctx.db.updateTable('platform_jobs').set({ status: 'done' }).execute();

    // Applying needs a fresh passkey step-up.
    await env.ctx.redis.del(`console:stepup:${hashToken(admin.cookie.split('=')[1]!)}`);
    const noStep = await admin.post('/api/platform/updates/apply', { all: true });
    expect(noStep.status).toBe(403);
    expect(noStep.json.error).toBe('step_up_required');
    const opts = await admin.post('/api/auth/stepup/options');
    expect(
      (await admin.post('/api/auth/stepup/verify', { response: key.authenticate(opts.json as never) }))
        .status,
    ).toBe(200);

    expect((await admin.post('/api/platform/updates/apply', { components: ['nope'] })).json.error).toBe(
      'unknown_component',
    );
    expect((await admin.post('/api/platform/updates/apply', {})).status).toBe(400);
    expect(
      (await admin.post('/api/platform/updates/apply', { all: true, components: ['app-host'] })).status,
    ).toBe(400);
    expect((await admin.post('/api/platform/updates/apply', { all: true, extra: 1 })).status).toBe(400);

    // Paused updater: refused unless explicitly overridden with the typed confirmation.
    await setStatus('updater', { state: 'paused', last_result: 'paused after 3 failed updates' });
    const paused = await admin.post('/api/platform/updates/apply', { components: ['app-host'] });
    expect(paused.status).toBe(409);
    expect(paused.json.error).toBe('updater_paused');
    const wrong = await admin.post('/api/platform/updates/apply', {
      components: ['app-host'],
      override_pause: true,
      confirm_override: 'yes',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe('confirmation_mismatch');
    const forced = await admin.post('/api/platform/updates/apply', {
      components: ['app-host', 'app-host'],
      override_pause: true,
      confirm_override: 'UPDATE ANYWAY',
    });
    expect(forced.status).toBe(202);
    const forcedJob = await env.ctx.db
      .selectFrom('platform_jobs')
      .selectAll()
      .where('id', '=', forced.json.job_id as string)
      .executeTakeFirstOrThrow();
    expect(forcedJob.payload).toEqual({ components: ['app-host'], override_pause: true });
    const busy = await admin.post('/api/platform/updates/apply', {
      all: true,
      override_pause: true,
      confirm_override: 'UPDATE ANYWAY',
    });
    expect(busy.status).toBe(409);
    expect(busy.json.error).toBe('update_in_progress');
    const after = await admin.get('/api/platform/updates');
    expect((after.json.active_job as { id: unknown }).id).toBe(forced.json.job_id);
    expect((after.json.history as unknown[]).length).toBeGreaterThanOrEqual(2);

    // Update everything (not paused).
    await env.ctx.db.updateTable('platform_jobs').set({ status: 'done' }).execute();
    await setStatus('updater', { state: 'idle' });
    const all = await admin.post('/api/platform/updates/apply', { all: true });
    expect(all.status).toBe(202);
    expect(all.json.components).toContain('cloudflared');
  });

  it('writes an audit row for every state change, with actor and IP but no secret values', async () => {
    const rows = await auditActions();
    const actions = rows.map((r) => r.action);
    for (const a of [
      'auth.passkey_enrolled',
      'auth.login',
      'auth.logout',
      'auth.login_failed',
      'auth.enroll_failed',
      'auth.step_up',
      'app.create',
      'env.update',
      'env.reveal',
      'settings.github_token_set',
      'settings.github_token_rejected',
      'app.delete',
      'platform.backup',
      'platform.pg_major_upgrade',
      'platform.update_check',
      'platform.update',
    ])
      expect(actions).toContain(a);
    const consoleRows = rows.filter((r) => r.actor.startsWith('console:'));
    expect(consoleRows.length).toBeGreaterThan(5);
    expect(consoleRows.every((r) => r.actor === `console:${ADMIN}` && r.ip === '203.0.113.7')).toBe(true);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(SECRET_VALUE);
    expect(dump).not.toContain(GH_TOKEN);
  });
});
