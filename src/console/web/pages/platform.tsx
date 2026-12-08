import { useState } from 'preact/hooks';
import { get, post } from '../api';
import type { ComponentView, Job } from '../types';
import {
  ActionButton,
  Card,
  Empty,
  ErrorBox,
  Field,
  JsonView,
  Loading,
  Modal,
  PageHeader,
  POLL_MS,
  StatusBadge,
  Time,
  duration,
  toast,
  toastError,
  useData,
} from '../ui';
import { ComponentGrid } from './dashboard';
import { UpdatesSection } from './updates';

interface PlatformData {
  components: ComponentView[];
  last_update_job: Job | null;
  backup: { component: ComponentView | null; last_success_at: string | null; jobs: Job[] };
  postgres_version: string | null;
  active_jobs: string[];
}

export function JobsTable({ jobs }: { jobs: Job[] }) {
  const [open, setOpen] = useState<Job | null>(null);
  if (!jobs.length) return <Empty>No job.</Empty>;
  return (
    <>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">#</th>
              <th scope="col">Kind</th>
              <th scope="col">Status</th>
              <th scope="col">Requested by</th>
              <th scope="col">Created</th>
              <th scope="col">Duration</th>
              <th scope="col">
                <span class="sr-only">Details</span>
              </th>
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
                <td>{duration(j.duration_ms)}</td>
                <td>
                  <button type="button" class="btn btn-small" onClick={() => setOpen(j)}>
                    Details
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal open={!!open} title={`Job #${open?.id ?? ''} ${open?.kind ?? ''}`} onClose={() => setOpen(null)}>
        {open && (
          <div class="stack">
            <h3 class="h-small">Payload</h3>
            <JsonView value={open.payload} />
            <h3 class="h-small">Result</h3>
            <JsonView value={open.result} />
          </div>
        )}
      </Modal>
    </>
  );
}

function PgUpgrade({ current, onDone }: { current: string | null; onDone: () => void }) {
  const currentMajor = Number(/^(\d+)/.exec(current ?? '')?.[1] ?? 16);
  const [target, setTarget] = useState(currentMajor + 1);
  const [confirmText, setConfirmText] = useState('');
  const [ack, setAck] = useState(false);
  const phrase = `UPGRADE POSTGRES TO ${target}`;
  return (
    <form
      class="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await post('/platform/pg-major-upgrade', { target_major: target, confirm: confirmText });
          toast('PostgreSQL major upgrade queued.');
          onDone();
        } catch (err) {
          toastError(err);
        }
      }}
    >
      <div class="alert alert-critical">
        <strong>Read before continuing.</strong> A major upgrade stops every database client, takes a fresh
        backup, runs
        <code> pg_upgrade</code> and restarts all apps. Expect several minutes of downtime for every app. Make
        sure the last backup is recent and that your apps support PostgreSQL {target}. The host updater
        performs the upgrade and rolls back on failure, but a restore from backup may be needed in the worst
        case.
      </div>
      <Field label="Target major version" hint={`Current: ${current ?? 'unknown'}`}>
        <input
          type="number"
          min={currentMajor + 1}
          max={30}
          value={target}
          onInput={(e) => setTarget(Number((e.target as HTMLInputElement).value))}
        />
      </Field>
      <label class="check">
        <input
          type="checkbox"
          checked={ack}
          onChange={(e) => setAck((e.target as HTMLInputElement).checked)}
        />
        I understand that all apps will be unavailable during the upgrade.
      </label>
      <Field label={`Type “${phrase}” to confirm`}>
        <input
          value={confirmText}
          autoComplete="off"
          onInput={(e) => setConfirmText((e.target as HTMLInputElement).value)}
        />
      </Field>
      <div class="form-actions">
        <button type="button" class="btn" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" class="btn btn-danger" disabled={!ack || confirmText !== phrase}>
          Queue major upgrade
        </button>
      </div>
    </form>
  );
}

export function PlatformPage() {
  const platform = useData(() => get<PlatformData>('/platform'), [], POLL_MS);
  const jobs = useData(() => get<Job[]>('/platform/jobs?limit=50'), [], POLL_MS);
  const [upgrading, setUpgrading] = useState(false);
  const d = platform.data;
  const active = new Set(d?.active_jobs ?? []);
  return (
    <>
      <PageHeader
        title="Platform"
        subtitle="Docker stack updates, component health, backups and the control job queue."
        actions={
          <>
            <ActionButton
              disabled={active.has('platform_backup')}
              onClick={async () => {
                await post('/platform/backup');
                await platform.reload();
              }}
              success="Backup queued."
            >
              {active.has('platform_backup') ? 'Backup in progress…' : 'Backup now'}
            </ActionButton>
          </>
        }
      />
      <UpdatesSection />
      <ErrorBox error={platform.error} />
      {!d ? (
        <Loading />
      ) : (
        <div class="grid">
          <Card title="Components" class="span-3">
            <ComponentGrid components={d.components} />
            {d.components.length > 0 && (
              <details class="details">
                <summary>Raw component states</summary>
                {d.components.map((c) => (
                  <div key={c.component}>
                    <h3 class="h-small">{c.component}</h3>
                    <JsonView value={c.state} />
                  </div>
                ))}
              </details>
            )}
          </Card>
          <Card title="Backups" class="span-3">
            <dl class="kv kv-compact">
              <dt>Last successful backup</dt>
              <dd>
                {d.backup.last_success_at ? (
                  <Time at={d.backup.last_success_at} />
                ) : (
                  <span class="error-text">none recorded</span>
                )}
              </dd>
              {d.backup.component?.lastError && (
                <>
                  <dt>Last error</dt>
                  <dd class="error-text">{d.backup.component.lastError}</dd>
                </>
              )}
            </dl>
            <JobsTable jobs={d.backup.jobs} />
          </Card>
          <Card title="PostgreSQL major upgrade" class="span-3 card-danger">
            <div class="danger-row">
              <div>
                <strong>Current version: {d.postgres_version ?? 'unknown'}</strong>
                <p class="muted small">
                  Minor updates are applied automatically. Major upgrades are manual and cause downtime.
                </p>
              </div>
              <button
                type="button"
                class="btn btn-danger"
                disabled={active.has('platform_pg_major_upgrade')}
                onClick={() => setUpgrading(true)}
              >
                {active.has('platform_pg_major_upgrade') ? 'Upgrade in progress…' : 'Plan a major upgrade'}
              </button>
            </div>
          </Card>
          <Card title="Job queue" class="span-3">
            <ErrorBox error={jobs.error} />
            {jobs.data ? <JobsTable jobs={jobs.data} /> : <Loading />}
          </Card>
        </div>
      )}
      <Modal open={upgrading} title="PostgreSQL major upgrade" onClose={() => setUpgrading(false)} danger>
        <PgUpgrade
          current={d?.postgres_version ?? null}
          onDone={() => {
            setUpgrading(false);
            void platform.reload();
          }}
        />
      </Modal>
    </>
  );
}
