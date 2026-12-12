import { useEffect, useRef, useState } from 'preact/hooks';
import { get, patch, post, put } from '../api';
import type { AppFull, Deployment, EnvVar, Job } from '../types';
import {
  ActionButton,
  Badge,
  Card,
  Empty,
  ErrorBox,
  Field,
  Loading,
  Modal,
  PageHeader,
  POLL_MS,
  StatusBadge,
  Tabs,
  Time,
  duration,
  navigate,
  shortSha,
  toast,
  toastError,
  useData,
} from '../ui';
import { AppSettingsFields, type AppForm } from './app-new';

interface Detail {
  app: AppFull;
  current_deployment: Deployment | null;
  database: { db_name: string; role_name: string; created_at: string } | null;
  dns?: {
    status: 'pending' | 'active' | 'conflict' | 'error' | 'not_managed';
    zone: string | null;
    last_error: string | null;
    attempts: number;
    next_attempt_at: string | null;
    synced_at: string | null;
  };
  jobs: Pick<Job, 'id' | 'kind' | 'status' | 'created_at' | 'started_at' | 'finished_at' | 'requested_by'>[];
}

const TABS = ['overview', 'deployments', 'logs', 'env', 'settings'] as const;
const TAB_LABELS: Record<string, string> = {
  overview: 'Overview',
  deployments: 'Deployments',
  logs: 'Logs',
  env: 'Environment',
  settings: 'Settings',
};

export function AppDetailPage({ slug, tab }: { slug: string; tab: string }) {
  const detail = useData(() => get<Detail>(`/apps/${slug}`), [slug], POLL_MS);
  if (detail.loading && !detail.data) return <Loading />;
  if (!detail.data) return <ErrorBox error={detail.error ?? 'Not found.'} />;
  const { app } = detail.data;
  const active = (TABS as readonly string[]).includes(tab) ? tab : 'overview';
  return (
    <>
      <PageHeader
        title={
          <>
            {app.name} <StatusBadge status={app.status} />
          </>
        }
        subtitle={
          <>
            <a href={`https://${app.hostname}`} target="_blank" rel="noopener noreferrer">
              https://{app.hostname}
            </a>{' '}
            · <code>{app.repo_full_name}</code> @ {app.branch}
            {!app.auto_deploy && (
              <>
                {' '}
                · <Badge tone="warn">auto-deploy paused</Badge>
              </>
            )}
          </>
        }
        actions={<AppActions detail={detail.data} reload={detail.reload} />}
      />
      <Tabs
        active={active}
        tabs={TABS.map((t) => ({
          id: t,
          label: TAB_LABELS[t]!,
          href: `/apps/${slug}${t === 'overview' ? '' : `/${t}`}`,
        }))}
      />
      {active === 'overview' && <Overview detail={detail.data} reload={detail.reload} />}
      {active === 'deployments' && <Deployments app={app} />}
      {active === 'logs' && <Logs app={app} />}
      {active === 'env' && <EnvEditor app={app} />}
      {active === 'settings' && <Settings app={app} reload={detail.reload} />}
    </>
  );
}

function AppActions({ detail, reload }: { detail: Detail; reload: () => Promise<void> }) {
  const { app } = detail;
  const disabled = app.status === 'deleting';
  return (
    <>
      <ActionButton
        class="btn-primary"
        disabled={disabled}
        onClick={async () => {
          await post(`/apps/${app.slug}/deploy`, {});
          await reload();
        }}
        success="Deployment of the latest commit queued."
      >
        Deploy now
      </ActionButton>
      <ActionButton
        disabled={disabled || !detail.current_deployment?.commit_sha}
        title="Rebuild and redeploy the live commit"
        onClick={async () => {
          await post(`/apps/${app.slug}/redeploy`, {});
          await reload();
        }}
        success="Redeploy queued."
      >
        Redeploy
      </ActionButton>
      <ActionButton
        disabled={disabled || !app.current_deployment_id}
        onClick={() => post(`/apps/${app.slug}/restart`, {})}
        success="Restart queued."
      >
        Restart
      </ActionButton>
    </>
  );
}

