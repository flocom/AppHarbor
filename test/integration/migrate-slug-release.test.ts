/**
 * Migration 0006 (slug release) applied to a database that already holds deleted apps, as an
 * update from the previous version would: the backfill releases only the slugs of apps that are
 * provably fully cleaned, and the partial unique indexes then allow reusing exactly those.
 */
import { copyFileSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';

const BASE = process.env.TEST_DATABASE_URL ?? 'postgres://apphost:apphost@127.0.0.1:55432/apphost_test';
const SCHEMA = `slugmig_${process.pid}`;
const url = `${BASE}${BASE.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${SCHEMA}`)}`;

let pool: pg.Pool;
const ids: Record<string, string> = {};

async function addApp(slug: string, deleted: boolean) {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO deployed_apps (slug, name, repo_full_name, hostname, deleted_at, status)
     VALUES ($1, $1, 'acme/' || $1, $1 || '.apps.test', $2, $3) RETURNING id`,
    [slug, deleted ? new Date() : null, deleted ? 'deleting' : 'live'],
  );
  ids[slug] = r.rows[0]!.id;
  return ids[slug]!;
}
async function deleteJob(appId: string, drop: boolean, status = 'done', result: unknown = { deleted: true }) {
  await pool.query(
    `INSERT INTO platform_jobs (kind, payload, status, requested_by, result) VALUES ('delete_app', $1, $2, 'test', $3)`,
    [JSON.stringify({ app_id: appId, drop_database: drop }), status, JSON.stringify(result)],
  );
}
const released = async (slug: string) =>
  (
    await pool.query<{ released_at: Date | null }>(`SELECT released_at FROM deployed_apps WHERE id = $1`, [
      ids[slug],
    ])
  ).rows[0]!.released_at;

beforeAll(async () => {
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
  await admin.end();
  pool = new pg.Pool({ connectionString: url, max: 2 });
  // The schema of the previous version: every migration before 0006.
  const before = mkdtempSync(join(tmpdir(), 'mig-0005-'));
  for (const f of readdirSync(resolve('migrations')).filter((f) => f < '0006'))
    copyFileSync(resolve('migrations', f), join(before, f));
  await migrate(pool, before);

  // A: deleted with its data dropped (finished job): provably clean.
  await deleteJob(await addApp('drop-ok', true), true);
  // B: deleted, data kept.
  await deleteJob(await addApp('kept', true), false);
  // C: drop asked, but the database record is still there.
  const c = await addApp('db-left', true);
  await deleteJob(c, true);
  await pool.query(
    `INSERT INTO app_databases (app_id, db_name, role_name, password_encrypted) VALUES ($1, 'app_db_left', 'app_db_left', 'x')`,
    [c],
  );
  // D: drop asked, but the Redis ACL user record is still there.
  const dd = await addApp('acl-left', true);
  await deleteJob(dd, true);
  await pool.query(
    `INSERT INTO app_redis_users (app_id, username, password_encrypted) VALUES ($1, 'app_acl-left', 'x')`,
    [dd],
  );
  // E: drop asked, the job failed.
  await deleteJob(await addApp('job-failed', true), true, 'failed', { error: 'boom' });
  // F: drop asked, still queued / running.
  await deleteJob(await addApp('job-queued', true), true, 'queued', null);
  // G: deleted, no job recorded at all.
  await addApp('no-job', true);
  // H: deleted, done job without the "deleted" result.
  await deleteJob(await addApp('no-result', true), true, 'done', { other: true });
  // I: deleted, still pointing at a deployment.
  const i = await addApp('dep-left', true);
  await deleteJob(i, true);
  const dep = await pool.query<{ id: string }>(
    `INSERT INTO deployments (app_id, trigger, status) VALUES ($1, 'manual', 'live') RETURNING id`,
    [i],
  );
  await pool.query(`UPDATE deployed_apps SET current_deployment_id = $1 WHERE id = $2`, [dep.rows[0]!.id, i]);
  // J: a live app, and a done drop job of ANOTHER app id (must not release J).
  await addApp('live', false);
  await deleteJob(ids['drop-ok']!, true);
  // The update: 0006 on top (and the later migrations, which do not touch these rows).
  expect((await migrate(pool, resolve('migrations')))[0]).toBe('0006_slug_release.sql');
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pool.end();
});

describe('migration 0006 on a database with deleted apps', () => {
  it('releases only provably cleaned apps (data dropped by a finished delete)', async () => {
    expect(await released('drop-ok')).not.toBeNull();
    for (const slug of [
      'kept',
      'db-left',
      'acl-left',
      'job-failed',
      'job-queued',
      'no-job',
      'no-result',
      'dep-left',
      'live',
    ])
      expect(await released(slug), slug).toBeNull();
  });

  it('lets a new app take a released slug and hostname, and only those', async () => {
    await pool.query(
      `INSERT INTO deployed_apps (slug, name, repo_full_name, hostname) VALUES ('drop-ok', 'n', 'acme/n', 'drop-ok.apps.test')`,
    );
    for (const slug of ['kept', 'no-job', 'live'])
      await expect(
        pool.query(
          `INSERT INTO deployed_apps (slug, name, repo_full_name, hostname) VALUES ($1, 'n', 'acme/n', $1 || '.other.test')`,
          [slug],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    // Hostname alone is protected too.
    await expect(
      pool.query(
        `INSERT INTO deployed_apps (slug, name, repo_full_name, hostname) VALUES ('other-slug', 'n', 'acme/n', 'kept.apps.test')`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    // Two live rows with one slug stay impossible.
    await expect(
      pool.query(
        `INSERT INTO deployed_apps (slug, name, repo_full_name, hostname) VALUES ('drop-ok', 'n', 'acme/n', 'x.apps.test')`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('never marks a live app released', async () => {
    await expect(
      pool.query(`UPDATE deployed_apps SET released_at = now() WHERE id = $1`, [ids['live']]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('is idempotent (re-running the file changes nothing)', async () => {
    const before = await pool.query(`SELECT id, released_at FROM deployed_apps ORDER BY id`);
    await pool.query(readFileSync(resolve('migrations/0006_slug_release.sql'), 'utf8'));
    const after = await pool.query(`SELECT id, released_at FROM deployed_apps ORDER BY id`);
    expect(after.rows).toEqual(before.rows);
  });
});
