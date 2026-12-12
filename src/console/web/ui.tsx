import type { AnchorHTMLAttributes, ComponentChildren, TargetedMouseEvent } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { errorMessage } from './api';

// ---------- router (History API, no hash) ----------

const listeners = new Set<() => void>();
export function navigate(to: string, replace = false) {
  // Same path: still notify (state may have changed) and drop any #fragment (e.g. enrollment code).
  if (replace || to === location.pathname + location.search) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  listeners.forEach((l) => l());
  window.scrollTo(0, 0);
}
window.addEventListener('popstate', () => listeners.forEach((l) => l()));

export function usePath(): string {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const l = () => setPath(location.pathname);
    listeners.add(l);
    return () => listeners.delete(l);
  }, []);
  return path;
}

export function Link(props: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const onClick = (e: TargetedMouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!props.href.startsWith('/')) return;
    e.preventDefault();
    navigate(props.href);
  };
  return <a {...props} onClick={onClick} />;
}

// ---------- data loading ----------

/** Load data, optionally re-polled every `interval` ms while the tab is visible. */
export function useData<T>(load: () => Promise<T>, deps: unknown[], interval = 0) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loadRef = useRef(load);
  loadRef.current = load;
  const inflight = useRef(false);
  const reload = useCallback(async () => {
    try {
      const d = await loadRef.current();
      setData(d);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    setLoading(true);
    void reload();
    if (!interval) return;
    const t = setInterval(() => {
      // Paused while the tab is hidden; never stack polls behind a slow answer.
      if (document.visibilityState !== 'visible' || inflight.current) return;
      inflight.current = true;
      void reload().finally(() => {
        inflight.current = false;
      });
    }, interval);
    return () => clearInterval(t);
  }, deps);
  return { data, error, loading, reload, setData };
}

export const POLL_MS = 5000;

// ---------- toasts ----------

