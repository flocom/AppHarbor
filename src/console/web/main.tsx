import './styles.css';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ApiError, get, post, setAccessExpiredHandler, setLoggedOutHandler } from './api';
import { Link, Loading, Toasts, navigate, usePath } from './ui';
import { DeniedPage, EnrollPage, LoginPage } from './pages/auth';
import { DashboardPage } from './pages/dashboard';
import { AppsPage } from './pages/apps';
import { AppNewPage } from './pages/app-new';
import { AppDetailPage } from './pages/app-detail';
import { BuiltinDetailPage, BuiltinPage } from './pages/builtin';
import { PlatformPage } from './pages/platform';
import { SettingsPage } from './pages/settings';
import { AuditPage } from './pages/audit';
import { ApprovalsPage, ConnectorsPage, ConsentPage } from './pages/mcp';

export interface Status {
  email: string;
  display_name: string;
  has_passkeys: boolean;
  authenticated: boolean;
  step_up_fresh: boolean;
}

type Gate =
  | { kind: 'loading' }
  | { kind: 'denied'; email?: string }
  | { kind: 'error'; code?: string }
  | { kind: 'expired' }
  | { kind: 'ok'; status: Status };

// ---------- theme (light / dark / system) ----------

type Theme = 'system' | 'light' | 'dark';
function applyTheme(t: Theme) {
  const root = document.documentElement;
  if (t === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', t);
}
function initialTheme(): Theme {
  const t = localStorage.getItem('console-theme');
  return t === 'light' || t === 'dark' ? t : 'system';
}
applyTheme(initialTheme());

function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(initialTheme());
  const next: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };
  return (
    <button
      type="button"
      class="btn btn-ghost btn-small"
      aria-label={`Theme: ${theme}. Switch to ${next[theme]}`}
      title={`Theme: ${theme}`}
      onClick={() => {
        const t = next[theme];
        setTheme(t);
        if (t === 'system') localStorage.removeItem('console-theme');
        else localStorage.setItem('console-theme', t);
        applyTheme(t);
      }}
    >
      {theme === 'dark' ? '☾' : theme === 'light' ? '☀' : '◐'} <span class="hide-sm">{theme}</span>
    </button>
  );
}

// ---------- layout ----------

const NAV = [
  { href: '/', label: 'Dashboard', match: (p: string) => p === '/' },
  { href: '/apps', label: 'Apps', match: (p: string) => p.startsWith('/apps') },
  { href: '/builtin', label: 'Built-in apps', match: (p: string) => p.startsWith('/builtin') },
  { href: '/platform', label: 'Platform', match: (p: string) => p.startsWith('/platform') },
  { href: '/approvals', label: 'Approvals', match: (p: string) => p.startsWith('/approvals') },
  { href: '/connectors', label: 'AI connectors', match: (p: string) => p.startsWith('/connectors') },
  { href: '/settings', label: 'Settings', match: (p: string) => p.startsWith('/settings') },
  { href: '/audit', label: 'Audit log', match: (p: string) => p.startsWith('/audit') },
];

interface UpdateSummary {
  available: string[];
  updater_state: string | null;
  active_job_id: string | null;
}

/** Light poll of the update summary for the header badge (every 30 s, paused while the tab is hidden). */
function useUpdateSummary(path: string): UpdateSummary | null {
  const [summary, setSummary] = useState<UpdateSummary | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      get<UpdateSummary>('/platform/updates/summary')
        .then((s) => alive && setSummary(s))
        .catch(() => undefined);
    };
    load();
    const t = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [path]);
  return summary;
}

/** Pending MCP approvals of the signed-in admin (nav badge), polled like the update summary. */
function usePendingApprovals(path: string): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      get<{ pending: number }>('/approvals/count')
        .then((r) => alive && setN(r.pending))
        .catch(() => undefined);
    };
    load();
    const t = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [path]);
  return n;
}

function UpdateBadge({ summary }: { summary: UpdateSummary | null }) {
  if (!summary) return null;
  const running = summary.active_job_id !== null;
  const n = summary.available.length;
  if (!running && n === 0) return null;
  const label = running ? 'Update running…' : `${n} update${n === 1 ? '' : 's'} available`;
  return (
    <Link
      href="/platform#updates"
      class={`update-pill ${running ? 'update-pill-running' : ''}`}
      title={running ? 'A stack update is in progress' : `Updates available: ${summary.available.join(', ')}`}
    >
      <span class="update-dot" aria-hidden="true" />
      <span>{label}</span>
    </Link>
  );
}

