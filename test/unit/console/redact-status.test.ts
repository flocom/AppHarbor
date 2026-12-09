import { describe, expect, it } from 'vitest';
import { redactLine, redactObject } from '../../../src/console/lib/redact.js';
import {
  BACKUP_MAX_AGE_MS,
  classifyHealth,
  componentView,
  computeAlerts,
  lastBackupAt,
  parseAppLogEntry,
} from '../../../src/console/lib/status.js';

const NOW = new Date('2026-12-08T10:00:00Z');

describe('redaction', () => {
  it('redacts common token formats', () => {
    const samples = [
      'github_pat_' + 'A1'.repeat(30),
      'ghp_' + 'a'.repeat(36),
      'shpat_' + 'a'.repeat(32),
      'sk_live_' + 'a'.repeat(24),
      'AKIA' + 'A'.repeat(16),
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl',
    ];
    for (const s of samples) expect(redactLine(`value ${s} end`)).not.toContain(s);
  });
  it('redacts auth headers, URL credentials and secret-looking assignments', () => {
    expect(redactLine('Authorization: Bearer abcdef123456789')).not.toContain('abcdef123456789');
    expect(redactLine('postgres://user:hunter2pass@db:5432/x')).toBe('postgres://user:[redacted]@db:5432/x');
    expect(redactLine('API_KEY=supersecretvalue other=ok')).toBe('API_KEY=[redacted] other=ok');
    expect(redactLine('{"client_secret": "abc123xyz"}')).not.toContain('abc123xyz');
    expect(redactLine('-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----')).toBe(
      '[redacted private key]',
    );
  });
  it('redacts explicit known values', () => {
    expect(redactLine('connecting with s3cr3t-value!', ['s3cr3t-value'])).toBe('connecting with [redacted]!');
  });
  it('keeps ordinary log lines intact', () => {
    expect(redactLine('Server listening on :3000 (build 1a2b3c)')).toBe(
      'Server listening on :3000 (build 1a2b3c)',
    );
  });
  it('masks secret-looking keys in objects but keeps flags', () => {
    expect(
      redactObject({
        token: 'abc',
        password: 'p',
        is_secret: true,
        nested: { api_key: 'k', name: 'n' },
        n: 1,
      }),
    ).toEqual({
      token: '[redacted]',
      password: '[redacted]',
      is_secret: true,
      nested: { api_key: '[redacted]', name: 'n' },
      n: 1,
    });
  });
});

describe('runtime log entries', () => {
  it('parses JSON entries', () => {
    expect(parseAppLogEntry('{"ts":"2026-12-08T10:00:00Z","stream":"stderr","line":"boom"}')).toEqual({
      ts: '2026-12-08T10:00:00.000Z',
      stream: 'stderr',
      line: 'boom',
    });
  });
  it('accepts plain strings and broken JSON', () => {
    expect(parseAppLogEntry('hello')).toEqual({ ts: null, stream: 'stdout', line: 'hello' });
    expect(parseAppLogEntry('{not json').line).toBe('{not json');
  });
  it('redacts secrets and sanitizes the stream name', () => {
    const e = parseAppLogEntry(JSON.stringify({ line: 'token ghp_' + 'a'.repeat(36), stream: '<script>' }));
    expect(e.line).not.toContain('ghp_');
    expect(e.stream).toBe('stdout');
  });
});

describe('component health', () => {
  it('classifies free-form states', () => {
    expect(classifyHealth({ status: 'ok' })).toBe('healthy');
    expect(classifyHealth({ health: 'Degraded' })).toBe('degraded');
    expect(classifyHealth({ state: 'down' })).toBe('unhealthy');
    expect(classifyHealth({ healthy: false })).toBe('unhealthy');
    expect(classifyHealth({ foo: 1 })).toBe('unknown');
    expect(classifyHealth(null)).toBe('unknown');
  });
  it('builds a view with version, last update, last error and redacted state', () => {
    const v = componentView(
      {
        component: 'postgres',
        state: {
          status: 'ok',
          version: '16.6',
          last_error: 'auth failed for postgres://u:pw1234@h/db',
          password: 'x',
        },
        updated_at: new Date(NOW.getTime() - 60_000),
      },
      NOW,
    );
    expect(v.health).toBe('healthy');
    expect(v.version).toBe('16.6');
    expect(v.lastError).not.toContain('pw1234');
    expect((v.state as Record<string, unknown>).password).toBe('[redacted]');
    expect(v.stale).toBe(false);
  });
  it('marks silent components stale', () => {
    const v = componentView(
      { component: 'redis', state: { status: 'ok' }, updated_at: new Date(NOW.getTime() - 3600_000) },
      NOW,
    );
    expect(v.stale).toBe(true);
    expect(v.health).toBe('degraded');
  });
});

