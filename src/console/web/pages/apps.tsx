import { useState } from 'preact/hooks';
import { get, post } from '../api';
import type { AppSummary, DeletedApp } from '../types';
import {
  Badge,
  Card,
  Empty,
  ErrorBox,
  Field,
  Link,
  Loading,
  Modal,
  PageHeader,
  POLL_MS,
  StatusBadge,
  Time,
  shortSha,
  toast,
  toastError,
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
      <DeletedApps />
    </>
  );
}

/**
 * Deleted apps that kept their data: their slug (and address) stay reserved so a new app never
 * inherits the old database or Redis keys. Purging the data frees the slug.
 */
function DeletedApps() {
  const { data, error, reload } = useData(() => get<DeletedApp[]>('/apps?deleted=1'), [], POLL_MS);
  const [purging, setPurging] = useState<DeletedApp | null>(null);
  if (!data?.length && !error) return null;
  return (
    <Card title="Deleted apps (slug reserved)">
      <ErrorBox error={error} />
      <p class="muted small">
        These apps were deleted with their data kept: their slug and address stay reserved until the data is
        purged. Purging drops the database and the Redis keys (irreversible) and frees the slug for a new app.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Address</th>
              <th scope="col">Data kept</th>
              <th scope="col">Deleted</th>
              <th scope="col">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(data ?? []).map((a) => (
              <tr key={a.id}>
                <td>
                  <strong>{a.name}</strong>
                  <br />
                  <small class="muted">{a.slug}</small>
                </td>
                <td>
                  <code>{a.hostname}</code>
                </td>
                <td>
                  {a.data_kept.database && (
                    <>
                      database <code>{a.data_kept.database}</code>
                      <br />
                    </>
                  )}
                  {a.data_kept.redis_keys === true && 'Redis keys'}
                  {a.data_kept.redis_keys === null && <small class="muted">Redis keys: unknown</small>}
                  {!a.data_kept.database && a.data_kept.redis_keys === false && (
                    <small class="muted">none (cleanup incomplete)</small>
                  )}
                  <br />
                  <small class="muted">{a.note}</small>
                </td>
                <td>
                  <Time at={a.deleted_at} />
                  {a.last_delete_failed && <Badge tone="bad">last cleanup failed</Badge>}
                </td>
                <td>
                  {a.deletion_in_progress ? (
                    <Badge tone="info">deleting…</Badge>
                  ) : (
                    <button type="button" class="btn btn-danger btn-small" onClick={() => setPurging(a)}>
                      Purge data
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal
        open={purging !== null}
        title={`Purge the data of ${purging?.name ?? ''}`}
        onClose={() => setPurging(null)}
        danger
      >
        {purging && (
          <PurgeForm
            app={purging}
            onDone={async () => {
              setPurging(null);
              await reload();
            }}
          />
        )}
      </Modal>
    </Card>
  );
}

function PurgeForm({ app, onDone }: { app: DeletedApp; onDone: () => Promise<void> }) {
  const [confirmSlug, setConfirmSlug] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      class="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await post(`/apps/${app.slug}/purge`, { confirm_slug: confirmSlug });
          toast(`Purge of ${app.name} queued: the slug is freed when it finishes.`);
          await onDone();
        } catch (err) {
          toastError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div class="alert alert-critical">
        This drops the database and the Redis keys of the deleted app <strong>{app.slug}</strong>{' '}
        (irreversible, all data lost), then frees <strong>{app.hostname}</strong> for a new app. Requires
        passkey confirmation.
      </div>
      <Field label={`Type the slug “${app.slug}” to confirm`}>
        <input
          value={confirmSlug}
          onInput={(e) => setConfirmSlug((e.target as HTMLInputElement).value)}
          autoComplete="off"
        />
      </Field>
      <div class="form-actions">
        <button type="button" class="btn" onClick={() => void onDone()}>
          Cancel
        </button>
        <button
          type="submit"
          class="btn btn-danger"
          disabled={confirmSlug !== app.slug || busy}
          aria-busy={busy}
        >
          Purge data
        </button>
      </div>
    </form>
  );
}
