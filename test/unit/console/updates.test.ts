import { describe, expect, it } from 'vitest';
import { computeAlerts } from '../../../src/console/lib/status.js';
import {
  UPDATE_COMPONENTS,
  hasUpdate,
  isUpdateComponent,
  normalizeComponents,
  parseUpdateResult,
  shortDigest,
  updateRows,
  updaterView,
} from '../../../src/console/lib/updates.js';

const NOW = new Date('2026-12-08T10:00:00Z');
const D1 = 'sha256:' + 'a'.repeat(64);
const D2 = 'sha256:' + 'b'.repeat(64);

describe('update helpers', () => {
  it('knows the managed components', () => {
    expect(UPDATE_COMPONENTS).toContain('app-host');
    expect(UPDATE_COMPONENTS).toContain('cloudflared');
    expect(isUpdateComponent('postgres')).toBe(true);
    expect(isUpdateComponent('updater')).toBe(false);
    expect(isUpdateComponent('rm -rf /')).toBe(false);
  });

  it('normalizes requested components to known ones in display order', () => {
    expect(normalizeComponents(['redis', 'app-host', 'redis', 'nope'])).toEqual(['app-host', 'redis']);
  });

  it('shortens digests for display', () => {
    expect(shortDigest(D1)).toBe('sha256:aaaaaaaaaaaa');
    expect(shortDigest(null)).toBeNull();
    expect(shortDigest('not-a-digest')).toBe('not-a-digest');
  });

  it('detects available updates from the flag, digests or versions', () => {
    expect(hasUpdate({ update_available: true })).toBe(true);
    expect(hasUpdate({ update_available: false, current_digest: D1, available_digest: D2 })).toBe(false);
    expect(hasUpdate({ current_digest: D1, available_digest: D2 })).toBe(true);
    expect(hasUpdate({ current_digest: D1, available_digest: D1 })).toBe(false);
    expect(hasUpdate({ current_version: '1.0', available_version: '1.1' })).toBe(true);
    expect(hasUpdate({ current_version: '1.0' })).toBe(false);
  });

  it('builds one row per known component plus extra reported components', () => {
    const rows = updateRows([
      {
        component: 'app-host',
        state: {
          current_version: '2026.12.1',
          current_digest: D1,
          available_version: '2026.12.2',
          available_digest: D2,
          update_available: true,
          last_checked_at: '2026-12-08T09:00:00Z',
          health: 'healthy',
        },
        updated_at: NOW,
      },
      { component: 'updater', state: { state: 'idle' }, updated_at: NOW },
      { component: 'backup', state: { status: 'ok' }, updated_at: NOW },
      { component: 'metrics', state: { current_version: '1' }, updated_at: NOW },
    ]);
    expect(rows.map((r) => r.component)).toEqual([...UPDATE_COMPONENTS, 'metrics']);
    const app = rows[0]!;
    expect(app).toMatchObject({
      current_version: '2026.12.1',
      available_version: '2026.12.2',
      current_digest: 'sha256:aaaaaaaaaaaa',
      update_available: true,
      health: 'healthy',
      last_checked_at: '2026-12-08T09:00:00.000Z',
    });
    const worker = rows.find((r) => r.component === 'worker')!;
    expect(worker).toMatchObject({ update_available: false, health: 'unknown', reported_at: null });
  });

  it('describes the updater and redacts its log tail', () => {
    const v = updaterView(
      {
        state: {
          state: 'updating',
          job_id: 42,
          step: 'pulling app-host',
          started_at: '2026-12-08T09:58:00Z',
          log_tail: ['pull ok', 'login with ghp_' + 'x'.repeat(36), { k: 1 }],
        },
        updated_at: NOW,
      },
      NOW,
    );
    expect(v.state).toBe('updating');
    expect(v.busy).toBe(true);
    expect(v.job_id).toBe('42');
    expect(v.elapsed_ms).toBe(120_000);
    expect(v.log_tail).toHaveLength(3);
    expect(v.log_tail.join('\n')).not.toContain('x'.repeat(36));
  });

  it('treats unknown or missing updater state as unknown and not busy', () => {
    expect(updaterView(undefined, NOW)).toMatchObject({ state: 'unknown', busy: false, log_tail: [] });
    expect(updaterView({ state: { state: 'exploding' }, updated_at: NOW }, NOW).state).toBe('unknown');
    const done = updaterView(
      {
        state: { state: 'idle', started_at: '2026-12-08T09:00:00Z', finished_at: '2026-12-08T09:05:00Z' },
        updated_at: NOW,
      },
      NOW,
    );
    expect(done.elapsed_ms).toBe(300_000);
  });

  it('parses per-component results in the accepted shapes', () => {
    expect(
      parseUpdateResult({
        components: {
          'app-host': { outcome: 'updated', from: '1', to: '2' },
          worker: 'up_to_date',
          redis: { status: 'failed', rolled_back: true, error: 'healthcheck timed out' },
          etcd: 'bad_image',
        },
      }).map((r) => [r.component, r.outcome]),
    ).toEqual([
      ['app-host', 'updated'],
      ['worker', 'up_to_date'],
      ['redis', 'failed_rolled_back'],
      ['etcd', 'skipped_bad_image'],
    ]);
    expect(parseUpdateResult({ results: [{ component: 'proxy', result: 'rolled_back' }] })).toEqual([
      { component: 'proxy', outcome: 'failed_rolled_back', from: null, to: null, message: null },
    ]);
    expect(parseUpdateResult({ available: ['app-host'] })).toEqual([]);
    expect(parseUpdateResult({ 'app-host': 'updated', note: { x: 1 } }).map((r) => r.component)).toEqual([
      'app-host',
    ]);
    expect(parseUpdateResult(null)).toEqual([]);
    expect(parseUpdateResult('garbage')).toEqual([]);
  });

  it('raises an info alert when updates are available', () => {
    const alerts = computeAlerts({
      now: NOW,
      components: [],
      backupState: { last_success_at: NOW.toISOString() },
      github: { configured: true, valid: true, expiresAt: null },
      failedApps: [],
      updatesAvailable: ['app-host'],
    });
    const a = alerts.find((x) => x.code === 'update_available');
    expect(a).toMatchObject({ level: 'info', link: '/platform#updates' });
    expect(a?.message).toContain('app-host');
  });
});
