import { useMemo, useState } from 'preact/hooks';
import { errorMessage, get, post } from '../api';
import { Card, ErrorBox, Field, Link, PageHeader, navigate, toast, toastError, useData } from '../ui';

interface Repo {
  full_name: string;
  private: boolean;
  default_branch: string;
  updated_at: string | null;
  description: string | null;
}

const SLUG_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

export function slugify(name: string): string {
  let s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s && !/^[a-z]/.test(s)) s = `app-${s}`;
  return s.slice(0, 40).replace(/-+$/, '');
}

export interface AppForm {
  name: string;
  branch: string;
  root_dir: string;
  build_mode: 'auto' | 'dockerfile' | 'node';
  dockerfile_path: string;
  port: number;
  healthcheck_path: string;
  memory_mb: number;
  cpu_millis: number;
  auto_deploy: boolean;
  wants_database: boolean;
  wants_redis: boolean;
}

const num = (e: Event) => Number((e.target as HTMLInputElement).value);
const val = (e: Event) => (e.target as HTMLInputElement).value;
const chk = (e: Event) => (e.target as HTMLInputElement).checked;

/** Build / runtime / resources fields, shared by "new app" and the app settings tab. */
export function AppSettingsFields({ form, set }: { form: AppForm; set: (p: Partial<AppForm>) => void }) {
  return (
    <>
      <fieldset>
        <legend>Build</legend>
        <div class="form-grid">
          <Field label="Branch">
            <input value={form.branch} required maxLength={200} onInput={(e) => set({ branch: val(e) })} />
          </Field>
          <Field label="Root directory" hint="Relative to the repository root (monorepos).">
            <input
              value={form.root_dir}
              required
              maxLength={200}
              onInput={(e) => set({ root_dir: val(e) })}
            />
          </Field>
          <Field label="Build mode" hint="auto: Dockerfile if present, else a Node build.">
            <select
              value={form.build_mode}
              onChange={(e) => set({ build_mode: val(e) as AppForm['build_mode'] })}
            >
              <option value="auto">auto</option>
              <option value="dockerfile">dockerfile</option>
              <option value="node">node</option>
            </select>
          </Field>
          {form.build_mode !== 'node' && (
            <Field label="Dockerfile path">
              <input
                value={form.dockerfile_path}
                maxLength={200}
                onInput={(e) => set({ dockerfile_path: val(e) })}
              />
            </Field>
          )}
        </div>
      </fieldset>
      <fieldset>
        <legend>Runtime</legend>
        <div class="form-grid">
          <Field label="Port" hint="Port your app listens on inside the container.">
            <input
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onInput={(e) => set({ port: num(e) })}
            />
          </Field>
          <Field label="Health check path">
            <input
              value={form.healthcheck_path}
              maxLength={200}
              onInput={(e) => set({ healthcheck_path: val(e) })}
            />
          </Field>
          <Field label="Memory (MB)">
            <input
              type="number"
              min={64}
              max={16384}
              step={64}
              value={form.memory_mb}
              onInput={(e) => set({ memory_mb: num(e) })}
            />
          </Field>
          <Field label="CPU (millicores)" hint="1000 = one core.">
            <input
              type="number"
              min={50}
              max={16000}
              step={50}
              value={form.cpu_millis}
              onInput={(e) => set({ cpu_millis: num(e) })}
            />
          </Field>
        </div>
        <div class="checks">
          <label class="check">
            <input
              type="checkbox"
              checked={form.auto_deploy}
              onChange={(e) => set({ auto_deploy: chk(e) })}
            />
            Auto-deploy on push to the branch
          </label>
          <label class="check">
            <input
              type="checkbox"
              checked={form.wants_database}
              onChange={(e) => set({ wants_database: chk(e) })}
            />
            Needs a Postgres database (DATABASE_URL)
          </label>
          <label class="check">
            <input
              type="checkbox"
              checked={form.wants_redis}
              onChange={(e) => set({ wants_redis: chk(e) })}
            />
            Needs Redis (REDIS_URL)
          </label>
        </div>
      </fieldset>
    </>
  );
}

