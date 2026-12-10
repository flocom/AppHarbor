import { redactLine, redactObject } from './redact.js';

/**
 * Pure helpers turning raw platform data into what the console shows: runtime log lines,
 * component health, dashboard alerts.
 */

// ---- runtime logs (Redis list applogs:<slug>, newest last) ----

export interface LogLine {
  ts: string | null;
  stream: string;
  line: string;
}

const isoOrNull = (v: unknown): string | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** The deployer's format (src/platform/shared/runtime-logs.ts): "<ISO-8601> <stdout|stderr> <line>". */
const DEPLOYER_LINE_RE = /^(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?) (stdout|stderr) ([\s\S]*)$/;

/**
 * Entries are untrusted app output: the deployer's "<ts> <stream> <line>" strings, JSON lines
 * {"ts","stream","line"}, or anything else (shown as plain text). Never throws.
 */
export function parseAppLogEntry(raw: string): LogLine {
  const s = raw.length > 16_384 ? raw.slice(0, 16_384) + '…' : raw;
  const m = DEPLOYER_LINE_RE.exec(s);
  if (m) {
    const ts = isoOrNull(m[1]);
    if (ts) return { ts, stream: m[2]!, line: redactLine(m[3]!) };
  }
  if (s.startsWith('{')) {
    try {
      const o = JSON.parse(s) as Record<string, unknown>;
      if (o && typeof o === 'object' && typeof o.line === 'string') {
        return {
          ts: isoOrNull(o.ts),
          stream: typeof o.stream === 'string' && /^[a-z]{1,16}$/.test(o.stream) ? o.stream : 'stdout',
          line: redactLine(o.line),
        };
      }
    } catch {
      // not JSON: fall through, show as plain text
    }
  }
  return { ts: null, stream: 'stdout', line: redactLine(s) };
}

export { appLogsKey } from '../../platform/shared/runtime-logs.js';

// ---- component health (platform_status.state is free-form jsonb) ----

export type Health = 'healthy' | 'degraded' | 'unhealthy' | 'unknown';

const HEALTHY = new Set([
  'ok',
  'healthy',
  'up',
  'running',
  'live',
  'pass',
  'passing',
  'green',
  'ready',
  // updater states: busy is normal operation
  'idle',
  'checking',
  'updating',
]);
const DEGRADED = new Set(['degraded', 'warn', 'warning', 'starting', 'yellow', 'rolling_back', 'paused']);
const UNHEALTHY = new Set([
  'error',
  'down',
  'failed',
  'failing',
  'unhealthy',
  'critical',
  'red',
  'stopped',
  'dead',
]);

/** Components reporting nothing for longer than this are considered stale. */
export const STALE_COMPONENT_MS = 15 * 60_000;

export interface ComponentView {
  component: string;
  health: Health;
  stale: boolean;
  version: string | null;
  lastUpdate: string | null;
  lastError: string | null;
  updatedAt: string;
  state: unknown;
}

function str(v: unknown): string | null {
  if (typeof v === 'string' && v.length) return v.slice(0, 500);
  if (typeof v === 'number') return String(v);
  return null;
}

function pick(o: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}

export function classifyHealth(state: unknown): Health {
  if (!state || typeof state !== 'object') return 'unknown';
  const o = state as Record<string, unknown>;
  const h = pick(o, ['health', 'status', 'state']);
  if (typeof h === 'boolean') return h ? 'healthy' : 'unhealthy';
  if (typeof o.healthy === 'boolean') return o.healthy ? 'healthy' : 'unhealthy';
  if (typeof o.ok === 'boolean') return o.ok ? 'healthy' : 'unhealthy';
  const s = typeof h === 'string' ? h.toLowerCase() : '';
  if (HEALTHY.has(s)) return 'healthy';
  if (DEGRADED.has(s)) return 'degraded';
  if (UNHEALTHY.has(s)) return 'unhealthy';
  return 'unknown';
}

