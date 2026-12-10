import { useState } from 'react';
import { ApiError, resolveConflict, type Conflict, type RecordData } from './api';

const FIELDS: (keyof RecordData)[] = ['postId', 'name', 'email', 'body'];

/**
 * Splits two strings into [common prefix, changed middle, common suffix] so the
 * changed span can be highlighted. Not a full LCS diff, but enough to spot an edit.
 */
export function splitChange(a: string, b: string): { before: [string, string, string]; after: [string, string, string] } {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return {
    before: [a.slice(0, p), a.slice(p, a.length - s), a.slice(a.length - s)],
    after: [b.slice(0, p), b.slice(p, b.length - s), b.slice(b.length - s)],
  };
}

function Cell({ parts, kind }: { parts: [string, string, string]; kind: 'del' | 'ins' }) {
  const Tag = kind;
  return (
    <td className="pre">
      {parts[0]}
      {parts[1] && <Tag>{parts[1]}</Tag>}
      {parts[2]}
    </td>
  );
}

export function ConflictCard({ c, onError }: { c: Conflict; onError: (msg: string) => void }) {
  const [busy, setBusy] = useState(false);
  const resolve = async (choice: 'keep' | 'replace') => {
    setBusy(true);
    try {
      await resolveConflict(c.id, choice, c.current.version);
      // No local state change needed: the server broadcasts and every tab (this one too) refetches.
    } catch (e) {
      onError(e instanceof ApiError ? e.message : 'Failed to resolve conflict');
      setBusy(false);
    }
  };

  return (
    <article className="conflict" aria-label={`Conflict for record ${c.recordId}`}>
      <header>
        <strong>Record #{c.recordId}</strong>
        <span className="muted">
          from <code>{c.filename}</code> · current v{c.current.version}
        </span>
      </header>
      <table className="diff">
        <thead>
          <tr>
            <th>Field</th>
            <th>Current (stored)</th>
            <th>Incoming (upload)</th>
          </tr>
        </thead>
        <tbody>
          {FIELDS.map((f) => {
            const changed = c.changed.includes(f);
            const { before, after } = splitChange(String(c.current[f]), String(c.incoming[f]));
            return (
              <tr key={f} className={changed ? 'changed' : ''}>
                <th scope="row">{f}</th>
                {changed ? (
                  <>
                    <Cell parts={before} kind="del" />
                    <Cell parts={after} kind="ins" />
                  </>
                ) : (
                  <td className="pre same" colSpan={2}>
                    {String(c.current[f])}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {c.changed.length === 0 && <p className="muted">The stored record now matches this upload — either choice is safe.</p>}
      <div className="actions">
        <button disabled={busy} onClick={() => resolve('keep')}>
          Keep current
        </button>
        <button disabled={busy} className="primary" onClick={() => resolve('replace')}>
          Use incoming
        </button>
      </div>
    </article>
  );
}

export function Conflicts({ items, onError }: { items: Conflict[]; onError: (msg: string) => void }) {
  if (!items.length) return null;
  return (
    <section className="card warn">
      <h2>
        Conflicts <span className="badge">{items.length}</span>
      </h2>
      <p className="muted">
        These uploaded rows have an id that already exists with different data. Nothing has been overwritten — pick which version to keep.
        Decisions sync to every open tab.
      </p>
      {items.map((c) => (
        <ConflictCard key={c.id} c={c} onError={onError} />
      ))}
    </section>
  );
}