const DNS_LABELS: Record<string, { tone: 'ok' | 'warn' | 'bad' | 'muted'; label: string }> = {
  active: { tone: 'ok', label: 'active' },
  pending: { tone: 'muted', label: 'pending' },
  conflict: { tone: 'bad', label: 'conflict' },
  error: { tone: 'warn', label: 'error (retrying)' },
  not_managed: { tone: 'muted', label: 'wildcard (not managed)' },
};

function DnsCard({
  app,
  dns,
  reload,
}: {
  app: Detail['app'];
  dns: NonNullable<Detail['dns']>;
  reload: () => unknown;
}) {
  const l = DNS_LABELS[dns.status] ?? { tone: 'muted' as const, label: dns.status };
  return (
    <Card title="DNS">
      <dl class="kv kv-compact">
        <dt>URL</dt>
        <dd>
          <a href={`https://${app.hostname}`} target="_blank" rel="noopener noreferrer">
            https://{app.hostname}
          </a>
        </dd>
        <dt>Status</dt>
        <dd>
          <Badge tone={l.tone}>{l.label}</Badge>
          {dns.zone && <span class="muted small"> zone {dns.zone}</span>}
        </dd>
        {dns.last_error && (
          <>
            <dt>Detail</dt>
            <dd class={dns.status === 'not_managed' ? 'muted small' : 'error-text'}>{dns.last_error}</dd>
          </>
        )}
        {dns.next_attempt_at && (
          <>
            <dt>Next attempt</dt>
            <dd>
              <Time at={dns.next_attempt_at} />
            </dd>
          </>
        )}
        <dt>Last sync</dt>
        <dd>
          <Time at={dns.synced_at} />
        </dd>
      </dl>
      <div class="form-actions">
        <ActionButton
          onClick={async () => {
            await post(`/apps/${app.slug}/dns/retry`, {});
            await reload();
          }}
          success="DNS sync queued."
        >
          Retry
        </ActionButton>
      </div>
    </Card>
  );
}

function Overview({ detail, reload }: { detail: Detail; reload: () => unknown }) {
  const { app, current_deployment: d, database, jobs } = detail;
  return (
    <div class="grid">
      <Card title="Current deployment" class="span-2">
        {d ? (
          <dl class="kv">
            <dt>Status</dt>
            <dd>
              <StatusBadge status={d.status} />
            </dd>
            <dt>Commit</dt>
            <dd>
              {shortSha(d.commit_sha)} {d.commit_message && <span class="muted">{d.commit_message}</span>}
            </dd>
            <dt>Trigger</dt>
            <dd>{d.trigger}</dd>
            <dt>Live since</dt>
            <dd>
              <Time at={d.finished_at} />
            </dd>
            <dt>Build time</dt>
            <dd>{duration(d.duration_ms)}</dd>
          </dl>
        ) : (
          <Empty>Not deployed yet. The first deployment starts automatically after creation.</Empty>
        )}
      </Card>
      <Card title="Configuration">
        <dl class="kv kv-compact">
          <dt>Build</dt>
          <dd>
            {app.build_mode}
            {app.root_dir !== '.' && (
              <>
                {' '}
                in <code>{app.root_dir}</code>
              </>
            )}
          </dd>
          <dt>Port</dt>
          <dd>{app.port}</dd>
          <dt>Health check</dt>
          <dd>
            <code>{app.healthcheck_path}</code>
          </dd>
          <dt>Resources</dt>
          <dd>
            {app.memory_mb} MB · {app.cpu_millis / 1000} CPU
          </dd>
          <dt>Database</dt>
          <dd>{app.wants_database ? database ? <code>{database.db_name}</code> : 'pending' : 'none'}</dd>
          <dt>Redis</dt>
          <dd>{app.wants_redis ? 'yes' : 'no'}</dd>
          <dt>Last checked</dt>
          <dd>
            <Time at={app.last_checked_at} /> {app.last_seen_sha && shortSha(app.last_seen_sha)}
          </dd>
        </dl>
      </Card>
      {detail.dns && <DnsCard app={app} dns={detail.dns} reload={reload} />}
      <Card title="Recent jobs" class="span-3">
        {jobs.length ? (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Status</th>
                  <th scope="col">Requested by</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={j.id}>
                    <td>{j.id}</td>
                    <td>
                      <code>{j.kind}</code>
                    </td>
                    <td>
                      <StatusBadge status={j.status} />
                    </td>
                    <td>{j.requested_by.replace(/^console:/, '')}</td>
                    <td>
                      <Time at={j.created_at} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>No job yet.</Empty>
        )}
      </Card>
    </div>
  );
}

