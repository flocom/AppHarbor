import { startRegistration } from '@simplewebauthn/browser';
import { useState } from 'preact/hooks';
import { ApiError, del, errorMessage, get, patch, post, put } from '../api';
import {
  ActionButton,
  Badge,
  Card,
  CopyButton,
  Empty,
  ErrorBox,
  Field,
  Loading,
  Modal,
  PageHeader,
  Time,
  toast,
  toastError,
  useData,
} from '../ui';

type RegOptions = Parameters<typeof startRegistration>[0]['optionsJSON'];

interface GithubStatus {
  configured: boolean;
  valid: boolean | null;
  login: string | null;
  expiresAt: string | null;
  tokenType?: string | null;
  scopes?: string[] | null;
  repoCount?: number | null;
  checkedAt?: string | null;
  error?: string | null;
  updatedAt?: string;
  updatedBy?: string;
}
interface Admin {
  id: string;
  email: string;
  display_name: string;
  created_at: string;
  disabled_at: string | null;
  passkeys: number;
  last_seen_at: string | null;
  me: boolean;
}
interface Passkey {
  id: string;
  name: string;
  transports: string[] | null;
  created_at: string;
  last_used_at: string | null;
}
interface SessionRow {
  id: string;
  current: boolean;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  ip: string | null;
  user_agent: string | null;
}

function tokenError(reason: string | null | undefined) {
  return reason ? `Validation failed: ${reason}.` : 'The token could not be validated.';
}

