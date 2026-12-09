import { useEffect, useState } from 'preact/hooks';
import { get, post } from '../api';
import type { Job } from '../types';
import {
  ActionButton,
  Badge,
  Card,
  Empty,
  ErrorBox,
  Field,
  JsonView,
  Loading,
  Modal,
  StatusBadge,
  Time,
  duration,
  toast,
  toastError,
  useData,
  type Tone,
} from '../ui';

export interface UpdateRow {
  component: string;
  current_version: string | null;
  current_digest: string | null;
  available_version: string | null;
  available_digest: string | null;
  update_available: boolean;
  health: string;
  last_checked_at: string | null;
  reported_at: string | null;
}
interface Updater {
  state: 'idle' | 'checking' | 'updating' | 'rolling_back' | 'paused' | 'unknown';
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
interface ComponentResult {
  component: string;
  outcome:
    | 'updated'
    | 'up_to_date'
    | 'update_available'
    | 'failed_rolled_back'
    | 'skipped_bad_image'
    | 'skipped_manual_pin'
    | 'check_failed'
    | 'not_deployed'
    | 'failed'
    | 'unknown';
  from: string | null;
  to: string | null;
  message: string | null;
}
type UpdateJob = Job & {
  check_only: boolean;
  components: string[] | null;
  override_pause: boolean;
  results: ComponentResult[];
};
interface UpdatesData {
  components: UpdateRow[];
  updater: Updater;
  update_available: string[];
  active_job: UpdateJob | null;
  history: UpdateJob[];
  override_confirm: string;
}

const STATE_LABEL: Record<Updater['state'], [string, Tone]> = {
  idle: ['idle', 'ok'],
  checking: ['checking for updates', 'info'],
  updating: ['updating', 'info'],
  rolling_back: ['rolling back', 'warn'],
  paused: ['paused', 'warn'],
  unknown: ['not reported', 'muted'],
};

const OUTCOME: Record<ComponentResult['outcome'], [string, Tone]> = {
  updated: ['updated', 'ok'],
  up_to_date: ['up to date', 'muted'],
  update_available: ['update available', 'info'],
  failed_rolled_back: ['failed, rolled back', 'bad'],
  skipped_bad_image: ['skipped: image failed before', 'warn'],
  skipped_manual_pin: ['skipped: pinned manually', 'muted'],
  check_failed: ['check failed', 'warn'],
  not_deployed: ['not deployed', 'muted'],
  failed: ['failed', 'bad'],
  unknown: ['unknown', 'muted'],
};

function Version({ v, d }: { v: string | null; d: string | null }) {
  if (!v && !d) return <span class="muted">—</span>;
  return (
    <span>
      {v && <code>{v}</code>}
      {d && (
        <small class="muted mono digest" title={d}>
          {' '}
          {d}
        </small>
      )}
    </span>
  );
}

export function ResultList({ results }: { results: ComponentResult[] }) {
  if (!results.length) return <span class="muted">—</span>;
  return (
    <ul class="result-list">
      {results.map((r) => (
        <li key={r.component}>
          <strong>{r.component}</strong> <Badge tone={OUTCOME[r.outcome][1]}>{OUTCOME[r.outcome][0]}</Badge>
          {(r.from || r.to) && (
            <small class="muted">
              {r.from ?? '?'} → {r.to ?? '?'}
            </small>
          )}
          {r.message && <div class="small muted">{r.message}</div>}
        </li>
      ))}
    </ul>
  );
}

function scopeOf(j: UpdateJob) {
  if (j.check_only) return 'check only';
  if (!j.components) return 'everything';
  return j.components.length > 3 ? `${j.components.length} components` : j.components.join(', ');
}

/** "Live" elapsed time: ticks every second while the updater is busy. */
function useElapsed(u: Updater | undefined) {
  const [base, setBase] = useState(() => Date.now());
  useEffect(() => {
    setBase(Date.now());
    if (!u?.busy) return;
    const t = setInterval(() => setBase(Date.now()), 1000);
    return () => clearInterval(t);
  }, [u?.busy, u?.elapsed_ms]);
  if (!u || u.elapsed_ms === null) return null;
  return u.busy ? u.elapsed_ms + (Date.now() - base) : u.elapsed_ms;
}

interface Pending {
  components: string[] | 'all';
  override: boolean;
}

function ConfirmUpdate({
  pending,
  paused,
  overrideConfirm,
  onDone,
}: {
  pending: Pending;
  paused: boolean;
  overrideConfirm: string;
  onDone: (queued: boolean) => void;
}) {
  const [override, setOverride] = useState(pending.override);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const blocked = paused && (!override || typed !== overrideConfirm);
  const names = pending.components === 'all' ? 'every component' : pending.components.join(', ');
  return (
    <form
      class="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (blocked) return;
        setBusy(true);
        try {
          await post('/platform/updates/apply', {
            ...(pending.components === 'all' ? { all: true } : { components: pending.components }),
            ...(paused ? { override_pause: true, confirm_override: typed } : {}),
          });
          toast('Update queued. Progress is shown below.');
          onDone(true);
        } catch (err) {
          toastError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p>
        Update <strong>{names}</strong> to the latest published image.
      </p>
      <div class="alert alert-info">
        Updates are <strong>zero-downtime</strong>: services are recreated one at a time behind health checks
        (the app hosts blue then green, the database through its replica). If a new image fails its health
        check, the updater <strong>automatically rolls back</strong> to the previous image and marks that
        image as bad. Your passkey is required.
      </div>
      {paused && (
        <div class="stack">
          <div class="alert alert-warning">
            <strong>The updater is paused.</strong> Automatic updates were stopped (for example after repeated
            failures or by an operator). Updating anyway overrides the pause for this run only.
          </div>
          <label class="check">
            <input
              type="checkbox"
              checked={override}
              onChange={(e) => setOverride((e.target as HTMLInputElement).checked)}
            />
            Update anyway, overriding the pause
          </label>
          {override && (
            <Field label={`Type “${overrideConfirm}” to confirm`}>
              <input
                value={typed}
                autoComplete="off"
                onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
              />
            </Field>
          )}
        </div>
      )}
      <div class="form-actions">
        <button type="button" class="btn" onClick={() => onDone(false)}>
          Cancel
        </button>
        <button
          type="submit"
          class={`btn ${paused ? 'btn-danger' : 'btn-primary'}`}
          disabled={busy || blocked}
          aria-busy={busy}
        >
          {paused ? 'Update anyway' : 'Update now'}
        </button>
      </div>
    </form>
  );
}

export function UpdatesSection() {
  const [fast, setFast] = useState(false);
  const q = useData(() => get<UpdatesData>('/platform/updates'), [fast], fast ? 2500 : 5000);
  const d = q.data;
  const busy = Boolean(d && (d.active_job || d.updater.busy));
  useEffect(() => setFast(busy), [busy]);
  const elapsed = useElapsed(d?.updater);
  const [pending, setPending] = useState<Pending | null>(null);
  const [details, setDetails] = useState<UpdateJob | null>(null);
  const loaded = d !== undefined;
  useEffect(() => {
    // Deep link from the header badge / dashboard alert: /platform#updates.
    if (loaded && location.hash === '#updates') document.getElementById('updates')?.scrollIntoView();
  }, [loaded]);

  if (!d) return <Card title="Updates">{q.error ? <ErrorBox error={q.error} /> : <Loading />}</Card>;
  const u = d.updater;
  const paused = u.state === 'paused';
  const lastDone = d.history.find((j) => j.status !== 'queued' && j.status !== 'running' && !j.check_only);
  const [stateLabel, stateTone] = STATE_LABEL[u.state];

  return (
    <div id="updates" class="stack">
      <Card
        title={
          <>
            Updates{' '}
            {d.update_available.length > 0 && (
              <Badge tone="info">{d.update_available.length} available</Badge>
            )}
          </>
        }
        actions={
          <>
            <ActionButton
              class="btn-small"
              disabled={busy}
              title={busy ? 'An update job is already queued or running' : undefined}
              onClick={async () => {
                await post('/platform/updates/check');
                await q.reload();
              }}
              success="Update check queued."
            >
              Check for updates
            </ActionButton>
            <button
              type="button"
              class={`btn btn-small ${paused ? 'btn-danger' : 'btn-primary'}`}
              disabled={busy}
              onClick={() => setPending({ components: 'all', override: paused })}
            >
              {paused ? 'Update anyway…' : 'Update everything now'}
            </button>
          </>
        }
      >
        <ErrorBox error={q.error} />
        {paused && (
          <div class="alert alert-warning" role="status">
            <strong>The updater is paused.</strong> Automatic updates are stopped.
            {u.last_result ? ' Last result is shown below.' : ''} You can still run an update explicitly with
            “Update anyway”.
          </div>
        )}
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Component</th>
                <th scope="col">Current</th>
                <th scope="col">Available</th>
                <th scope="col">Health</th>
                <th scope="col">Last checked</th>
                <th scope="col">
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {d.components.map((c) => (
                <tr key={c.component} class={c.update_available ? 'row-highlight' : ''}>
                  <td>
                    <strong>{c.component}</strong>
                  </td>
                  <td>
                    <Version v={c.current_version} d={c.current_digest} />
                  </td>
                  <td>
                    {c.update_available ? (
                      <>
                        <Badge tone="info">update</Badge>
                        <Version v={c.available_version} d={c.available_digest} />
                      </>
                    ) : c.reported_at ? (
                      <span class="muted">up to date</span>
                    ) : (
                      <span class="muted">not reported</span>
                    )}
                  </td>
                  <td>
                    <StatusBadge status={c.health} />
                  </td>
                  <td>
                    <Time at={c.last_checked_at} />
                  </td>
                  <td class="cell-actions">
                    {c.update_available && (
                      <button
                        type="button"
                        class="btn btn-small"
                        disabled={busy}
                        onClick={() => setPending({ components: [c.component], override: paused })}
                      >
                        Update
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card
        title={
          <>
            Updater <Badge tone={stateTone}>{stateLabel}</Badge>
            {busy && <span class="spinner spinner-small" aria-hidden="true" />}
          </>
        }
      >
        <dl class="kv kv-compact">
          {d.active_job && (
            <>
              <dt>Job</dt>
              <dd>
                #{d.active_job.id} <StatusBadge status={d.active_job.status} /> {scopeOf(d.active_job)} ·
                requested by {d.active_job.requested_by.replace(/^console:/, '')}{' '}
                <Time at={d.active_job.created_at} />
              </dd>
            </>
          )}
          <dt>Current step</dt>
          <dd>{u.step ?? <span class="muted">—</span>}</dd>
          <dt>{u.busy ? 'Elapsed' : 'Last run took'}</dt>
          <dd>{elapsed !== null ? duration(elapsed) : '—'}</dd>
          <dt>Started</dt>
          <dd>
            <Time at={u.started_at} />
          </dd>
          {!u.busy && (
            <>
              <dt>Finished</dt>
              <dd>
                <Time at={u.finished_at} />
              </dd>
            </>
          )}
          <dt>Reported</dt>
          <dd>
            <Time at={u.reported_at} />
          </dd>
        </dl>
        {d.active_job && !u.busy && (
          <p class="muted small">The job is queued: the host updater picks it up within a minute.</p>
        )}
        <h3 class="h-small">Log</h3>
        {u.log_tail.length ? (
          <pre class="log log-short" tabIndex={0} aria-label="Updater log" aria-live="polite">
            {u.log_tail.map((l, i) => (
              <span key={i} class="log-line">
                {l}
                {'\n'}
              </span>
            ))}
          </pre>
        ) : (
          <Empty>No log output reported.</Empty>
        )}
        {lastDone && (
          <>
            <h3 class="h-small">
              Last update result (job #{lastDone.id},{' '}
              <Time at={lastDone.finished_at ?? lastDone.created_at} />)
            </h3>
            <ResultList results={lastDone.results} />
          </>
        )}
      </Card>

      <Card title="Update history">
        {d.history.length ? (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Requested</th>
                  <th scope="col">By</th>
                  <th scope="col">Scope</th>
                  <th scope="col">Status</th>
                  <th scope="col">Duration</th>
                  <th scope="col">Result</th>
                  <th scope="col">
                    <span class="sr-only">Details</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.history.map((j) => (
                  <tr key={j.id}>
                    <td>{j.id}</td>
                    <td>
                      <Time at={j.created_at} />
                    </td>
                    <td>{j.requested_by.replace(/^console:/, '')}</td>
                    <td>
                      {scopeOf(j)} {j.override_pause && <Badge tone="warn">pause overridden</Badge>}
                    </td>
                    <td>
                      <StatusBadge status={j.status} />
                    </td>
                    <td>{duration(j.duration_ms)}</td>
                    <td>
                      <ResultList results={j.results} />
                    </td>
                    <td>
                      <button type="button" class="btn btn-small" onClick={() => setDetails(j)}>
                        Details
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>No update has been requested yet. The host updater also runs on its own timer.</Empty>
        )}
      </Card>

      <Modal
        open={!!pending}
        title={paused ? 'Update anyway?' : 'Update the Docker stack?'}
        danger={paused}
        onClose={() => setPending(null)}
      >
        {pending && (
          <ConfirmUpdate
            pending={pending}
            paused={paused}
            overrideConfirm={d.override_confirm}
            onDone={(queued) => {
              setPending(null);
              if (queued) void q.reload();
            }}
          />
        )}
      </Modal>
      <Modal open={!!details} title={`Update job #${details?.id ?? ''}`} onClose={() => setDetails(null)}>
        {details && (
          <div class="stack">
            <h3 class="h-small">Payload</h3>
            <JsonView value={details.payload} />
            <h3 class="h-small">Result</h3>
            <JsonView value={details.result} />
          </div>
        )}
      </Modal>
    </div>
  );
}