type Toast = { id: number; tone: 'ok' | 'error' | 'info'; text: string };
let toastSeq = 0;
let toastState: Toast[] = [];
const toastListeners = new Set<(t: Toast[]) => void>();
export function toast(text: string, tone: Toast['tone'] = 'ok') {
  const t = { id: ++toastSeq, tone, text };
  toastState = [...toastState, t];
  toastListeners.forEach((l) => l(toastState));
  setTimeout(
    () => {
      toastState = toastState.filter((x) => x.id !== t.id);
      toastListeners.forEach((l) => l(toastState));
    },
    tone === 'error' ? 8000 : 4000,
  );
}
export function toastError(e: unknown) {
  toast(errorMessage(e), 'error');
}
export function Toasts() {
  const [items, setItems] = useState<Toast[]>(toastState);
  useEffect(() => {
    toastListeners.add(setItems);
    return () => toastListeners.delete(setItems);
  }, []);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} class={`toast toast-${t.tone}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

// ---------- small components ----------

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted';

export function Badge({ tone = 'muted', children }: { tone?: Tone; children: ComponentChildren }) {
  return <span class={`badge badge-${tone}`}>{children}</span>;
}

const STATUS_TONES: Record<string, Tone> = {
  live: 'ok',
  healthy: 'ok',
  done: 'ok',
  running: 'info',
  deploying: 'info',
  building: 'info',
  queued: 'info',
  new: 'muted',
  paused: 'warn',
  degraded: 'warn',
  superseded: 'muted',
  cancelled: 'muted',
  unknown: 'muted',
  deleting: 'warn',
  failed: 'bad',
  unhealthy: 'bad',
  pending: 'warn',
  executing: 'info',
  executed: 'ok',
  rejected: 'muted',
  expired: 'muted',
  active: 'ok',
  revoked: 'muted',
};

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const s = status ?? 'unknown';
  return (
    <Badge tone={STATUS_TONES[s] ?? 'muted'}>
      <span class="dot" aria-hidden="true" />
      {s}
    </Badge>
  );
}

export function fmtDate(v: string | Date | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
}

export function relTime(v: string | Date | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v).getTime();
  if (Number.isNaN(d)) return String(v);
  const s = Math.round((Date.now() - d) / 1000);
  const abs = Math.abs(s);
  const fmt = (n: number, u: string) => `${n} ${u}${n === 1 ? '' : 's'}`;
  let out: string;
  if (abs < 45) out = 'a few seconds';
  else if (abs < 3600) out = fmt(Math.round(abs / 60), 'minute');
  else if (abs < 86400) out = fmt(Math.round(abs / 3600), 'hour');
  else out = fmt(Math.round(abs / 86400), 'day');
  return s >= 0 ? `${out} ago` : `in ${out}`;
}

export function Time({ at }: { at: string | Date | null | undefined }) {
  if (!at) return <span class="muted">—</span>;
  return (
    <time dateTime={new Date(at).toISOString()} title={fmtDate(at)}>
      {relTime(at)}
    </time>
  );
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function shortSha(sha: string | null | undefined) {
  return sha ? <code title={sha}>{sha.slice(0, 7)}</code> : <span class="muted">—</span>;
}

export function Card(props: {
  title?: ComponentChildren;
  actions?: ComponentChildren;
  children: ComponentChildren;
  class?: string;
}) {
  return (
    <section class={`card ${props.class ?? ''}`}>
      {(props.title || props.actions) && (
        <header class="card-head">
          {props.title && <h2>{props.title}</h2>}
          {props.actions && <div class="card-actions">{props.actions}</div>}
        </header>
      )}
      <div class="card-body">{props.children}</div>
    </section>
  );
}

export function PageHeader(props: {
  title: ComponentChildren;
  subtitle?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <div class="page-head">
      <div>
        <h1>{props.title}</h1>
        {props.subtitle && <p class="muted">{props.subtitle}</p>}
      </div>
      {props.actions && <div class="page-actions">{props.actions}</div>}
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div class="loading" role="status">
      <span class="spinner" aria-hidden="true" /> {label}
    </div>
  );
}

export function ErrorBox({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return (
    <div class="alert alert-critical" role="alert">
      {error}
    </div>
  );
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}

export function Field(props: {
  label: string;
  hint?: ComponentChildren;
  children: ComponentChildren;
  id?: string;
}) {
  return (
    <label class="field">
      <span class="field-label">{props.label}</span>
      {props.children}
      {props.hint && <span class="field-hint">{props.hint}</span>}
    </label>
  );
}

/** Accessible modal built on <dialog> (focus trap + Esc handled by the browser). */
export function Modal(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ComponentChildren;
  danger?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) d.showModal();
    if (!props.open && d.open) d.close();
  }, [props.open]);
  return (
    <dialog
      ref={ref}
      class={`modal ${props.danger ? 'modal-danger' : ''}`}
      onClose={props.onClose}
      aria-label={props.title}
    >
      <header class="modal-head">
        <h2>{props.title}</h2>
        <button type="button" class="btn-icon" aria-label="Close" onClick={props.onClose}>
          ×
        </button>
      </header>
      <div class="modal-body">{props.open && props.children}</div>
    </dialog>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      class="btn btn-small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          toast('Copy failed: select the text manually.', 'error');
        }
      }}
    >
      {done ? 'Copied' : label}
    </button>
  );
}

export function JsonView({ value }: { value: unknown }) {
  return <pre class="json">{JSON.stringify(value, null, 2)}</pre>;
}

/** Button that runs an async action, shows a busy state and reports errors as toasts. */
export function ActionButton(props: {
  onClick: () => Promise<unknown>;
  children: ComponentChildren;
  class?: string;
  disabled?: boolean;
  success?: string;
  title?: string;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      class={`btn ${props.class ?? ''}`}
      disabled={busy || props.disabled}
      aria-busy={busy}
      title={props.title}
      onClick={async () => {
        setBusy(true);
        try {
          await props.onClick();
          if (props.success) toast(props.success);
        } catch (e) {
          toastError(e);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy && <span class="spinner spinner-small" aria-hidden="true" />}
      {props.children}
    </button>
  );
}

export function Tabs(props: { tabs: { id: string; label: string; href: string }[]; active: string }) {
  return (
    <nav class="tabs" aria-label="Sections">
      {props.tabs.map((t) => (
        <Link
          key={t.id}
          href={t.href}
          class={`tab ${t.id === props.active ? 'active' : ''}`}
          aria-current={t.id === props.active ? 'page' : undefined}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