function GithubCard() {
  const { data, error, reload } = useData(() => get<GithubStatus>('/settings/github'), []);
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setFormError(null);
    try {
      await put('/settings/github', { token: token.trim() });
      setToken('');
      setEditing(false);
      toast('GitHub token saved.');
      await reload();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'github_token_invalid')
        setFormError(tokenError(err.data.reason as string));
      else setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const expiring = data?.expiresAt ? new Date(data.expiresAt).getTime() - Date.now() < 7 * 86_400_000 : false;
  return (
    <Card title="GitHub access" class="span-3">
      <ErrorBox error={error} />
      {!data ? (
        <Loading />
      ) : (
        <>
          {data.configured ? (
            <dl class="kv kv-compact">
              <dt>Status</dt>
              <dd>
                {data.valid === true && <Badge tone="ok">valid</Badge>}
                {data.valid === false && <Badge tone="bad">invalid</Badge>}
                {data.valid === null && <Badge>not checked</Badge>}
                {data.valid === false && <span class="error-text"> {tokenError(data.error)}</span>}
              </dd>
              <dt>Owner</dt>
              <dd>{data.login ? <code>{data.login}</code> : '—'}</dd>
              <dt>Token type</dt>
              <dd>{data.tokenType ?? '—'}</dd>
              <dt>Expires</dt>
              <dd>
                {data.expiresAt ? (
                  <>
                    <Time at={data.expiresAt} /> {expiring && <Badge tone="warn">soon</Badge>}
                  </>
                ) : (
                  'no expiry reported'
                )}
              </dd>
              <dt>Scopes</dt>
              <dd>
                {data.scopes?.length
                  ? data.scopes.join(', ')
                  : 'fine-grained token (permissions set on GitHub)'}
              </dd>
              <dt>Last checked</dt>
              <dd>
                <Time at={data.checkedAt ?? null} />
              </dd>
              <dt>Updated</dt>
              <dd>
                <Time at={data.updatedAt ?? null} />{' '}
                {data.updatedBy && <>by {data.updatedBy.replace(/^console:/, '')}</>}
              </dd>
            </dl>
          ) : (
            <div class="alert alert-warning">
              No GitHub token is configured. The deployer cannot clone private repositories and the repository
              picker is empty until you add one.
            </div>
          )}
          <p class="muted small">
            Use a fine-grained personal access token limited to the repositories you deploy, with read-only{' '}
            <em>Contents</em> and <em>Metadata</em> permissions. The token is encrypted at rest and is never
            shown again.
          </p>
          {editing ? (
            <form class="stack" onSubmit={save}>
              <Field label="New token" hint="Starts with github_pat_ or ghp_. Saving asks for your passkey.">
                <input
                  type="password"
                  autoComplete="off"
                  spellcheck={false}
                  value={token}
                  required
                  onInput={(e) => setToken((e.target as HTMLInputElement).value)}
                />
              </Field>
              {formError && (
                <p class="error-text" role="alert">
                  {formError}
                </p>
              )}
              <div class="form-actions">
                <button
                  type="button"
                  class="btn"
                  onClick={() => {
                    setEditing(false);
                    setToken('');
                    setFormError(null);
                  }}
                >
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={busy || !token.trim()}>
                  {busy ? 'Validating…' : 'Validate and save'}
                </button>
              </div>
            </form>
          ) : (
            <div class="form-actions">
              <button type="button" class="btn btn-primary" onClick={() => setEditing(true)}>
                {data.configured ? 'Replace token' : 'Add token'}
              </button>
              {data.configured && (
                <>
                  <ActionButton
                    onClick={async () => {
                      await post('/settings/github/check');
                      await reload();
                    }}
                    success="Token checked."
                  >
                    Check now
                  </ActionButton>
                  <ActionButton
                    class="btn-danger"
                    onClick={async () => {
                      if (!confirm('Remove the GitHub token? Deployments of private repositories will fail.'))
                        return;
                      await del('/settings/github');
                      await reload();
                    }}
                    success="GitHub token removed."
                  >
                    Remove
                  </ActionButton>
                </>
              )}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

interface CloudflareStatusView {
  token:
    | { configured: false }
    | {
        configured: true;
        source: 'settings' | 'env';
        last4: string | null;
        valid?: boolean | null;
        checks?: {
          token_active: boolean;
          zone_read: boolean;
          dns_read: boolean;
          tunnel_read: boolean | null;
        } | null;
        warnings?: string[];
        zones_visible?: { name: string; dns_read: boolean }[];
        checked_at?: string | null;
        error?: string | null;
        updated_at?: string;
        updated_by?: string | null;
      };
  default_domain: string;
  domains: { domain: string; source: 'platform' | 'cloudflare'; managed: boolean; is_default: boolean }[];
  zones: { zone_id: string; zone_name: string; is_default: boolean }[];
  deployer: {
    configured: boolean;
    token_source: string | null;
    tunnel_id: string | null;
    last_reconcile_at: string | null;
    error: string | null;
  } | null;
}
interface CloudflareCheck {
  valid: boolean;
  last4: string;
  checks: { token_active: boolean; zone_read: boolean; dns_read: boolean; tunnel_read: boolean | null };
  zones: { id: string; name: string; dns_read: boolean }[];
  warnings: string[];
  error: string | null;
}

const yesNo = (v: boolean | null | undefined) =>
  v === true ? (
    <Badge tone="ok">yes</Badge>
  ) : v === false ? (
    <Badge tone="bad">no</Badge>
  ) : (
    <Badge>not checked</Badge>
  );

function CloudflareCard() {
  const { data, error, reload } = useData(() => get<CloudflareStatusView>('/settings/cloudflare'), []);
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [check, setCheck] = useState<CloudflareCheck | null>(null);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [def, setDef] = useState<string | null>(null);

  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setFormError(null);
    try {
      const r = await put<CloudflareCheck>('/settings/cloudflare', { token: token.trim() });
      setCheck(r);
      setToken('');
      setEditing(false);
      toast('Cloudflare token saved.');
      await reload();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'cloudflare_token_invalid')
        setFormError(tokenError(err.data.reason as string));
      else setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!data)
    return (
      <Card title="Cloudflare DNS" class="span-3">
        <ErrorBox error={error} />
        <Loading />
      </Card>
    );
  const t = data.token;
  const zonesVisible =
    check?.zones.map((z) => z.name) ??
    (t.configured && t.zones_visible ? t.zones_visible.map((z) => z.name) : []);
  const enabled = picked ?? data.zones.map((z) => z.zone_name);
  const choices = [...new Set([...zonesVisible, ...data.zones.map((z) => z.zone_name)])].sort();
  const base = data.domains.find((d) => d.source === 'platform')?.domain ?? '';
  const currentDef = def ?? data.default_domain;
  const checks = check?.checks ?? (t.configured ? t.checks : null);

  return (
    <Card title="Cloudflare DNS" class="span-3">
      <ErrorBox error={error} />
      <p class="muted small">
        With a Cloudflare API token, the deployer creates (and deletes) the DNS record and the tunnel route of
        each app under the domains you enable below. Without it, apps use the wildcard record of{' '}
        <code>{base}</code> as before.
      </p>
      {t.configured ? (
        <dl class="kv kv-compact">
          <dt>Token</dt>
          <dd>
            <code>…{t.last4 ?? '????'}</code>{' '}
            {t.source === 'env' ? (
              <Badge>from CLOUDFLARE_API_TOKEN</Badge>
            ) : t.valid === true ? (
              <Badge tone="ok">verified</Badge>
            ) : t.valid === false ? (
              <Badge tone="bad">invalid</Badge>
            ) : (
              <Badge>not checked</Badge>
            )}
            {t.error && <span class="error-text"> {t.error}</span>}
          </dd>
          {checks && (
            <>
              <dt>Zone read</dt>
              <dd>{yesNo(checks.zone_read)}</dd>
              <dt>DNS edit</dt>
              <dd>{yesNo(checks.dns_read)}</dd>
              <dt>Tunnel edit</dt>
              <dd>{yesNo(checks.tunnel_read)}</dd>
            </>
          )}
          {t.checked_at && (
            <>
              <dt>Last checked</dt>
              <dd>
                <Time at={t.checked_at} />
              </dd>
            </>
          )}
          <dt>Deployer</dt>
          <dd>
            {data.deployer ? (
              <>
                {data.deployer.configured ? (
                  <Badge tone="ok">active</Badge>
                ) : (
                  <Badge tone="warn">not active</Badge>
                )}{' '}
                {data.deployer.error && <span class="error-text">{data.deployer.error}</span>}
                {data.deployer.last_reconcile_at && (
                  <span class="muted small">
                    {' '}
                    last full check <Time at={data.deployer.last_reconcile_at} />
                  </span>
                )}
              </>
            ) : (
              'not reported yet'
            )}
          </dd>
        </dl>
      ) : (
        <div class="alert alert-warning">
          No Cloudflare API token: app DNS records are managed by hand (wildcard).
        </div>
      )}
      {(check?.warnings ?? (t.configured ? (t.warnings ?? []) : [])).map((w) => (
        <p class="muted small" key={w}>
          ⚠ {w}
        </p>
      ))}
      <p class="muted small">
        Create an API token (My Profile → API Tokens → Custom token) with exactly: <em>Zone → DNS → Edit</em>{' '}
        and <em>Zone → Zone → Read</em> on the zones you use, and <em>Account → Cloudflare Tunnel → Edit</em>.
        It is encrypted at rest and never shown again (only its last 4 characters).
      </p>
      {editing ? (
        <form class="stack" onSubmit={save}>
          <Field label="API token" hint="Saving verifies the token and asks for your passkey.">
            <input
              type="password"
              autoComplete="off"
              spellcheck={false}
              value={token}
              required
              onInput={(e) => setToken((e.target as HTMLInputElement).value)}
            />
          </Field>
          {formError && (
            <p class="error-text" role="alert">
              {formError}
            </p>
          )}
          <div class="form-actions">
            <button
              type="button"
              class="btn"
              onClick={() => {
                setEditing(false);
                setToken('');
                setFormError(null);
              }}
            >
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={busy || !token.trim()}>
              {busy ? 'Verifying…' : 'Verify and save'}
            </button>
          </div>
        </form>
      ) : (
        <div class="form-actions">
          <button type="button" class="btn btn-primary" onClick={() => setEditing(true)}>
            {t.configured && t.source === 'settings' ? 'Replace token' : 'Add token'}
          </button>
          {t.configured && (
            <ActionButton
              onClick={async () => {
                setCheck(await post<CloudflareCheck>('/settings/cloudflare/check'));
                await reload();
              }}
              success="Token verified."
            >
              Verify
            </ActionButton>
          )}
          {t.configured && t.source === 'settings' && (
            <ActionButton
              class="btn-danger"
              onClick={async () => {
                if (!confirm('Remove the Cloudflare token? New app DNS records will no longer be created.'))
                  return;
                await del('/settings/cloudflare');
                await reload();
              }}
              success="Cloudflare token removed."
            >
              Remove
            </ActionButton>
          )}
        </div>
      )}
      {t.configured && (
        <div class="stack">
          <h3>Domains for apps</h3>
          <p class="muted small">
            Apps get <code>&lt;slug&gt;.&lt;domain&gt;</code>. Only zone apexes are offered: deeper names are
            not covered by Cloudflare's Universal SSL. Use <em>Verify</em> to refresh the list of zones.
          </p>
          {choices.length === 0 ? (
            <Empty>No zone visible to the token yet.</Empty>
          ) : (
            choices.map((z) => (
              <label key={z} class="check">
                <input
                  type="checkbox"
                  checked={enabled.includes(z)}
                  onChange={(e) => {
                    const on = (e.target as HTMLInputElement).checked;
                    setPicked(on ? [...enabled, z] : enabled.filter((x) => x !== z));
                    if (!on && currentDef === z) setDef(base);
                  }}
                />{' '}
                {z}
              </label>
            ))
          )}
          <Field label="Default domain of new apps">
            <select value={currentDef} onChange={(e) => setDef((e.target as HTMLSelectElement).value)}>
              {[...new Set([base, ...enabled])].map((d) => (
                <option key={d} value={d}>
                  {d}
                  {d === base ? ' (PLATFORM_BASE_DOMAIN)' : ''}
                </option>
              ))}
            </select>
          </Field>
          <div class="form-actions">
            <ActionButton
              class="btn-primary"
              onClick={async () => {
                await put('/settings/cloudflare/domains', { zones: enabled, default_domain: currentDef });
                setPicked(null);
                setDef(null);
                await reload();
              }}
              success="Domains saved."
            >
              Save domains
            </ActionButton>
          </div>
        </div>
      )}
    </Card>
  );
}

function InviteForm({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (link)
    return (
      <div class="stack">
        <div class="alert alert-info">
          Send this one-time link to <strong>{email}</strong> through a trusted channel. It expires in 15
          minutes and is shown only once. They must also be allowed by the Cloudflare Access policy.
        </div>
        <code class="secret-box">{link}</code>
        <div class="form-actions">
          <CopyButton text={link} label="Copy link" />
          <button type="button" class="btn btn-primary" onClick={onDone}>
            Done
          </button>
        </div>
      </div>
    );
  return (
    <form
      class="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          const r = await post<{ link: string }>('/admins/invite', {
            email: email.trim(),
            display_name: name.trim(),
          });
          setLink(r.link);
        } catch (err) {
          toastError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="Email" hint="Must match the email Cloudflare Access reports for them.">
        <input
          type="email"
          required
          value={email}
          autoComplete="off"
          onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
        />
      </Field>
      <Field label="Display name">
        <input
          required
          maxLength={80}
          value={name}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
      </Field>
      <div class="form-actions">
        <button type="button" class="btn" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" class="btn btn-primary" disabled={busy}>
          Create invitation
        </button>
      </div>
    </form>
  );
}

function AdminsCard() {
  const { data, error, reload } = useData(() => get<Admin[]>('/admins'), []);
  const [inviting, setInviting] = useState(false);
  return (
    <Card
      title="Administrators"
      class="span-3"
      actions={
        <button type="button" class="btn btn-primary btn-small" onClick={() => setInviting(true)}>
          Invite admin
        </button>
      }
    >
      <ErrorBox error={error} />
      {!data ? (
        <Loading />
      ) : (
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Passkeys</th>
                <th scope="col">Last seen</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span class="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.display_name} {a.me && <Badge tone="info">you</Badge>}
                  </td>
                  <td>{a.email}</td>
                  <td>{a.passkeys > 0 ? a.passkeys : <Badge tone="warn">pending enrollment</Badge>}</td>
                  <td>
                    <Time at={a.last_seen_at} />
                  </td>
                  <td>
                    {a.disabled_at ? <Badge tone="bad">disabled</Badge> : <Badge tone="ok">active</Badge>}
                  </td>
                  <td class="cell-actions">
                    {!a.me &&
                      (a.disabled_at ? (
                        <ActionButton
                          class="btn-small"
                          onClick={async () => {
                            await post(`/admins/${a.id}/enable`);
                            await reload();
                          }}
                          success="Admin enabled."
                        >
                          Enable
                        </ActionButton>
                      ) : (
                        <ActionButton
                          class="btn-small btn-danger"
                          onClick={async () => {
                            if (!confirm(`Disable ${a.email}? Their sessions are revoked immediately.`))
                              return;
                            await post(`/admins/${a.id}/disable`);
                            await reload();
                          }}
                          success="Admin disabled."
                        >
                          Disable
                        </ActionButton>
                      ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Modal open={inviting} title="Invite an administrator" onClose={() => setInviting(false)}>
        <InviteForm
          onDone={() => {
            setInviting(false);
            void reload();
          }}
        />
      </Modal>
    </Card>
  );
}

function PasskeysCard() {
  const { data, error, reload } = useData(() => get<Passkey[]>('/me/passkeys'), []);
  const [renaming, setRenaming] = useState<Passkey | null>(null);
  const [newName, setNewName] = useState('');
  return (
    <Card
      title="My passkeys"
      class="span-2"
      actions={
        <ActionButton
          class="btn-small btn-primary"
          onClick={async () => {
            const optionsJSON = await post<RegOptions>('/me/passkeys/options');
            const response = await startRegistration({ optionsJSON });
            const name =
              prompt('Name this passkey (for example "MacBook Touch ID")', 'New passkey') ?? 'New passkey';
            await post('/me/passkeys', { response, name: name.trim().slice(0, 64) || 'New passkey' });
            await reload();
          }}
          success="Passkey added."
        >
          Add passkey
        </ActionButton>
      }
    >
      <ErrorBox error={error} />
      {!data ? (
        <Loading />
      ) : data.length ? (
        <ul class="list">
          {data.map((k) => (
            <li key={k.id} class="list-row">
              <div>
                <strong>{k.name}</strong>
                <div class="muted small">
                  Added <Time at={k.created_at} /> · last used <Time at={k.last_used_at} />
                  {k.transports?.length ? ` · ${k.transports.join(', ')}` : ''}
                </div>
              </div>
              <div class="cell-actions">
                <button
                  type="button"
                  class="btn btn-small"
                  onClick={() => {
                    setRenaming(k);
                    setNewName(k.name);
                  }}
                >
                  Rename
                </button>
                <ActionButton
                  class="btn-small btn-danger"
                  disabled={data.length <= 1}
                  title={data.length <= 1 ? 'You cannot remove your last passkey' : undefined}
                  onClick={async () => {
                    if (!confirm(`Remove the passkey "${k.name}"?`)) return;
                    await del(`/me/passkeys/${encodeURIComponent(k.id)}`);
                    await reload();
                  }}
                  success="Passkey removed."
                >
                  Remove
                </ActionButton>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>No passkey.</Empty>
      )}
      <Modal open={!!renaming} title="Rename passkey" onClose={() => setRenaming(null)}>
        <form
          class="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!renaming) return;
            try {
              await patch(`/me/passkeys/${encodeURIComponent(renaming.id)}`, { name: newName.trim() });
              setRenaming(null);
              toast('Passkey renamed.');
              await reload();
            } catch (err) {
              toastError(err);
            }
          }}
        >
          <Field label="Name">
            <input
              required
              maxLength={64}
              value={newName}
              onInput={(e) => setNewName((e.target as HTMLInputElement).value)}
            />
          </Field>
          <div class="form-actions">
            <button type="button" class="btn" onClick={() => setRenaming(null)}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary">
              Save
            </button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}

function SessionsCard() {
  const { data, error, reload } = useData(() => get<SessionRow[]>('/me/sessions'), []);
  return (
    <Card
      title="My sessions"
      actions={
        <ActionButton
          class="btn-small"
          onClick={async () => {
            await post('/me/sessions/revoke-others');
            await reload();
          }}
          success="Other sessions signed out."
        >
          Sign out others
        </ActionButton>
      }
    >
      <ErrorBox error={error} />
      {!data ? (
        <Loading />
      ) : (
        <ul class="list">
          {data.map((s) => (
            <li key={s.id} class="list-row">
              <div>
                <strong>{s.ip ?? 'unknown IP'}</strong> {s.current && <Badge tone="info">this session</Badge>}
                <div class="muted small truncate" title={s.user_agent ?? ''}>
                  {s.user_agent ?? 'unknown browser'}
                </div>
                <div class="muted small">
                  Active <Time at={s.last_seen_at} /> · expires <Time at={s.expires_at} />
                </div>
              </div>
              {!s.current && (
                <ActionButton
                  class="btn-small"
                  onClick={async () => {
                    await del(`/me/sessions/${s.id}`);
                    await reload();
                  }}
                  success="Session revoked."
                >
                  Revoke
                </ActionButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function SettingsPage({ me }: { me: { email: string; display_name: string } }) {
  return (
    <>
      <PageHeader title="Settings" subtitle={`Signed in as ${me.display_name} (${me.email}).`} />
      <div class="grid">
        <GithubCard />
        <CloudflareCard />
        <PasskeysCard />
        <SessionsCard />
        <AdminsCard />
      </div>
    </>
  );
}
