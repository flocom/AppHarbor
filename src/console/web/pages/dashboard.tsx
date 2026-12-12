import { get } from '../api';
import type { Alert, AuditRow, ComponentView, Deployment } from '../types';
import {
  Card,
  Empty,
  ErrorBox,
  Link,
  Loading,
  PageHeader,
  POLL_MS,
  StatusBadge,
  Time,
  duration,
  shortSha,
  useData,
} from '../ui';

interface Dashboard {
  components: ComponentView[];
  apps: Record<string, number>;
  deployments: Deployment[];
  audit: AuditRow[];
  alerts: Alert[];
  updates_available?: string[];
}

export function ComponentGrid({ components }: { components: ComponentView[] }) {
  if (!components.length) return <Empty>No component has reported its status yet.</Empty>;
  return (
    <ul class="component-grid">
      {components.map((c) => (
        <li key={c.component} class={`component component-${c.health}`}>
          <div class="component-head">
            <strong>{c.component}</strong>
            <StatusBadge status={c.health} />
          </div>
          <dl class="kv kv-compact">
            <dt>Version</dt>
            <dd>{c.version ? <code>{c.version}</code> : <span class="muted">—</span>}</dd>
            <dt>Reported</dt>
            <dd>
              <Time at={c.updatedAt} />
              {c.stale && <span class="badge badge-warn">stale</span>}
            </dd>
            {c.lastError && (
              <>
                <dt>Last error</dt>
                <dd class="error-text">{c.lastError}</dd>
              </>
            )}
          </dl>
        </li>
      ))}
    </ul>
  );
}

export function AlertList({ alerts }: { alerts: Alert[] }) {
  if (!alerts.length)
    return (
      <div class="alert alert-ok" role="status">
        All systems normal.
      </div>
    );
  return (
    <ul class="alert-list">
      {alerts.map((a) => (
        <li key={a.code + a.message} class={`alert alert-${a.level}`}>
          <span>{a.message}</span>
          {a.link && (
            <Link href={a.link} class="alert-link">
              View
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}

export function DashboardPage() {
  const { data, error, loading } = useData(() => get<Dashboard>('/dashboard'), [], POLL_MS);
  if (loading && !data) return <Loading />;
  return (
    <>
      <PageHeader
        title="Dashboard"
        subtitle="Platform health, deployments and recent activity. Refreshes every 5 seconds."
      />
      <ErrorBox error={error} />
      {data && (
        <div class="grid">
          <Card title="Alerts" class="span-2">
            <AlertList alerts={data.alerts} />
          </Card>
          <Card
            title="Apps"
            actions={
              <Link href="/apps" class="btn btn-small">
                All apps
              </Link>
            }
          >
            <div class="stats">
              <div class="stat">
                <span class="stat-value">{data.apps.total ?? 0}</span>
                <span class="stat-label">Total</span>
              </div>
              <div class="stat stat-ok">
                <span class="stat-value">{data.apps.live ?? 0}</span>
                <span class="stat-label">Live</span>
              </div>
              <div class="stat stat-info">
                <span class="stat-value">{data.apps.deploying ?? 0}</span>
                <span class="stat-label">Deploying</span>
              </div>
              <div class="stat stat-bad">
                <span class="stat-value">{data.apps.failed ?? 0}</span>
                <span class="stat-label">Failed</span>
              </div>
            </div>
          </Card>
          <Card
            title={
              <>
                Platform components{' '}
                {data.updates_available && data.updates_available.length > 0 && (
                  <Link href="/platform#updates" class="badge badge-info">
                    {data.updates_available.length} update{data.updates_available.length === 1 ? '' : 's'}{' '}
                    available
                  </Link>
                )}
              </>
            }
            class="span-3"
            actions={
              <Link href="/platform" class="btn btn-small">
                Platform
              </Link>
            }
          >
            <ComponentGrid components={data.components} />
          </Card>
          <Card title="Recent deployments" class="span-2">
            {data.deployments.length ? (
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">App</th>
                      <th scope="col">Commit</th>
                      <th scope="col">Trigger</th>
                      <th scope="col">Status</th>
                      <th scope="col">Duration</th>
                      <th scope="col">When</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.deployments.map((d) => (
                      <tr key={d.id}>
                        <td>
                          {d.app_deleted ? (
                            <span class="muted">{d.name} (deleted)</span>
                          ) : (
                            <Link href={`/apps/${d.slug}/deployments`}>{d.name}</Link>
                          )}
                        </td>
                        <td>{shortSha(d.commit_sha)}</td>
                        <td>{d.trigger}</td>
                        <td>
                          <StatusBadge status={d.status} />
                        </td>
                        <td>{duration(d.duration_ms)}</td>
                        <td>
                          <Time at={d.created_at} />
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
          <Card
            title="Recent activity"
            actions={
              <Link href="/audit" class="btn btn-small">
                Audit log
              </Link>
            }
          >
            {data.audit.length ? (
              <ul class="activity">
                {data.audit.map((a) => (
                  <li key={a.id}>
                    <code>{a.action}</code>
                    <span class="muted"> {a.actor.replace(/^console:/, '')}</span>
                    {a.app_slug && <span class="muted"> · {a.app_slug}</span>}
                    <br />
                    <small class="muted">
                      <Time at={a.at} />
                    </small>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No activity yet.</Empty>
            )}
          </Card>
        </div>
      )}
    </>
  );
}
