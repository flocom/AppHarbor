import { get } from '../api';
import type { AppSummary } from '../types';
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
  shortSha,
  useData,
} from '../ui';

export function AppsPage() {
  const { data, error, loading } = useData(() => get<AppSummary[]>('/apps'), [], POLL_MS);
  return (
    <>
      <PageHeader
        title="Apps"
        subtitle="Shopify apps deployed from your private GitHub repositories."
        actions={
          <Link href="/apps-new" class="btn btn-primary">
            New app
          </Link>
        }
      />
      <ErrorBox error={error} />
      {loading && !data ? (
        <Loading />
      ) : (
        <Card>
          {data?.length ? (
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Hostname</th>
                    <th scope="col">Repository</th>
                    <th scope="col">Status</th>
                    <th scope="col">Live commit</th>
                    <th scope="col">Auto-deploy</th>
                    <th scope="col">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {data.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <Link href={`/apps/${a.slug}`}>
                          <strong>{a.name}</strong>
                        </Link>
                        <br />
                        <small class="muted">{a.slug}</small>
                      </td>
                      <td>
                        <a href={`https://${a.hostname}`} target="_blank" rel="noopener noreferrer">
                          {a.hostname}
                        </a>
                      </td>
                      <td>
                        <code>{a.repo_full_name}</code>
                        <small class="muted"> @ {a.branch}</small>
                      </td>
                      <td>
                        <StatusBadge status={a.status} />
                        {a.last_deployment_status && a.last_deployment_status !== a.status && (
                          <small class="muted"> last: {a.last_deployment_status}</small>
                        )}
                      </td>
                      <td>{shortSha(a.current_sha)}</td>
                      <td>{a.auto_deploy ? 'on' : <span class="badge badge-warn">paused</span>}</td>
                      <td>
                        <Time at={a.updated_at} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>
              No app yet. <Link href="/apps-new">Create your first app</Link>.
            </Empty>
          )}
        </Card>
      )}
    </>
  );
}
