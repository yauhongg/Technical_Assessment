import { useEffect, useState } from 'react';
import { ApiError, getRecords, updateRecord, type Page, type Rec, type RecordData } from './api';

/** `reloadKey` changes whenever another tab (or this one) changed data, triggering a refetch. */
export function Records({ reloadKey, onError }: { reloadKey: number; onError: (msg: string) => void }) {
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [data, setData] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<Rec | null>(null);

  // Debounce typing so each keystroke doesn't hit the server.
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(input.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [input]);

  useEffect(() => {
    const ctrl = new AbortController(); // drop stale responses when the query changes quickly
    setLoading(true);
    getRecords(page, pageSize, q, ctrl.signal)
      .then(setData)
      .catch((e) => e.name !== 'AbortError' && onError(e.message))
      .finally(() => !ctrl.signal.aborted && setLoading(false));
    return () => ctrl.abort();
  }, [page, pageSize, q, reloadKey]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <section className="card">
      <div className="toolbar">
        <h2>Records</h2>
        <input type="search" placeholder="Search name, email, body, id…" value={input} onChange={(e) => setInput(e.target.value)} aria-label="Search" />
        <select value={pageSize} onChange={(e) => (setPageSize(Number(e.target.value)), setPage(1))} aria-label="Page size">
          {[10, 20, 50, 100].map((n) => (
            <option key={n} value={n}>
              {n} / page
            </option>
          ))}
        </select>
      </div>

      <div className={`table-wrap ${loading ? 'loading' : ''}`}>
        <table className="records">
          <thead>
            <tr>
              <th>id</th>
              <th>postId</th>
              <th>name</th>
              <th>email</th>
              <th>body</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.items.map((r) =>
              editing?.id === r.id ? (
                <EditRow key={r.id} rec={editing} live={r} onDone={() => setEditing(null)} onError={onError} />
              ) : (
                <tr key={r.id}>
                  <td>{r.id}</td>
                  <td>{r.postId}</td>
                  <td>{r.name}</td>
                  <td>{r.email}</td>
                  <td className="pre clamp">{r.body}</td>
                  <td>
                    <button onClick={() => setEditing(r)}>Edit</button>
                  </td>
                </tr>
              ),
            )}
            {data && !data.items.length && (
              <tr>
                <td colSpan={6} className="muted center">
                  {q ? `No records match “${q}”` : 'No records yet — upload a CSV.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <nav className="pager" aria-label="Pagination">
        <button disabled={page <= 1} onClick={() => setPage(1)}>
          «
        </button>
        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
          ‹ Prev
        </button>
        <span>
          Page {Math.min(page, pages)} of {pages} · {data?.total ?? 0} records
        </span>
        <button disabled={page >= pages} onClick={() => setPage(page + 1)}>
          Next ›
        </button>
        <button disabled={page >= pages} onClick={() => setPage(pages)}>
          »
        </button>
      </nav>
    </section>
  );
}

function EditRow({ rec, live, onDone, onError }: { rec: Rec; live: Rec; onDone: () => void; onError: (m: string) => void }) {
  const [draft, setDraft] = useState<RecordData>(rec);
  const [saving, setSaving] = useState(false);
  const stale = live.version !== rec.version;
  const set = (k: keyof RecordData) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setDraft({ ...draft, [k]: k === 'postId' ? Number(e.target.value) : e.target.value });

  const save = async () => {
    setSaving(true);
    try {
      await updateRecord(rec.id, { ...draft, version: rec.version });
      onDone();
    } catch (e) {
      const msg = e instanceof ApiError && e.body?.errors ? `${e.message}: ${e.body.errors.join('; ')}` : (e as Error).message;
      onError(msg);
      setSaving(false);
    }
  };

  return (
    <tr className="editing">
      <td>{rec.id}</td>
      <td>
        <input type="number" min={1} value={draft.postId} onChange={set('postId')} aria-label="postId" />
      </td>
      <td>
        <input value={draft.name} onChange={set('name')} aria-label="name" />
      </td>
      <td>
        <input type="email" value={draft.email} onChange={set('email')} aria-label="email" />
      </td>
      <td>
        <textarea value={draft.body} onChange={set('body')} rows={3} aria-label="body" />
        {stale && <p className="warn-text">Someone else changed this record (v{live.version}). Saving will be rejected — cancel and edit again.</p>}
      </td>
      <td className="nowrap">
        <button className="primary" disabled={saving} onClick={save}>
          Save
        </button>
        <button disabled={saving} onClick={onDone}>
          Cancel
        </button>
      </td>
    </tr>
  );
}
