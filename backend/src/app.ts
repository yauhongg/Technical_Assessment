import express, { type ErrorRequestHandler } from 'express';
import multer from 'multer';
import path from 'node:path';
import type { Server } from 'node:http';
import type pg from 'pg';
import { WebSocketServer, WebSocket } from 'ws';
import { CsvError, changedFields, classify, parseCsv, validateData, type RecordData } from './csv.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOAD_LOCK = 4242; // advisory lock id serialising uploads

class HttpError extends Error {
  constructor(public status: number, message: string, public extra: object = {}) {
    super(message);
  }
}

const toRecord = (r: any) => ({
  id: r.id,
  postId: r.post_id,
  name: r.name,
  email: r.email,
  body: r.body,
  version: r.version,
  updatedAt: r.updated_at,
});

async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

/** Pending conflicts whose incoming data now equals the record are moot — close them. */
function supersedeMatching(c: pg.PoolClient, recordId: number, data: RecordData) {
  return c.query(
    `UPDATE conflicts SET status = 'superseded', resolved_at = now()
     WHERE record_id = $1 AND status = 'pending' AND incoming = $2::jsonb`,
    [recordId, JSON.stringify(data)],
  );
}

const asData = (r: RecordData): RecordData => ({ postId: r.postId, name: r.name, email: r.email, body: r.body });

