import { useCallback, useEffect, useState } from 'react';
import { getConflicts, type Conflict } from './api';
import { Conflicts } from './Conflicts';
import { Records } from './Records';
import { Upload } from './Upload';
import { useLive } from './useLive';

interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
}

export default function App() {
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [online, setOnline] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const toast = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    const id = Math.random();
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);

  const loadConflicts = useCallback(() => {
    getConflicts().then(setConflicts, (e) => toast(e.message, 'error'));
  }, [toast]);

  useEffect(loadConflicts, [loadConflicts]);

  const connected = useLive((e) => {
    switch (e.type) {
      case 'presence':
        return setOnline(e.count);
      case 'upload':
        toast(`“${e.summary.filename}” uploaded: ${e.summary.inserted} new, ${e.summary.conflicts} conflicts`);
        setReloadKey((k) => k + 1);
        return loadConflicts();
      case 'records-changed':
        return setReloadKey((k) => k + 1);
      case 'conflicts-changed':
        return loadConflicts();
    }
  });

  const onError = useCallback(
    (msg: string) => {
      toast(msg, 'error');
      loadConflicts();
      setReloadKey((k) => k + 1);
    },
    [toast, loadConflicts],
  );

  return (
    <main>
      <header className="top">
        <h1>CSV Records</h1>
        <span className={`live ${connected ? 'on' : ''}`} title="Real-time connection">
          {connected ? `● Live · ${online} session${online === 1 ? '' : 's'} online` : '○ Reconnecting…'}
        </span>
      </header>
      <Upload />
      <Conflicts items={conflicts} onError={onError} />
      <Records reloadKey={reloadKey} onError={onError} />
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </main>
  );
}