function Shell({ status, onLogout }: { status: Status; onLogout: () => void }) {
  const path = usePath();
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [path]);
  const updates = useUpdateSummary(path);
  const updateCount = updates?.available.length ?? 0;
  const pendingApprovals = usePendingApprovals(path);
  let page;
  let m: RegExpMatchArray | null;
  if (path === '/') page = <DashboardPage />;
  else if (path === '/apps') page = <AppsPage />;
  else if (path === '/apps-new') page = <AppNewPage />;
  else if ((m = path.match(/^\/apps\/([a-z0-9-]+)(?:\/([a-z-]+))?\/?$/)))
    page = <AppDetailPage slug={m[1]!} tab={m[2] ?? 'overview'} />;
  else if (path === '/builtin') page = <BuiltinPage />;
  else if ((m = path.match(/^\/builtin\/([a-z0-9-]+)\/?$/))) page = <BuiltinDetailPage slug={m[1]!} />;
  else if (path === '/platform') page = <PlatformPage />;
  else if (path === '/settings') page = <SettingsPage me={status} />;
  else if (path === '/audit') page = <AuditPage />;
  else if (path === '/approvals') page = <ApprovalsPage />;
  else if ((m = path.match(/^\/approvals\/([0-9a-f-]{36})\/?$/))) page = <ApprovalsPage id={m[1]!} />;
  else if (path === '/connectors') page = <ConnectorsPage />;
  else page = <p>Page not found.</p>;
  return (
    <div class="shell">
      <a class="skip" href="#main">
        Skip to content
      </a>
      <header class="topbar">
        <button
          type="button"
          class="btn-icon menu-toggle"
          aria-label="Menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(!menuOpen)}
        >
          ☰
        </button>
        <Link href="/" class="brand">
          <span class="brand-mark" aria-hidden="true" />
          AppHarbor <span class="muted">console</span>
        </Link>
        <div class="topbar-right">
          <UpdateBadge summary={updates} />
          <ThemeToggle />
          <span class="user hide-sm" title={status.email}>
            {status.display_name}
          </span>
          <button type="button" class="btn btn-small" onClick={onLogout}>
            Sign out
          </button>
        </div>
      </header>
      <nav class={`sidenav ${menuOpen ? 'open' : ''}`} aria-label="Main">
        {NAV.map((n) => (
          <Link
            key={n.href}
            href={n.href}
            class={n.match(path) ? 'active' : ''}
            aria-current={n.match(path) ? 'page' : undefined}
          >
            {n.label}
            {n.href === '/platform' && updateCount > 0 ? (
              <span class="nav-count" aria-label={`${updateCount} updates available`}>
                {updateCount}
              </span>
            ) : null}
            {n.href === '/approvals' && pendingApprovals > 0 ? (
              <span class="nav-count" aria-label={`${pendingApprovals} approvals waiting`}>
                {pendingApprovals}
              </span>
            ) : null}
          </Link>
        ))}
      </nav>
      <main id="main" tabIndex={-1}>
        {page}
      </main>
    </div>
  );
}

function App() {
  const [gate, setGate] = useState<Gate>({ kind: 'loading' });
  const path = usePath();

  const refresh = async () => {
    try {
      const status = await get<Status>('/auth/status');
      setGate({ kind: 'ok', status });
    } catch (e) {
      if (e instanceof ApiError && e.status === 403)
        setGate({ kind: 'denied', email: e.data.email as string | undefined });
      else if (e instanceof ApiError && (e.code === 'access_expired' || e.code === 'unauthorized'))
        setGate({ kind: 'expired' });
      else setGate({ kind: 'error', code: e instanceof ApiError ? e.code : undefined });
    }
  };
  useEffect(() => {
    void refresh();
    setLoggedOutHandler(() => void refresh());
    setAccessExpiredHandler(() => setGate({ kind: 'expired' }));
  }, []);

  if (gate.kind === 'loading') return <Loading />;
  if (gate.kind === 'denied') return <DeniedPage email={gate.email} />;
  if (gate.kind === 'expired')
    return (
      <div class="center-page">
        <div class="card auth-card">
          <h1>Session expired</h1>
          <p>Your Cloudflare Access session has expired. Reload the page to sign in again.</p>
          <button type="button" class="btn btn-primary" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  if (gate.kind === 'error')
    return (
      <div class="center-page">
        <div class="card auth-card">
          <h1>Console unavailable</h1>
          <p>
            {gate.code === 'console_not_configured'
              ? 'The console is not configured yet: check CF_ACCESS_AUD / CF_ACCESS_TEAM_DOMAIN in .env and the console logs.'
              : gate.code === 'service_unavailable'
                ? 'A platform service (Redis) is unavailable. Try again in a moment.'
                : 'The console could not be reached. Reload the page in a moment.'}
          </p>
          <button type="button" class="btn" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  const s = gate.status;
  if (path === '/enroll')
    return <EnrollPage status={s} onDone={() => void refresh().then(() => navigate('/', true))} />;
  if (!s.authenticated) return <LoginPage status={s} onDone={() => void refresh()} />;
  if (path === '/oauth/authorize') return <ConsentPage />;
  return (
    <Shell
      status={s}
      onLogout={async () => {
        await post('/auth/logout').catch(() => undefined);
        await refresh();
      }}
    />
  );
}

render(
  <>
    <App />
    <Toasts />
  </>,
  document.getElementById('app')!,
);