export function createApp(pool: pg.Pool) {
  const app = express();
  const clients = new Set<WebSocket>();
  const broadcast = (msg: object) => {
    const s = JSON.stringify(msg);
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(s);
  };

  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

  app.post('/api/upload', upload.single('file'), async (req, res) => {
    const file = req.file;
    if (!file) throw new HttpError(400, 'No file uploaded (expected multipart field "file")');
    if (path.extname(file.originalname).toLowerCase() !== '.csv') throw new HttpError(400, 'Only .csv files are accepted');
    if (file.size === 0) throw new HttpError(400, 'File is empty');

    const { rows, invalid } = parseCsv(file.buffer);

    const summary = await tx(pool, async (c) => {
      // ponytail: one global lock serialises uploads; fine for CSVs of this size, per-id locks if throughput matters.
      await c.query('SELECT pg_advisory_xact_lock($1)', [UPLOAD_LOCK]);
      const { rows: [u] } = await c.query('INSERT INTO uploads (filename) VALUES ($1) RETURNING id', [file.originalname]);

      const { rows: existingRows } = await c.query('SELECT * FROM records WHERE id = ANY($1::int[])', [rows.map((r) => r.id)]);
      const existing = new Map(existingRows.map((r) => [r.id as number, toRecord(r)]));
      const { inserts, unchanged, conflicts } = classify(rows, existing);

      if (inserts.length) {
        await c.query(
          `INSERT INTO records (id, post_id, name, email, body)
           SELECT * FROM unnest($1::int[], $2::int[], $3::text[], $4::text[], $5::text[])`,
          [inserts.map((r) => r.id), inserts.map((r) => r.postId), inserts.map((r) => r.name), inserts.map((r) => r.email), inserts.map((r) => r.body)],
        );
      }
      let newConflicts = 0;
      if (conflicts.length) {
        // Skip rows that already have an identical pending conflict (e.g. same file uploaded twice).
        const r = await c.query(
          `INSERT INTO conflicts (upload_id, record_id, incoming)
           SELECT $1, x.rid, x.inc FROM unnest($2::int[], $3::jsonb[]) AS x(rid, inc)
           WHERE NOT EXISTS (SELECT 1 FROM conflicts p WHERE p.record_id = x.rid AND p.status = 'pending' AND p.incoming = x.inc)`,
          [u.id, conflicts.map((r) => r.id), conflicts.map((r) => JSON.stringify(asData(r)))],
        );
        newConflicts = r.rowCount ?? 0;
      }
      return {
        uploadId: u.id as number,
        filename: file.originalname,
        totalRows: rows.length + invalid.length,
        inserted: inserts.length,
        unchanged: unchanged.length,
        conflicts: newConflicts,
        alreadyPending: conflicts.length - newConflicts,
        invalidCount: invalid.length,
        invalid: invalid.slice(0, 100),
      };
    });

    broadcast({ type: 'upload', summary: { ...summary, invalid: undefined } });
    res.json(summary);
  });

  app.get('/api/records', async (req, res) => {
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(req.query.pageSize ?? '20'), 10) || 20));
    const q = String(req.query.q ?? '').trim().slice(0, 200);

    const params: unknown[] = [];
    let where = '';
    if (q) {
      params.push(`%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
      where = `WHERE name ILIKE $1 OR email ILIKE $1 OR body ILIKE $1`;
      if (/^\d{1,9}$/.test(q)) {
        params.push(Number(q));
        where += ` OR id = $2 OR post_id = $2`;
      }
    }
    // ponytail: ILIKE scan is fine for thousands of rows; add pg_trgm GIN indexes if the table grows large.
    const [{ rows }, { rows: [{ count }] }] = await Promise.all([
      pool.query(`SELECT * FROM records ${where} ORDER BY id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params),
      pool.query(`SELECT count(*)::int AS count FROM records ${where}`, params),
    ]);
    res.json({ items: rows.map(toRecord), total: count, page, pageSize });
  });

  app.put('/api/records/:id', async (req, res) => {
    const id = Number(req.params.id);
    const version = Number(req.body?.version);
    const { data, errors } = validateData(req.body ?? {});
    if (!data) throw new HttpError(400, 'Invalid record', { errors });
    if (!Number.isInteger(version)) throw new HttpError(400, 'version is required');

    const record = await tx(pool, async (c) => {
      const { rows: [r] } = await c.query(
        `UPDATE records SET post_id = $2, name = $3, email = $4, body = $5, version = version + 1, updated_at = now()
         WHERE id = $1 AND version = $6 RETURNING *`,
        [id, data.postId, data.name, data.email, data.body, version],
      );
      if (!r) {
        const { rows: [cur] } = await c.query('SELECT * FROM records WHERE id = $1', [id]);
        if (!cur) throw new HttpError(404, 'Record not found');
        throw new HttpError(409, 'Record was changed by someone else', { current: toRecord(cur) });
      }
      await supersedeMatching(c, id, data);
      return toRecord(r);
    });
    broadcast({ type: 'records-changed', ids: [id] });
    broadcast({ type: 'conflicts-changed' });
    res.json(record);
  });

  app.get('/api/conflicts', async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT c.id AS conflict_id, c.upload_id, c.incoming, c.created_at, u.filename, r.*
         FROM conflicts c JOIN records r ON r.id = c.record_id JOIN uploads u ON u.id = c.upload_id
        WHERE c.status = 'pending' ORDER BY c.record_id, c.id`,
    );
    res.json(
      rows.map((r) => {
        // Diff is always computed against the live record, so it reflects edits made after the upload.
        const current = toRecord(r);
        return {
          id: r.conflict_id,
          uploadId: r.upload_id,
          filename: r.filename,
          createdAt: r.created_at,
          recordId: current.id,
          current,
          incoming: r.incoming,
          changed: changedFields(current, r.incoming),
        };
      }),
    );
  });

  app.post('/api/conflicts/:id/resolve', async (req, res) => {
    const id = Number(req.params.id);
    const choice = req.body?.choice;
    const version = Number(req.body?.version);
    if (choice !== 'keep' && choice !== 'replace') throw new HttpError(400, 'choice must be "keep" or "replace"');
    if (!Number.isInteger(version)) throw new HttpError(400, 'version is required');

    const result = await tx(pool, async (c) => {
      const { rows: [ref] } = await c.query('SELECT record_id FROM conflicts WHERE id = $1', [id]);
      if (!ref) throw new HttpError(404, 'Conflict not found');
      // Lock record before conflict — same order as the edit path, so the two can't deadlock.
      const { rows: [rec] } = await c.query('SELECT * FROM records WHERE id = $1 FOR UPDATE', [ref.record_id]);
      const { rows: [conflict] } = await c.query('SELECT * FROM conflicts WHERE id = $1 FOR UPDATE', [id]);
      if (conflict.status !== 'pending') {
        throw new HttpError(409, `Already resolved by another user (${conflict.status})`, { status: conflict.status });
      }
      if (rec.version !== version) {
        throw new HttpError(409, 'Record changed since you viewed it — review the updated diff', { current: toRecord(rec) });
      }
      let record = toRecord(rec);
      if (choice === 'replace') {
        const d = conflict.incoming as RecordData;
        const { rows: [u] } = await c.query(
          `UPDATE records SET post_id = $2, name = $3, email = $4, body = $5, version = version + 1, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [rec.id, d.postId, d.name, d.email, d.body],
        );
        record = toRecord(u);
      }
      await c.query(`UPDATE conflicts SET status = $2, resolved_at = now() WHERE id = $1`, [id, choice === 'keep' ? 'kept' : 'replaced']);
      await supersedeMatching(c, rec.id, asData(record));
      return { record, status: choice === 'keep' ? 'kept' : 'replaced' };
    });
    broadcast({ type: 'conflicts-changed' });
    if (result.status === 'replaced') broadcast({ type: 'records-changed', ids: [result.record.id] });
    res.json(result);
  });

  if (process.env.STATIC_DIR) {
    const dir = path.resolve(process.env.STATIC_DIR);
    app.use(express.static(dir));
    app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(dir, 'index.html')));
  }

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message, ...err.extra });
    if (err instanceof CsvError) return void res.status(400).json({ error: err.message });
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit` : err.message;
      return void res.status(status).json({ error: msg });
    }
    if (err?.type === 'entity.parse.failed') return void res.status(400).json({ error: 'Invalid JSON body' });
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  };
  app.use(onError);

  function attachWebSocket(server: Server) {
    const wss = new WebSocketServer({ server, path: '/ws' });
    const presence = () => broadcast({ type: 'presence', count: clients.size });
    wss.on('connection', (ws) => {
      clients.add(ws);
      presence();
      ws.on('close', () => {
        clients.delete(ws);
        presence();
      });
    });
    return wss;
  }

  return { app, attachWebSocket };
}
