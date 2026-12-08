import { get } from '../api';
import { Badge, Card, Empty, ErrorBox, Link, Loading, PageHeader, Time, useData } from '../ui';

interface Plan {
  key: string;
  label: string;
  limits: Record<string, number | null>;
}
interface Metric {
  key: string;
  label: string;
  reset: string;
}
interface BuiltinApp {
  slug: string;
  name: string;
  api_version: string;
  active: boolean;
  updated_at: string;
  installed_shops: number;
  blocked_shops: number;
  default_plan: string | null;
  plans: Plan[];
  metrics: Metric[];
}
interface ShopRow {
  shop_domain: string;
  plan: string | null;
  installed: boolean;
  installed_at: string | null;
  uninstalled_at: string | null;
  blocked: boolean;
  blocked_reason: string | null;
  usage: { metric: string; value: number; limit: number | null; percent: number | null }[];
}

function limitText(v: number | null) {
  return v === null ? 'unlimited' : v.toLocaleString();
}

export function BuiltinPage() {
  const { data, error, loading } = useData(() => get<BuiltinApp[]>('/builtin'), []);
  return (
    <>
      <PageHeader
        title="Built-in apps"
        subtitle="Config-file apps (apps/*.json) served by the multi-tenant app host. Read only: edit the files and let the host reload them."
      />
      <ErrorBox error={error} />
      {loading && !data ? (
        <Loading />
      ) : data?.length ? (
        <div class="grid">
          {data.map((a) => (
            <Card
              key={a.slug}
              title={
                <>
                  <Link href={`/builtin/${a.slug}`}>{a.name}</Link>{' '}
                  {!a.active && <Badge tone="warn">inactive</Badge>}
                </>
              }
            >
              <dl class="kv kv-compact">
                <dt>Slug</dt>
                <dd>
                  <code>{a.slug}</code>
                </dd>
                <dt>API version</dt>
                <dd>{a.api_version}</dd>
                <dt>Installed shops</dt>
                <dd>
                  <strong>{a.installed_shops}</strong>
                  {a.blocked_shops > 0 && <Badge tone="bad">{a.blocked_shops} over quota</Badge>}
                </dd>
                <dt>Config loaded</dt>
                <dd>
                  <Time at={a.updated_at} />
                </dd>
              </dl>
              <h3 class="h-small">Plans</h3>
              <div class="table-wrap">
                <table class="table-compact">
                  <thead>
                    <tr>
                      <th scope="col">Plan</th>
                      {a.metrics.map((m) => (
                        <th scope="col" key={m.key}>
                          {m.label}{' '}
                          <small class="muted">
                            /{m.reset === 'monthly' ? 'month' : m.reset === 'daily' ? 'day' : 'total'}
                          </small>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {a.plans.map((p) => (
                      <tr key={p.key}>
                        <td>
                          {p.label} {p.key === a.default_plan && <Badge>default</Badge>}
                        </td>
                        {a.metrics.map((m) => (
                          <td key={m.key}>{m.key in p.limits ? limitText(p.limits[m.key] ?? null) : '—'}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <Card>
          <Empty>No built-in app is loaded by the app host.</Empty>
        </Card>
      )}
    </>
  );
}

export function BuiltinDetailPage({ slug }: { slug: string }) {
  const { data, error, loading } = useData(
    () =>
      get<{ app: { name: string; slug: string }; period: string; shops: ShopRow[] }>(
        `/builtin/${slug}/shops`,
      ),
    [slug],
  );
  return (
    <>
      <PageHeader
        title={data?.app.name ?? slug}
        subtitle={
          data ? `Quota usage per shop for ${data.period} (consolidated every 15 minutes).` : undefined
        }
        actions={
          <Link href="/builtin" class="btn">
            All built-in apps
          </Link>
        }
      />
      <ErrorBox error={error} />
      {loading && !data ? (
        <Loading />
      ) : (
        <Card>
          {data?.shops.length ? (
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Shop</th>
                    <th scope="col">Plan</th>
                    <th scope="col">Status</th>
                    <th scope="col">Usage</th>
                  </tr>
                </thead>
                <tbody>
                  {data.shops.map((s) => (
                    <tr key={s.shop_domain}>
                      <td>
                        <code>{s.shop_domain}</code>
                      </td>
                      <td>{s.plan ?? '—'}</td>
                      <td>
                        {s.installed ? <Badge tone="ok">installed</Badge> : <Badge>uninstalled</Badge>}
                        {s.blocked && (
                          <Badge tone="bad">blocked{s.blocked_reason ? `: ${s.blocked_reason}` : ''}</Badge>
                        )}
                      </td>
                      <td>
                        {s.usage.length ? (
                          <ul class="usage">
                            {s.usage.map((u) => (
                              <li key={u.metric}>
                                <span class="usage-label">{u.metric}</span>
                                <meter
                                  min={0}
                                  max={100}
                                  low={70}
                                  high={90}
                                  optimum={0}
                                  value={Math.min(100, u.percent ?? 0)}
                                  aria-label={`${u.metric} usage`}
                                />
                                <span class="usage-value">
                                  {u.value.toLocaleString()} / {limitText(u.limit)}
                                  {u.percent !== null && <small class="muted"> ({u.percent}%)</small>}
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span class="muted">no metric</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>No shop has installed this app.</Empty>
          )}
        </Card>
      )}
    </>
  );
}
