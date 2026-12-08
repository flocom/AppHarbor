/**
 * Docker stack updates (pure helpers). The host updater (scripts/auto-update.sh) writes one
 * platform_status row per component:
 *   { current_version, current_digest, available_version, available_digest, update_available,
 *     last_checked_at, health }
 * and a row for component `updater`:
 *   { state: 'idle'|'checking'|'updating'|'rolling_back'|'paused', job_id, step, started_at,
 *     finished_at, last_result, log_tail: string[] }
 * The console only reads these rows and enqueues `platform_update` jobs.
 */
import { redactLine, redactObject } from './redact.js';
import { classifyHealth, type Health } from './status.js';

/** Components the updater manages, in display order. Only these may be named in a request. */
export const UPDATE_COMPONENTS = [
  'app-host',
  'worker',
  'deployer',
  'console',
  'proxy',
  'postgres',
  'redis',
  'haproxy',
  'etcd',
  'cloudflared',
] as const;
export type UpdateComponent = (typeof UPDATE_COMPONENTS)[number];

export function isUpdateComponent(s: string): s is UpdateComponent {
  return (UPDATE_COMPONENTS as readonly string[]).includes(s);
}

/** Typed confirmation for the "update anyway" override of a paused updater. */
export const OVERRIDE_PAUSE_CONFIRM = 'UPDATE ANYWAY';

export type UpdaterState = 'idle' | 'checking' | 'updating' | 'rolling_back' | 'paused' | 'unknown';
const UPDATER_STATES = new Set(['idle', 'checking', 'updating', 'rolling_back', 'paused']);

export interface UpdateRow {
  component: string;
  current_version: string | null;
  current_digest: string | null;
  available_version: string | null;
  available_digest: string | null;
  update_available: boolean;
  health: Health;
  last_checked_at: string | null;
  reported_at: string | null;
}

export interface UpdaterView {
  state: UpdaterState;
  busy: boolean;
  job_id: string | null;
  step: string | null;
  started_at: string | null;
  finished_at: string | null;
  elapsed_ms: number | null;
  last_result: unknown;
  log_tail: string[];
  reported_at: string | null;
}

export type ComponentOutcome =
  'updated' | 'up_to_date' | 'failed_rolled_back' | 'skipped_bad_image' | 'failed' | 'unknown';

export interface ComponentResult {
  component: string;
  outcome: ComponentOutcome;
  from: string | null;
  to: string | null;
  message: string | null;
}

const str = (v: unknown, max = 200): string | null =>
  typeof v === 'string' && v.length ? redactLine(v).slice(0, max) : typeof v === 'number' ? String(v) : null;

const iso = (v: unknown): string | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