export function componentView(
  row: { component: string; state: unknown; updated_at: Date },
  now: Date,
): ComponentView {
  const state = typeof row.state === 'string' ? safeJson(row.state) : row.state;
  const o = (state && typeof state === 'object' ? state : {}) as Record<string, unknown>;
  const stale = now.getTime() - row.updated_at.getTime() > STALE_COMPONENT_MS;
  let health = classifyHealth(o);
  if (stale && health === 'healthy') health = 'degraded';
  return {
    component: row.component,
    health,
    stale,
    version: str(pick(o, ['version', 'current_version', 'image', 'tag', 'image_tag'])),
    lastUpdate: str(
      pick(o, [
        'last_update',
        'last_update_at',
        'updated_at',
        'last_run_at',
        'last_success_at',
        'last_checked_at',
      ]),
    ),
    lastError: (() => {
      const e = pick(o, ['last_error', 'error', 'message_error']);
      return e === undefined
        ? null
        : redactLine(typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 2000);
    })(),
    updatedAt: row.updated_at.toISOString(),
    state: redactObject(o),
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
}

// ---- backups ----

export const BACKUP_MAX_AGE_MS = 26 * 3600_000;

const asDate = (v: unknown): Date | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Time of the last successful backup from the `backup` component state, if any.
 * scripts/pg-backup.sh publishes (merged into the row) `{state: running|ok|failed|restoring,
 * started_at, finished_at, last_success_at, last_error, repository: {last_backup_at, ...}}`.
 * `finished_at` is also set by a FAILED run, so it only counts when the state is ok and nothing
 * more precise is present; `repository.last_backup_at` is the newest backup pgBackRest holds.
 */
export function lastBackupAt(state: unknown): Date | null {
  if (!state || typeof state !== 'object') return null;
  const o = state as Record<string, unknown>;
  const repo =
    o.repository && typeof o.repository === 'object' ? (o.repository as Record<string, unknown>) : {};
  const candidates = [
    asDate(pick(o, ['last_success_at', 'last_backup_at', 'last_success', 'last_backup'])),
    asDate(repo.last_backup_at),
  ].filter((d): d is Date => d !== null);
  if (candidates.length) return new Date(Math.max(...candidates.map((d) => d.getTime())));
  const st = typeof o.state === 'string' ? o.state.toLowerCase() : '';
  return st === 'ok' || st === 'success' ? asDate(o.finished_at) : null;
}

// ---- alerts ----

export interface Alert {
  level: 'critical' | 'warning' | 'info';
  code: string;
  message: string;
  link?: string;
}

export interface AlertInput {
  now: Date;
  components: ComponentView[];
  backupState: unknown | undefined;
  github: { configured: boolean; valid: boolean | null; expiresAt: string | null };
  failedApps: { slug: string; name: string }[];
  /** Components with a newer image available (host updater rows). */
  updatesAvailable?: string[];
}

export function computeAlerts(i: AlertInput): Alert[] {
  const alerts: Alert[] = [];
  for (const a of i.failedApps)
    alerts.push({
      level: 'critical',
      code: 'deploy_failed',
      message: `Last deployment of ${a.name} (${a.slug}) failed`,
      link: `/apps/${a.slug}`,
    });
  for (const c of i.components) {
    if (c.health === 'unhealthy')
      alerts.push({
        level: 'critical',
        code: 'component_unhealthy',
        message: `${c.component} is unhealthy`,
        link: '/platform',
      });
    else if (c.stale)
      alerts.push({
        level: 'warning',
        code: 'component_stale',
        message: `${c.component} has not reported since ${c.updatedAt}`,
        link: '/platform',
      });
    else if (c.health === 'degraded')
      alerts.push({
        level: 'warning',
        code: 'component_degraded',
        message: `${c.component} is degraded`,
        link: '/platform',
      });
  }
  const last = lastBackupAt(i.backupState);
  if (!last)
    alerts.push({
      level: 'critical',
      code: 'backup_missing',
      message: 'No successful backup recorded',
      link: '/platform',
    });
  else if (i.now.getTime() - last.getTime() > BACKUP_MAX_AGE_MS)
    alerts.push({
      level: 'critical',
      code: 'backup_stale',
      message: `Last successful backup is older than 26h (${last.toISOString()})`,
      link: '/platform',
    });
  if (!i.github.configured)
    alerts.push({
      level: 'warning',
      code: 'github_token_missing',
      message: 'GitHub token is not configured',
      link: '/settings',
    });
  else if (i.github.valid === false)
    alerts.push({
      level: 'critical',
      code: 'github_token_invalid',
      message: 'GitHub token is invalid or revoked',
      link: '/settings',
    });
  else if (i.github.expiresAt) {
    const left = new Date(i.github.expiresAt).getTime() - i.now.getTime();
    if (left <= 0)
      alerts.push({
        level: 'critical',
        code: 'github_token_expired',
        message: 'GitHub token has expired',
        link: '/settings',
      });
    else if (left < 7 * 86400_000)
      alerts.push({
        level: 'warning',
        code: 'github_token_expiring',
        message: `GitHub token expires on ${new Date(i.github.expiresAt).toISOString().slice(0, 10)}`,
        link: '/settings',
      });
  }
  const ups = i.updatesAvailable ?? [];
  if (ups.length)
    alerts.push({
      level: 'info',
      code: 'update_available',
      message: `Update available for ${ups.length === 1 ? ups[0] : `${ups.length} components (${ups.join(', ')})`}`,
      link: '/platform#updates',
    });
  return alerts;
}
