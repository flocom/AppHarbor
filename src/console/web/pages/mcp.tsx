import { useState } from 'preact/hooks';
import { confirmWithPasskey, errorMessage, get, post } from '../api';
import {
  ActionButton,
  Badge,
  Card,
  CopyButton,
  Empty,
  ErrorBox,
  JsonView,
  Link,
  Loading,
  Modal,
  PageHeader,
  StatusBadge,
  Time,
  toast,
  useData,
} from '../ui';

// ------------------------------------------------------------------ OAuth consent

interface AuthRequestView {
  client_name: string;
  client_id: string;
  redirect_uri: string;
  redirect_host: string;
  known_client: boolean;
  loopback_only: boolean;
  scope: string;
  resource: string;
  created_at: string;
  grant_days: number;
}

/** Consent page of an AI connector (claude.ai): /oauth/authorize?request=<id>. */
export function ConsentPage() {
  const rid = new URLSearchParams(location.search).get('request') ?? '';
  const valid = /^[A-Za-z0-9_-]{43}$/.test(rid);
  const { data, error, loading } = useData(
    () =>
      valid ? get<AuthRequestView>(`/oauth/requests/${rid}`) : Promise.reject(new Error('Invalid link.')),
    [rid],
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const finish = (to: string, message: string) => {
    setDone(message);
    // Hand the authorization code (or the refusal) back to the client.
    location.assign(to);
  };
  const approve = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const r = await confirmWithPasskey<{ redirect_to: string }>(
        `/oauth/requests/${rid}/options`,
        `/oauth/requests/${rid}/approve`,
      );
      finish(r.redirect_to, 'Connector authorized. Returning to the application…');
    } catch (e) {
      setFailure(errorMessage(e));
      setBusy(false);
    }
  };
  const deny = async () => {
    setBusy(true);
    try {
      const r = await post<{ redirect_to: string }>(`/oauth/requests/${rid}/deny`);
      finish(r.redirect_to, 'Connection refused. Returning to the application…');
    } catch (e) {
      setFailure(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <div class="center-page">
      <div class="card auth-card">
        <div class="brand brand-lg">
          <span class="brand-mark" aria-hidden="true" />
          AppHarbor
        </div>
        <h1>Connect an AI assistant</h1>
        {loading && <Loading />}
        {error && (
          <div class="alert alert-critical" role="alert">
            This authorization request is invalid or has expired (10 minutes). Start the connection again from
            the application.
          </div>
        )}
        {done && (
          <div class="alert alert-ok" role="status">
            {done}
          </div>
        )}
        {data && !done && (
          <>
            <p>
              <strong>{data.client_name}</strong> asks for access to this AppHarbor platform.
            </p>
            <dl class="kv kv-compact">
              <dt>Returns to</dt>
              <dd class="mono">{data.redirect_host}</dd>
              <dt>Server</dt>
              <dd class="mono">{data.resource}</dd>
              <dt>Access</dt>
              <dd>Read everything; act on apps and the platform</dd>
              <dt>Valid for</dt>
              <dd>{data.grant_days} days at most, revocable anytime in AI connectors</dd>
            </dl>
            {!data.known_client && (
              <div class="alert alert-warning" role="alert">
                The address it returns to ({data.redirect_host}) is not claude.ai. Approve only if you started
                this connection yourself.
              </div>
            )}
            <div class="alert alert-warning" role="alert">
              Approve only if you clicked Connect in your own assistant a moment ago. If someone sent you this
              link, Deny: anyone can create one, and approving would give their account access to this
              platform.
            </div>
            {data.loopback_only && (
              <div class="alert alert-warning" role="alert">
                This client runs on a computer (localhost). Any program on that computer could receive the
                access. Approve only if you just started it there.
              </div>
            )}
            <div class="alert alert-info">
              The assistant will be able to read apps, logs, jobs and the audit log, and to deploy, restart,
              roll back and change settings. Sensitive actions (secrets, deletions, admins, GitHub token,
              updates) still need your passkey in this console, every time.
            </div>
            <ErrorBox error={failure} />
            <div class="button-row">
              <button type="button" class="btn btn-primary" disabled={busy} onClick={approve}>
                {busy && <span class="spinner spinner-small" aria-hidden="true" />}
                Approve with passkey
              </button>
              <button type="button" class="btn" disabled={busy} onClick={deny}>
                Deny
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ approvals

export interface ApprovalRow {
  id: string;
  grant_id: string | null;
  user_id: string;
  client_name: string;
  action: string;
  app_slug: string | null;
  params: unknown;
  summary: string;
  status: string;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  result: unknown;
  requested_for: string;
}

interface ApproveResult {
  status: 'executed' | 'failed';
  result: Record<string, unknown>;
  consoleOnly?: Record<string, unknown>;
}

function ApprovalDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { data, error, loading, reload } = useData(
    () => get<{ approval: ApprovalRow; can_approve: boolean }>(`/approvals/${id}`),
    [id],
  );
  const [outcome, setOutcome] = useState<ApproveResult | null>(null);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return null;
  const a = data.approval;
  return (
    <div class="stack">
      <p>
        <strong>{a.summary}</strong>
      </p>
      <dl class="kv kv-compact">
        <dt>Requested by</dt>
        <dd>
          {a.client_name} <span class="muted">(connector of {a.requested_for})</span>
        </dd>
        <dt>Action</dt>
        <dd>
          <code>{a.action}</code>
        </dd>
        <dt>Status</dt>
        <dd>
          <StatusBadge status={a.status} />
        </dd>
        <dt>Requested</dt>
        <dd>
          <Time at={a.created_at} />
        </dd>
        <dt>Expires</dt>
        <dd>
          <Time at={a.expires_at} />
        </dd>
      </dl>
      <p class="field-label">Exact parameters (cannot be changed; secret values are masked)</p>
      <JsonView value={a.params} />
      {a.status !== 'pending' && a.result != null && (
        <>
          <p class="field-label">Result</p>
          <JsonView value={a.result} />
        </>
      )}
      {outcome?.consoleOnly && (
        <div class="alert alert-warning" role="alert">
          <p>Shown once, only to you. It was not sent to the AI assistant.</p>
          {Object.entries(outcome.consoleOnly).map(([k, v]) => (
            <p key={k}>
              <span class="field-label">{k}</span> <span class="mono">{String(v)}</span>{' '}
              <CopyButton text={String(v)} />
            </p>
          ))}
        </div>
      )}
      {data.can_approve ? (
        <div class="button-row">
          <ActionButton
            class="btn-primary"
            onClick={async () => {
              const r = await confirmWithPasskey<ApproveResult>(
                `/approvals/${id}/options`,
                `/approvals/${id}/approve`,
              );
              setOutcome(r);
              toast(
                r.status === 'executed' ? 'Approved and executed.' : 'Approved, but the action failed.',
                r.status === 'executed' ? 'ok' : 'error',
              );
              await reload();
              onChanged();
            }}
          >
            Approve with passkey
          </ActionButton>
          <ActionButton
            class="btn-danger-ghost"
            onClick={async () => {
              await post(`/approvals/${id}/reject`);
              toast('Rejected.');
              await reload();
              onChanged();
            }}
          >
            Reject
          </ActionButton>
        </div>
      ) : (
        a.status === 'pending' && (
          <div class="button-row">
            <p class="muted">Only {a.requested_for} can approve this request.</p>
            <ActionButton
              class="btn-danger-ghost"
              onClick={async () => {
                await post(`/approvals/${id}/reject`);
                toast('Rejected.');
                await reload();
                onChanged();
              }}
            >
              Reject
            </ActionButton>
          </div>
        )
      )}
    </div>
  );
}

export function ApprovalsPage({ id }: { id?: string }) {
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');
  const { data, error, loading, reload } = useData(
    () =>
      get<{ approvals: ApprovalRow[] }>(filter === 'pending' ? '/approvals?status=pending' : '/approvals'),
    [filter],
    10_000,
  );
  return (
    <>
      <PageHeader
        title="Approvals"
        subtitle="Sensitive actions requested by AI connectors. Nothing runs until you approve it with your passkey."
        actions={
          <div class="tabs tabs-inline" role="tablist">
            {(['pending', 'all'] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={filter === f}
                class={`tab ${filter === f ? 'active' : ''}`}
                onClick={() => setFilter(f)}
              >
                {f === 'pending' ? 'Pending' : 'All'}
              </button>
            ))}
          </div>
        }
      />
      {id && (
        <Card title="Request">
          <ApprovalDetail id={id} onChanged={() => void reload()} />
        </Card>
      )}
      <Card title={filter === 'pending' ? 'Pending requests' : 'Recent requests'}>
        {loading && !data && <Loading />}
        <ErrorBox error={error} />
        {data && !data.approvals.length && (
          <Empty>{filter === 'pending' ? 'Nothing waiting for approval.' : 'No request yet.'}</Empty>
        )}
        {data && data.approvals.length > 0 && (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Requested</th>
                  <th scope="col">Action</th>
                  <th scope="col">Connector</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span class="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.approvals.map((a) => (
                  <tr key={a.id} class={a.id === id ? 'row-highlight' : ''}>
                    <td class="nowrap">
                      <Time at={a.created_at} />
                    </td>
                    <td>{a.summary}</td>
                    <td>{a.client_name}</td>
                    <td>
                      <StatusBadge status={a.status} />
                    </td>
                    <td>
                      <Link class="btn btn-small" href={`/approvals/${a.id}`}>
                        Open
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

// ------------------------------------------------------------------ AI connectors

interface GrantRow {
  id: string;
  client_name: string;
  redirect_host: string;
  email: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
  active: boolean;
}

export function ConnectorsPage() {
  const { data, error, loading, reload } = useData(
    () => get<{ grants: GrantRow[]; connector_url: string }>('/mcp/grants'),
    [],
  );
  const [confirm, setConfirm] = useState<GrantRow | null>(null);
  return (
    <>
      <PageHeader
        title="AI connectors"
        subtitle="AI assistants (claude.ai) you authorized to control this platform through the MCP server."
      />
      {data && (
        <Card title="Connector URL">
          <p>
            In claude.ai: Settings, Connectors, Add custom connector, with the URL{' '}
            <code>{data.connector_url}</code> (leave the OAuth client ID and secret empty).
          </p>
        </Card>
      )}
      <Card title="Authorizations">
        {loading && !data && <Loading />}
        <ErrorBox error={error} />
        {data && !data.grants.length && (
          <Empty>No connector yet. In claude.ai, add a custom connector with the URL above.</Empty>
        )}
        {data && data.grants.length > 0 && (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Connector</th>
                  <th scope="col">Admin</th>
                  <th scope="col">Authorized</th>
                  <th scope="col">Last used</th>
                  <th scope="col">Expires</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span class="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.grants.map((g) => (
                  <tr key={g.id}>
                    <td>
                      {g.client_name} <span class="muted small">{g.redirect_host}</span>
                    </td>
                    <td class="truncate">{g.email}</td>
                    <td>
                      <Time at={g.created_at} />
                    </td>
                    <td>{g.last_used_at ? <Time at={g.last_used_at} /> : '—'}</td>
                    <td>
                      <Time at={g.expires_at} />
                    </td>
                    <td>
                      {g.active ? (
                        <StatusBadge status="active" />
                      ) : (
                        <Badge tone="muted">
                          {g.revoked_at ? `revoked (${g.revoked_reason ?? ''})` : 'expired'}
                        </Badge>
                      )}
                    </td>
                    <td>
                      {g.active && (
                        <button
                          type="button"
                          class="btn btn-small btn-danger-ghost"
                          onClick={() => setConfirm(g)}
                        >
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Modal open={!!confirm} title="Revoke connector" danger onClose={() => setConfirm(null)}>
        {confirm && (
          <div class="stack">
            <p>
              <strong>{confirm.client_name}</strong> loses access immediately; its pending approvals are
              rejected. It can connect again only with a new passkey approval.
            </p>
            <div class="button-row">
              <ActionButton
                class="btn-danger"
                success="Connector revoked."
                onClick={async () => {
                  await post(`/mcp/grants/${confirm.id}/revoke`);
                  setConfirm(null);
                  await reload();
                }}
              >
                Revoke
              </ActionButton>
              <button type="button" class="btn" onClick={() => setConfirm(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