function Deployments({ app }: { app: AppFull }) {
  const list = useData(
    () => get<Deployment[]>(`/apps/${app.slug}/deployments?limit=50`),
    [app.slug],
    POLL_MS,
  );
  const [logsOf, setLogsOf] = useState<Deployment | null>(null);
  return (
    <>
      <Card title="Deployment history">
        {list.loading && !list.data ? (
          <Loading />
        ) : list.data?.length ? (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Commit</th>
                  <th scope="col">Trigger</th>
                  <th scope="col">Status</th>
                  <th scope="col">Duration</th>
                  <th scope="col">Started</th>
                  <th scope="col">
                    <span class="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((d) => (
                  <tr key={d.id} class={d.current ? 'row-current' : ''}>
                    <td>
                      {shortSha(d.commit_sha)} {d.current && <Badge tone="ok">current</Badge>}
                      {d.commit_message && (
                        <>
                          <br />
                          <small class="muted">{d.commit_message.split('\n')[0]}</small>
                        </>
                      )}
                      {d.error && (
                        <>
                          <br />
                          <small class="error-text">{d.error}</small>
                        </>
                      )}
                    </td>
                    <td>
                      {d.trigger}
                      {d.requested_by && (
                        <small class="muted"> · {d.requested_by.replace(/^console:/, '')}</small>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={d.status} />
                    </td>
                    <td>{duration(d.duration_ms)}</td>
                    <td>
                      <Time at={d.started_at ?? d.created_at} />
                    </td>
                    <td class="row-actions">
                      <button type="button" class="btn btn-small" onClick={() => setLogsOf(d)}>
                        Build log
                      </button>
                      {!d.current && (d.status === 'live' || d.status === 'superseded') && (
                        <ActionButton
                          class="btn-small"
                          onClick={async () => {
                            if (!confirm(`Roll back ${app.name} to ${d.commit_sha?.slice(0, 7) ?? d.id}?`))
                              return;
                            await post(`/apps/${app.slug}/rollback`, { deployment_id: d.id });
                            toast('Rollback queued.');
                          }}
                        >
                          Roll back
                        </ActionButton>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>No deployment yet.</Empty>
        )}
      </Card>
      <Modal
        open={!!logsOf}
        title={`Build log ${logsOf?.commit_sha?.slice(0, 7) ?? ''}`}
        onClose={() => setLogsOf(null)}
      >
        {logsOf && <BuildLog slug={app.slug} deployment={logsOf} />}
      </Modal>
    </>
  );
}

interface LogLine {
  seq: number;
  at: string;
  stream: string;
  line: string;
}

/** Build/deploy log, fetched incrementally (cursor = last seq) every 2s until the deployment ends. */
export function BuildLog({ slug, deployment }: { slug: string; deployment: Deployment }) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [status, setStatus] = useState(deployment.status);
  const [error, setError] = useState<string | null>(null);
  const after = useRef(-1);
  const box = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState === 'hidden') {
        timer = setTimeout(tick, 2000);
        return;
      }
      try {
        const r = await get<{ status: string; done: boolean; lines: LogLine[]; next_after: number }>(
          `/apps/${slug}/deployments/${deployment.id}/logs?after=${after.current}&limit=1000`,
        );
        if (stop) return;
        after.current = r.next_after;
        if (r.lines.length) setLines((prev) => [...prev, ...r.lines].slice(-20_000));
        setStatus(r.status);
        setError(null);
        if (!r.done || r.lines.length) timer = setTimeout(tick, r.lines.length >= 1000 ? 50 : 2000);
      } catch (e) {
        setError(String((e as Error).message));
        timer = setTimeout(tick, 5000);
      }
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [slug, deployment.id]);
  useEffect(() => {
    if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);
  return (
    <div class="stack">
      <div class="log-toolbar">
        <StatusBadge status={status} /> <span class="muted">{lines.length} lines</span>
      </div>
      <ErrorBox error={error} />
      <pre
        class="log"
        ref={box}
        tabIndex={0}
        aria-label="Build log"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {lines.length ? (
          lines.map((l) => (
            <div key={l.seq} class={`log-line log-${l.stream}`}>
              <span class="log-ts">{new Date(l.at).toLocaleTimeString()}</span>
              {l.line}
            </div>
          ))
        ) : (
          <span class="muted">No log line yet.</span>
        )}
      </pre>
    </div>
  );
}

function Logs({ app }: { app: AppFull }) {
  const deployments = useData(() => get<Deployment[]>(`/apps/${app.slug}/deployments?limit=1`), [app.slug]);
  const runtime = useData(
    () =>
      get<{ lines: { ts: string | null; stream: string; line: string }[] }>(`/apps/${app.slug}/runtime-logs`),
    [app.slug],
    POLL_MS,
  );
  const box = useRef<HTMLPreElement>(null);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [runtime.data]);
  const latest = deployments.data?.[0];
  const lines = (runtime.data?.lines ?? []).filter(
    (l) => !filter || l.line.toLowerCase().includes(filter.toLowerCase()),
  );
  return (
    <div class="stack">
      <Card
        title="Runtime logs"
        actions={
          <input
            type="search"
            class="input-small"
            placeholder="Filter…"
            aria-label="Filter runtime logs"
            value={filter}
            onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
          />
        }
      >
        <p class="muted small">
          Last 500 lines of the running container (secrets redacted). Refreshes every 5 seconds.
        </p>
        <pre class="log" ref={box} tabIndex={0} aria-label="Runtime log">
          {lines.length ? (
            lines.map((l, i) => (
              <div key={i} class={`log-line log-${l.stream}`}>
                {l.ts && <span class="log-ts">{new Date(l.ts).toLocaleTimeString()}</span>}
                {l.line}
              </div>
            ))
          ) : (
            <span class="muted">No runtime log.</span>
          )}
        </pre>
      </Card>
      <Card title="Latest build log">
        {latest ? <BuildLog slug={app.slug} deployment={latest} /> : <Empty>No deployment yet.</Empty>}
      </Card>
    </div>
  );
}

// ---------- environment variables ----------

interface Draft {
  key: string;
  value: string;
  is_secret: boolean;
  original?: EnvVar;
  revealed?: boolean;
  dirty: boolean;
}

function EnvEditor({ app }: { app: AppFull }) {
  const env = useData(() => get<EnvVar[]>(`/apps/${app.slug}/env`), [app.slug]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [deleted, setDeleted] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (env.data) {
      setDrafts(
        env.data.map((v) => ({
          key: v.key,
          value: v.value ?? '',
          is_secret: v.is_secret,
          original: v,
          dirty: false,
        })),
      );
      setDeleted([]);
    }
  }, [env.data]);
  const update = (i: number, p: Partial<Draft>) =>
    setDrafts(drafts.map((d, j) => (j === i ? { ...d, ...p, dirty: true } : d)));
  const dirty = drafts.some((d) => d.dirty) || deleted.length > 0;

  const reveal = async (i: number) => {
    try {
      const r = await post<{ value: string }>(`/apps/${app.slug}/env/${drafts[i]!.key}/reveal`, {});
      setDrafts(drafts.map((d, j) => (j === i ? { ...d, value: r.value, revealed: true } : d)));
    } catch (e) {
      toastError(e);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      const set = drafts
        .filter((d) => d.dirty)
        .map((d) => {
          if (d.original?.is_secret && !d.revealed && d.value === '' && d.key === d.original.key)
            throw new Error(`Enter a new value for the secret ${d.key} (or reveal it first).`);
          return { key: d.key.trim(), value: d.value, is_secret: d.is_secret };
        });
      const renamed = drafts
        .filter((d) => d.original && d.key !== d.original.key)
        .map((d) => d.original!.key);
      const r = await put<{ deduped: boolean }>(`/apps/${app.slug}/env`, {
        set,
        delete: [...deleted, ...renamed],
      });
      toast(
        r.deduped
          ? 'Saved. A deployment was already queued and will use the new values.'
          : 'Saved. Redeploy queued to apply the changes.',
      );
      await env.reload();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  if (env.loading && !env.data) return <Loading />;
  return (
    <Card
      title="Environment variables"
      actions={
        <>
          <button
            type="button"
            class="btn btn-small"
            onClick={() => setDrafts([...drafts, { key: '', value: '', is_secret: true, dirty: true }])}
          >
            Add variable
          </button>
          <button
            type="button"
            class="btn btn-primary btn-small"
            disabled={!dirty || busy}
            aria-busy={busy}
            onClick={save}
          >
            Save and redeploy
          </button>
        </>
      }
    >
      <ErrorBox error={env.error} />
      <p class="muted small">
        Values are encrypted at rest. Secret values are never shown unless you reveal them (passkey
        confirmation required).
        <code> DATABASE_URL</code>/<code>REDIS_URL</code> are injected by the platform when enabled.
      </p>
      {drafts.length ? (
        <div class="table-wrap">
          <table class="env-table">
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Value</th>
                <th scope="col">Secret</th>
                <th scope="col">
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {drafts.map((d, i) => {
                const masked = d.original?.is_secret && !d.revealed && !d.dirty;
                return (
                  <tr key={i} class={d.dirty ? 'row-dirty' : ''}>
                    <td>
                      <input
                        value={d.key}
                        aria-label="Key"
                        class="mono"
                        maxLength={128}
                        placeholder="MY_VARIABLE"
                        onInput={(e) =>
                          update(i, { key: (e.target as HTMLInputElement).value.toUpperCase() })
                        }
                      />
                    </td>
                    <td>
                      {masked ? (
                        <div class="masked">
                          <span aria-label="hidden value">••••••••••••</span>
                          <button type="button" class="btn btn-small" onClick={() => reveal(i)}>
                            Reveal
                          </button>
                          <button
                            type="button"
                            class="btn btn-small"
                            onClick={() => update(i, { value: '' })}
                          >
                            Replace
                          </button>
                        </div>
                      ) : (
                        <textarea
                          class="mono"
                          rows={1}
                          aria-label={`Value of ${d.key || 'new variable'}`}
                          value={d.value}
                          placeholder={d.original?.is_secret && !d.revealed ? 'New secret value' : ''}
                          spellcheck={false}
                          autoComplete="off"
                          onInput={(e) => update(i, { value: (e.target as HTMLTextAreaElement).value })}
                        />
                      )}
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        aria-label="Secret"
                        checked={d.is_secret}
                        onChange={(e) =>
                          update(i, {
                            is_secret: (e.target as HTMLInputElement).checked,
                            ...(masked ? { value: '' } : {}),
                          })
                        }
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        class="btn btn-small btn-danger-ghost"
                        onClick={() => {
                          if (d.original) setDeleted([...deleted, d.original.key]);
                          setDrafts(drafts.filter((_, j) => j !== i));
                        }}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>No variable yet.</Empty>
      )}
    </Card>
  );
}

// ---------- settings & danger zone ----------

function Settings({ app, reload }: { app: AppFull; reload: () => Promise<void> }) {
  const [form, setForm] = useState<AppForm>({
    name: app.name,
    branch: app.branch,
    root_dir: app.root_dir,
    build_mode: app.build_mode,
    dockerfile_path: app.dockerfile_path,
    port: app.port,
    healthcheck_path: app.healthcheck_path,
    memory_mb: app.memory_mb,
    cpu_millis: app.cpu_millis,
    auto_deploy: app.auto_deploy,
    wants_database: app.wants_database,
    wants_redis: app.wants_redis,
  });
  const [deleting, setDeleting] = useState(false);
  const set = (p: Partial<AppForm>) => setForm({ ...form, ...p });
  return (
    <div class="stack">
      <Card title="Settings">
        <form
          class="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await patch(`/apps/${app.slug}`, form);
              toast('Settings saved. Deploy to apply build or runtime changes.');
              await reload();
            } catch (err) {
              toastError(err);
            }
          }}
        >
          <Field label="Name">
            <input
              value={form.name}
              required
              maxLength={120}
              onInput={(e) => set({ name: (e.target as HTMLInputElement).value })}
            />
          </Field>
          <AppSettingsFields form={form} set={set} />
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">
              Save settings
            </button>
          </div>
        </form>
      </Card>
      <Card title="Danger zone" class="card-danger">
        <div class="danger-row">
          <div>
            <strong>{app.auto_deploy ? 'Pause auto-deploy' : 'Resume auto-deploy'}</strong>
            <p class="muted small">
              New pushes to {app.branch} {app.auto_deploy ? 'will no longer' : 'will'} be deployed
              automatically.
            </p>
          </div>
          <ActionButton
            onClick={async () => {
              await patch(`/apps/${app.slug}`, { auto_deploy: !app.auto_deploy });
              await reload();
            }}
            success="Saved."
          >
            {app.auto_deploy ? 'Pause' : 'Resume'}
          </ActionButton>
        </div>
        <div class="danger-row">
          <div>
            <strong>Delete this app</strong>
            <p class="muted small">
              Stops the containers and removes the app. Requires passkey confirmation.
            </p>
          </div>
          <button
            type="button"
            class="btn btn-danger"
            onClick={() => setDeleting(true)}
            disabled={app.status === 'deleting'}
          >
            Delete app
          </button>
        </div>
      </Card>
      <Modal open={deleting} title={`Delete ${app.name}`} onClose={() => setDeleting(false)} danger>
        <DeleteForm app={app} onDone={() => setDeleting(false)} />
      </Modal>
    </div>
  );
}

function DeleteForm({ app, onDone }: { app: AppFull; onDone: () => void }) {
  const [confirmSlug, setConfirmSlug] = useState('');
  const [dropDb, setDropDb] = useState(false);
  const [confirmDrop, setConfirmDrop] = useState('');
  const [busy, setBusy] = useState(false);
  const dropPhrase = `DROP DATABASE ${app.slug}`;
  const ok = confirmSlug === app.slug && (!dropDb || confirmDrop === dropPhrase);
  return (
    <form
      class="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await post(`/apps/${app.slug}/delete`, {
            confirm_slug: confirmSlug,
            drop_database: dropDb,
            ...(dropDb ? { confirm_drop: confirmDrop } : {}),
          });
          toast(
            dropDb
              ? `Deletion of ${app.name} queued.`
              : `Deletion of ${app.name} queued. Data kept: the slug stays reserved until the data is purged.`,
          );
          onDone();
          navigate('/apps');
        } catch (err) {
          toastError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div class="alert alert-critical">
        This stops <strong>{app.hostname}</strong> and deletes the app, its deployments and environment
        variables.
      </div>
      <p class="muted small">
        If you keep the data (database, Redis keys), the slug <strong>{app.slug}</strong> and its address stay
        reserved until the data is purged (Apps, Deleted apps). Drop the data to free them for a new app.
      </p>
      <Field label={`Type the slug “${app.slug}” to confirm`}>
        <input
          value={confirmSlug}
          onInput={(e) => setConfirmSlug((e.target as HTMLInputElement).value)}
          autoComplete="off"
        />
      </Field>
      <label class="check">
        <input
          type="checkbox"
          checked={dropDb}
          onChange={(e) => setDropDb((e.target as HTMLInputElement).checked)}
        />
        Also drop the app's data: database and Redis keys (irreversible, all data lost; frees the slug)
      </label>
      {dropDb && (
        <Field label={`Type “${dropPhrase}” to confirm`}>
          <input
            value={confirmDrop}
            onInput={(e) => setConfirmDrop((e.target as HTMLInputElement).value)}
            autoComplete="off"
          />
        </Field>
      )}
      <div class="form-actions">
        <button type="button" class="btn" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" class="btn btn-danger" disabled={!ok || busy} aria-busy={busy}>
          Delete permanently
        </button>
      </div>
    </form>
  );
}
