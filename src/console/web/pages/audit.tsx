import { useState } from 'preact/hooks';
import { get } from '../api';
import type { AuditRow } from '../types';
import { Card, Empty, ErrorBox, Field, JsonView, Loading, Modal, PageHeader, Time, useData } from '../ui';

const PAGE = 50;

interface Filters {
  actor: string;
  action: string;
  app: string;
  q: string;
}

function query(f: Filters, before?: string) {
  const p = new URLSearchParams({ limit: String(PAGE) });
  for (const [k, v] of Object.entries(f)) if (v.trim()) p.set(k, v.trim());
  if (before) p.set('before', before);
  return `/audit?${p.toString()}`;
}

export function AuditTable({ rows }: { rows: AuditRow[] }) {
  const [open, setOpen] = useState<AuditRow | null>(null);
  if (!rows.length) return <Empty>No audit entry.</Empty>;
  return (
    <>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Actor</th>
              <th scope="col">Action</th>
              <th scope="col">Target</th>
              <th scope="col">IP</th>
              <th scope="col">
                <span class="sr-only">Details</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  <Time at={r.at} />
                </td>
                <td class="truncate">{r.actor}</td>
                <td>
                  <code>{r.action}</code>
                </td>
                <td>{r.app_slug ?? r.shop_domain ?? '—'}</td>
                <td>{r.ip ?? '—'}</td>
                <td>
                  <button type="button" class="btn btn-small" onClick={() => setOpen(r)}>
                    Details
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal
        open={!!open}
        title={`Audit #${open?.id ?? ''}: ${open?.action ?? ''}`}
        onClose={() => setOpen(null)}
      >
        {open && <JsonView value={open} />}
      </Modal>
    </>
  );
}

export function AuditPage() {
  const empty: Filters = { actor: '', action: '', app: '', q: '' };
  const [draft, setDraft] = useState<Filters>(empty);
  const [filters, setFilters] = useState<Filters>(empty);
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors[cursors.length - 1];
  const { data, error, loading } = useData(() => get<AuditRow[]>(query(filters, before)), [filters, before]);
  const set = (k: keyof Filters) => (e: Event) =>
    setDraft({ ...draft, [k]: (e.target as HTMLInputElement).value });

  return (
    <>
      <PageHeader
        title="Audit log"
        subtitle="Every state change made from the console, the CLI and the platform services."
      />
      <Card>
        <form
          class="filters"
          onSubmit={(e) => {
            e.preventDefault();
            setCursors([]);
            setFilters({ ...draft });
          }}
        >
          <Field label="Actor">
            <input value={draft.actor} placeholder="console:alice@" onInput={set('actor')} />
          </Field>
          <Field label="Action">
            <input value={draft.action} placeholder="env." onInput={set('action')} />
          </Field>
          <Field label="App slug">
            <input value={draft.app} onInput={set('app')} />
          </Field>
          <Field label="Details contain">
            <input value={draft.q} onInput={set('q')} />
          </Field>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">
              Filter
            </button>
            <button
              type="button"
              class="btn"
              onClick={() => {
                setDraft(empty);
                setFilters(empty);
                setCursors([]);
              }}
            >
              Reset
            </button>
          </div>
        </form>
      </Card>
      <ErrorBox error={error} />
      <Card>
        {loading && !data ? <Loading /> : <AuditTable rows={data ?? []} />}
        <div class="pager">
          <button
            type="button"
            class="btn"
            disabled={!cursors.length}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            Newer
          </button>
          <button
            type="button"
            class="btn"
            disabled={!data || data.length < PAGE}
            onClick={() => data?.length && setCursors([...cursors, data[data.length - 1]!.id])}
          >
            Older
          </button>
        </div>
      </Card>
    </>
  );
}
