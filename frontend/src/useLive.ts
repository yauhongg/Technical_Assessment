import { useEffect, useRef, useState } from 'react';

export type LiveEvent =
  | { type: 'presence'; count: number }
  | { type: 'upload'; summary: import('./api').UploadSummary }
  | { type: 'records-changed'; ids: number[] }
  | { type: 'conflicts-changed' };

/** One WebSocket per tab; reconnects with a short delay if the server restarts. */
export function useLive(onEvent: (e: LiveEvent) => void) {
  const [connected, setConnected] = useState(false);
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    let ws: WebSocket;
    let timer: ReturnType<typeof setTimeout>;
    let closed = false;
    const connect = () => {
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      ws.onopen = () => {
        setConnected(true);
        // Resync after (re)connecting: events may have been missed while offline.
        handler.current({ type: 'records-changed', ids: [] });
        handler.current({ type: 'conflicts-changed' });
      };
      ws.onmessage = (m) => handler.current(JSON.parse(m.data));
      ws.onclose = () => {
        setConnected(false);
        if (!closed) timer = setTimeout(connect, 1000);
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      ws.close();
    };
  }, []);

  return connected;
}