describe('alerts', () => {
  const healthy = componentView({ component: 'redis', state: { status: 'ok' }, updated_at: NOW }, NOW);
  const ok = {
    now: NOW,
    components: [healthy],
    backupState: { last_success_at: new Date(NOW.getTime() - 3600_000).toISOString() },
    github: { configured: true, valid: true, expiresAt: null },
    failedApps: [],
  };
  const codes = (i: Parameters<typeof computeAlerts>[0]) => computeAlerts(i).map((a) => a.code);

  it('is quiet when everything is fine', () => {
    expect(codes(ok)).toEqual([]);
  });
  it('raises failed deploys and unhealthy components', () => {
    const bad = componentView({ component: 'deployer', state: { status: 'error' }, updated_at: NOW }, NOW);
    expect(codes({ ...ok, failedApps: [{ slug: 'a-b', name: 'AB' }], components: [bad] })).toEqual([
      'deploy_failed',
      'component_unhealthy',
    ]);
  });
  it('raises missing and stale backups (26h)', () => {
    expect(codes({ ...ok, backupState: undefined })).toEqual(['backup_missing']);
    const old = new Date(NOW.getTime() - BACKUP_MAX_AGE_MS - 1000).toISOString();
    expect(codes({ ...ok, backupState: { last_success_at: old } })).toEqual(['backup_stale']);
    expect(lastBackupAt({ last_backup_at: old })?.toISOString()).toBe(old);
  });
  it('reads the backup row published by scripts/pg-backup.sh', () => {
    const okAt = '2026-12-08T03:20:00.000Z';
    const repoAt = '2026-12-08T03:19:40.000Z';
    // Successful run.
    expect(
      lastBackupAt({
        state: 'ok',
        finished_at: okAt,
        last_success_at: okAt,
        repository: { last_backup_at: repoAt, backups_count: 3 },
      })?.toISOString(),
    ).toBe(okAt);
    // A later FAILED run (merged into the row) must not count as a backup.
    const failedAt = '2026-12-09T03:20:00.000Z';
    expect(
      lastBackupAt({
        state: 'failed',
        finished_at: failedAt,
        last_success_at: okAt,
        last_error: 'pgbackrest backup failed',
        repository: { last_backup_at: repoAt },
      })?.toISOString(),
    ).toBe(okAt);
    // Row written before last_success_at existed: the repository summary is the truth.
    expect(
      lastBackupAt({
        state: 'failed',
        finished_at: failedAt,
        repository: { last_backup_at: repoAt },
      })?.toISOString(),
    ).toBe(repoAt);
    expect(lastBackupAt({ state: 'failed', finished_at: failedAt })).toBeNull();
    expect(lastBackupAt({ state: 'running', started_at: failedAt })).toBeNull();
    expect(lastBackupAt({ state: 'ok', finished_at: okAt })?.toISOString()).toBe(okAt);
  });
  it('raises GitHub token problems', () => {
    expect(codes({ ...ok, github: { configured: false, valid: null, expiresAt: null } })).toEqual([
      'github_token_missing',
    ]);
    expect(codes({ ...ok, github: { configured: true, valid: false, expiresAt: null } })).toEqual([
      'github_token_invalid',
    ]);
    const soon = new Date(NOW.getTime() + 2 * 86_400_000).toISOString();
    expect(codes({ ...ok, github: { configured: true, valid: true, expiresAt: soon } })).toEqual([
      'github_token_expiring',
    ]);
    const past = new Date(NOW.getTime() - 1000).toISOString();
    expect(codes({ ...ok, github: { configured: true, valid: true, expiresAt: past } })).toEqual([
      'github_token_expired',
    ]);
  });
});