export function AppNewPage() {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [repo, setRepo] = useState('');
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<AppForm>({
    name: '',
    branch: 'main',
    root_dir: '.',
    build_mode: 'auto',
    dockerfile_path: 'Dockerfile',
    port: 3000,
    healthcheck_path: '/',
    memory_mb: 512,
    cpu_millis: 500,
    auto_deploy: true,
    wants_database: true,
    wants_redis: false,
  });
  const set = (p: Partial<AppForm>) => setForm({ ...form, ...p });
  const repos = useData(() => get<Repo[]>('/settings/github/repos'), []);
  const domains = useData(
    () =>
      get<{ default_domain: string; domains: { domain: string; managed: boolean }[] }>('/settings/domains'),
    [],
  );
  const [domain, setDomain] = useState<string | null>(null);
  const effectiveDomain = domain ?? domains.data?.default_domain ?? null;
  const effectiveSlug = slugTouched ? slug : slugify(name);
  const slugValid = SLUG_RE.test(effectiveSlug);
  const filtered = useMemo(
    () =>
      (repos.data ?? []).filter((r) => r.full_name.toLowerCase().includes(filter.toLowerCase())).slice(0, 50),
    [repos.data, filter],
  );

  const submit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await post('/apps', {
        ...form,
        name,
        slug: effectiveSlug,
        repo_full_name: repo,
        ...(effectiveDomain ? { domain: effectiveDomain } : {}),
      });
      toast(`App ${name} created; first deployment queued.`);
      navigate(`/apps/${effectiveSlug}`);
    } catch (err) {
      setError(errorMessage(err));
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="New app" subtitle="Deploy a Shopify app from a private GitHub repository." />
      <ErrorBox error={error} />
      <form onSubmit={submit} class="stack">
        <Card title="Repository">
          {repos.error ? (
            <div class="alert alert-warning">
              {repos.error} You can still type the repository name.{' '}
              <Link href="/settings">GitHub settings</Link>
            </div>
          ) : null}
          <div class="form-grid">
            <Field
              label="Repository"
              hint="owner/name. The deployer clones it with the read-only GitHub token."
            >
              <input
                value={repo}
                required
                placeholder="acme/my-shopify-app"
                onInput={(e) => setRepo(val(e))}
                autoComplete="off"
              />
            </Field>
            {repos.data && repos.data.length > 0 && (
              <Field label="Filter repositories">
                <input
                  type="search"
                  value={filter}
                  onInput={(e) => setFilter(val(e))}
                  placeholder="Search…"
                />
              </Field>
            )}
          </div>
          {repos.data && repos.data.length > 0 && (
            <ul class="repo-picker" role="listbox" aria-label="Repositories visible to the token">
              {filtered.map((r) => (
                <li key={r.full_name}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={repo === r.full_name}
                    class={`repo ${repo === r.full_name ? 'selected' : ''}`}
                    onClick={() => {
                      setRepo(r.full_name);
                      set({ branch: r.default_branch });
                      if (!name) setName(r.full_name.split('/')[1]!);
                    }}
                  >
                    <strong>{r.full_name}</strong>
                    {r.private && <span class="badge badge-muted">private</span>}
                    {r.description && <small class="muted">{r.description}</small>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Identity">
          <div class="form-grid">
            <Field label="Name">
              <input value={name} required maxLength={120} onInput={(e) => setName(val(e))} />
            </Field>
            <Field
              label="Slug"
              hint={
                slugValid ? (
                  <>
                    Hostname:{' '}
                    <code>
                      {effectiveSlug}.{effectiveDomain ?? '<PLATFORM_BASE_DOMAIN>'}
                    </code>
                  </>
                ) : (
                  '3–40 chars: a-z, 0-9, dashes; starts with a letter.'
                )
              }
            >
              <input
                value={effectiveSlug}
                required
                aria-invalid={!slugValid}
                maxLength={40}
                onInput={(e) => {
                  setSlugTouched(true);
                  setSlug(val(e));
                }}
              />
            </Field>
            {(domains.data?.domains.length ?? 0) > 1 && (
              <Field
                label="Domain"
                hint="Cloudflare-managed domains get their DNS record and tunnel route automatically."
              >
                <select
                  value={effectiveDomain ?? ''}
                  onChange={(e) => setDomain((e.target as HTMLSelectElement).value)}
                >
                  {domains.data!.domains.map((d) => (
                    <option key={d.domain} value={d.domain}>
                      {d.domain}
                      {d.managed ? ' (DNS automatic)' : ' (wildcard DNS)'}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </div>
        </Card>
        <Card title="Settings">
          <AppSettingsFields form={form} set={set} />
        </Card>
        <div class="form-actions">
          <Link href="/apps" class="btn">
            Cancel
          </Link>
          <button
            type="submit"
            class="btn btn-primary"
            disabled={busy || !slugValid || !repo || !name}
            aria-busy={busy}
          >
            Create and deploy
          </button>
        </div>
      </form>
    </>
  );
}