function obj(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    try {
      return obj(JSON.parse(v));
    } catch {
      return {};
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** "sha256:abcdef…" -> "sha256:abcdef123456" (display only). */
export function shortDigest(d: string | null): string | null {
  if (!d) return null;
  const m = /^(sha256:)?([0-9a-f]{12})[0-9a-f]*$/i.exec(d.trim());
  return m ? `${m[1] ?? ''}${m[2]}` : d.slice(0, 24);
}

/** True when the row says an update is available (explicit flag, or differing digests/versions). */
export function hasUpdate(o: Record<string, unknown>): boolean {
  if (typeof o.update_available === 'boolean') return o.update_available;
  const cd = str(o.current_digest);
  const ad = str(o.available_digest);
  if (cd && ad) return cd !== ad;
  const cv = str(o.current_version);
  const av = str(o.available_version);
  return Boolean(cv && av && cv !== av);
}

export function updateRowView(
  row: { component: string; state: unknown; updated_at: Date } | undefined,
  component: string,
): UpdateRow {
  const o = obj(row?.state);
  return {
    component,
    current_version: str(o.current_version) ?? str(o.version),
    current_digest: shortDigest(str(o.current_digest, 100)),
    available_version: str(o.available_version),
    available_digest: shortDigest(str(o.available_digest, 100)),
    update_available: row ? hasUpdate(o) : false,
    health: row ? classifyHealth(o) : 'unknown',
    last_checked_at: iso(o.last_checked_at),
    reported_at: row ? row.updated_at.toISOString() : null,
  };
}

/**
 * Rows for the known components (always all of them, "unknown" when not reported yet) followed
 * by any other component the updater reports with version fields (future services).
 */
export function updateRows(rows: { component: string; state: unknown; updated_at: Date }[]): UpdateRow[] {
  const by = new Map(rows.map((r) => [r.component, r]));
  const out = UPDATE_COMPONENTS.map((c) => updateRowView(by.get(c), c));
  for (const r of rows) {
    if (isUpdateComponent(r.component) || r.component === 'updater') continue;
    const o = obj(r.state);
    if ('current_version' in o || 'current_digest' in o || 'update_available' in o)
      out.push(updateRowView(r, r.component));
  }
  return out;
}

export function updaterView(row: { state: unknown; updated_at: Date } | undefined, now: Date): UpdaterView {
  const o = obj(row?.state);
  const raw = typeof o.state === 'string' ? o.state.toLowerCase() : '';
  const state = (UPDATER_STATES.has(raw) ? raw : row ? 'unknown' : 'unknown') as UpdaterState;
  const started = iso(o.started_at);
  const finished = iso(o.finished_at);
  const busy = state === 'checking' || state === 'updating' || state === 'rolling_back';
  const end = busy || !finished ? now.getTime() : new Date(finished).getTime();
  const tail = Array.isArray(o.log_tail) ? o.log_tail : [];
  return {
    state,
    busy,
    job_id: o.job_id === undefined || o.job_id === null ? null : String(o.job_id).slice(0, 30),
    step: str(o.step, 300),
    started_at: started,
    finished_at: finished,
    elapsed_ms: started ? Math.max(0, end - new Date(started).getTime()) : null,
    last_result: redactObject(o.last_result ?? null),
    log_tail: tail
      .slice(-200)
      .map((l) => redactLine(typeof l === 'string' ? l : JSON.stringify(l)).slice(0, 2000)),
    reported_at: row ? row.updated_at.toISOString() : null,
  };
}

const OUTCOMES: Record<string, ComponentOutcome> = {
  updated: 'updated',
  success: 'updated',
  ok: 'updated',
  up_to_date: 'up_to_date',
  'up-to-date': 'up_to_date',
  uptodate: 'up_to_date',
  unchanged: 'up_to_date',
  noop: 'up_to_date',
  rolled_back: 'failed_rolled_back',
  failed_rolled_back: 'failed_rolled_back',
  rollback: 'failed_rolled_back',
  skipped_bad_image: 'skipped_bad_image',
  bad_image: 'skipped_bad_image',
  skipped: 'skipped_bad_image',
  failed: 'failed',
  error: 'failed',
};

function outcomeOf(v: unknown): ComponentOutcome {
  if (typeof v !== 'string') return 'unknown';
  return OUTCOMES[v.toLowerCase().replace(/[\s]+/g, '_')] ?? 'unknown';
}

function resultEntry(component: string, v: unknown): ComponentResult {
  if (typeof v === 'string') return { component, outcome: outcomeOf(v), from: null, to: null, message: null };
  const o = obj(v);
  let outcome = outcomeOf(o.outcome ?? o.result ?? o.status);
  if (outcome === 'failed' && (o.rolled_back === true || o.rollback === true)) outcome = 'failed_rolled_back';
  return {
    component,
    outcome,
    from: str(o.from ?? o.from_version ?? o.previous_version),
    to: str(o.to ?? o.to_version ?? o.new_version),
    message: str(o.message ?? o.error ?? o.reason, 500),
  };
}

/**
 * Per-component outcomes from a platform_update job result. Accepts
 * `{components: {name: outcome | {outcome, from, to, message}}}`, `{components: [{component, ...}]}`
 * or the same map/array at the top level.
 */
export function parseUpdateResult(result: unknown): ComponentResult[] {
  const top = obj(result);
  const src: unknown = top.components ?? top.results ?? (Array.isArray(result) ? result : top);
  const out: ComponentResult[] = [];
  if (Array.isArray(src)) {
    for (const e of src.slice(0, 50)) {
      const o = obj(e);
      const name = str(o.component ?? o.name, 60);
      if (name) out.push(resultEntry(name, o));
    }
  } else {
    for (const [k, v] of Object.entries(obj(src)).slice(0, 50)) {
      if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(k)) continue;
      if (Array.isArray(v)) continue;
      const e = resultEntry(k, v);
      // Under `components`/`results` every entry is a component; at the top level only clear outcomes count.
      if (e.outcome !== 'unknown' || (src !== top && typeof v === 'object' && v !== null)) out.push(e);
    }
  }
  return out;
}

/** Normalized request: a list of known components (deduplicated, display order). */
export function normalizeComponents(list: readonly string[]): UpdateComponent[] {
  const set = new Set(list);
  return UPDATE_COMPONENTS.filter((c) => set.has(c));
}
