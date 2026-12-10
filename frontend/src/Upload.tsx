import { useRef, useState } from 'react';
import { ApiError, uploadCsv, type UploadSummary } from './api';

const MAX_BYTES = 10 * 1024 * 1024;

type State =
  | { phase: 'idle' }
  | { phase: 'uploading'; pct: number }
  | { phase: 'processing' }
  | { phase: 'done'; summary: UploadSummary }
  | { phase: 'error'; message: string };

export function Upload() {
  const [state, setState] = useState<State>({ phase: 'idle' });
  const input = useRef<HTMLInputElement>(null);
  const busy = state.phase === 'uploading' || state.phase === 'processing';

  const submit = async (file: File | undefined) => {
    if (!file) return;
    // Fast client-side checks; the server re-validates everything.
    if (!file.name.toLowerCase().endsWith('.csv')) return setState({ phase: 'error', message: 'Please choose a .csv file' });
    if (file.size === 0) return setState({ phase: 'error', message: 'File is empty' });
    if (file.size > MAX_BYTES) return setState({ phase: 'error', message: 'File exceeds 10 MB limit' });

    setState({ phase: 'uploading', pct: 0 });
    try {
      const summary = await uploadCsv(file, (pct) => setState(pct < 100 ? { phase: 'uploading', pct } : { phase: 'processing' }));
      setState({ phase: 'done', summary });
    } catch (e) {
      setState({ phase: 'error', message: e instanceof ApiError ? e.message : 'Upload failed' });
    } finally {
      if (input.current) input.current.value = '';
    }
  };

  return (
    <section className="card">
      <h2>Upload CSV</h2>
      <label className={`drop ${busy ? 'disabled' : ''}`}>
        <input ref={input} type="file" accept=".csv,text/csv" disabled={busy} onChange={(e) => submit(e.target.files?.[0])} />
        <span>Choose a CSV file (columns: postId, id, name, email, body · max 10 MB)</span>
      </label>

      {state.phase === 'uploading' && (
        <div role="status">
          <progress max={100} value={state.pct} /> Uploading… {state.pct}%
        </div>
      )}
      {state.phase === 'processing' && (
        <div role="status">
          <progress /> Validating and saving…
        </div>
      )}
      {state.phase === 'error' && (
        <p role="alert" className="error">
          {state.message}
        </p>
      )}
      {state.phase === 'done' && <Summary s={state.summary} />}
    </section>
  );
}

function Summary({ s }: { s: UploadSummary }) {
  return (
    <div role="status" className="summary">
      <p>
        <strong>{s.filename}</strong>: {s.totalRows} rows · <span className="ok">{s.inserted} new</span> · {s.unchanged} unchanged ·{' '}
        <span className={s.conflicts ? 'warn-text' : ''}>{s.conflicts} conflicts</span>
        {s.alreadyPending > 0 && <> · {s.alreadyPending} already pending</>} ·{' '}
        <span className={s.invalidCount ? 'error' : ''}>{s.invalidCount} invalid</span>
      </p>
      {!!s.invalid?.length && (
        <details>
          <summary>Show invalid rows{s.invalidCount > s.invalid.length && ` (first ${s.invalid.length})`}</summary>
          <ul>
            {s.invalid.map((r) => (
              <li key={r.line}>
                Line {r.line}: {r.errors.join('; ')}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
