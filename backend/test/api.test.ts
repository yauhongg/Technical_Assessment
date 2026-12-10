import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';

// Integration tests need a real Postgres. Set TEST_DATABASE_URL (the docker compose "test" service does).
const url = process.env.TEST_DATABASE_URL;
const sample = readFileSync(new URL('../../data.csv', import.meta.url));
const H = 'postId,id,name,email,body\n';

describe.skipIf(!url)('API (Postgres)', () => {
  const pool = createPool(url);
  const { app, attachWebSocket } = createApp(pool);
  let server: Server;
  let port: number;

  beforeAll(async () => {
    await migrate(pool);
    server = createServer(app);
    attachWebSocket(server);
    await new Promise<void>((r) => server.listen(0, r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE conflicts, uploads, records RESTART IDENTITY');
  });

  const upload = (content: string | Buffer, filename = 'data.csv') =>
    request(app).post('/api/upload').attach('file', Buffer.from(content), filename);
  const conflicts = async () => (await request(app).get('/api/conflicts')).body;

  describe('upload', () => {
    it('imports the sample file', async () => {
      const res = await upload(sample);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ totalRows: 500, inserted: 500, unchanged: 0, conflicts: 0, invalidCount: 0 });
      expect((await pool.query('SELECT count(*)::int c FROM records')).rows[0].c).toBe(500);
    });

    it('is idempotent: re-uploading the same file changes nothing', async () => {
      await upload(sample);
      const res = await upload(sample);
      expect(res.body).toMatchObject({ inserted: 0, unchanged: 500, conflicts: 0 });
    });

    it('imports valid rows and reports invalid ones with line numbers', async () => {
      const res = await upload(H + '1,1,a,a@b.co,b\n1,x,a,a@b.co,b\n1,3,a,bad,b\n');
      expect(res.body).toMatchObject({ inserted: 1, invalidCount: 2 });
      expect(res.body.invalid.map((i: { line: number }) => i.line)).toEqual([3, 4]);
    });

    it.each([
      ['missing file', () => request(app).post('/api/upload'), 400, /No file/],
      ['non-csv extension', () => upload(H + '1,1,a,a@b.co,b\n', 'data.txt'), 400, /Only .csv/],
      ['empty file', () => upload(''), 400, /empty/],
      ['bad header', () => upload('a,b\n1,2\n'), 400, /Missing required column/],
      ['oversized file', () => upload(Buffer.alloc(10 * 1024 * 1024 + 1, 'a')), 413, /exceeds/],
    ])('rejects %s', async (_name, send, status, msg) => {
      const res = await send();
      expect(res.status).toBe(status);
      expect(res.body.error).toMatch(msg);
      expect((await pool.query('SELECT count(*)::int c FROM records')).rows[0].c).toBe(0);
    });
  });

  describe('list and search', () => {
    beforeEach(() => upload(sample));

    it('paginates in id order', async () => {
      const res = await request(app).get('/api/records?page=2&pageSize=10');
      expect(res.body.total).toBe(500);
      expect(res.body.items.map((r: { id: number }) => r.id)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    });

    it('clamps bad paging params and returns an empty page past the end', async () => {
      const res = await request(app).get('/api/records?page=-5&pageSize=100000');
      expect(res.body).toMatchObject({ page: 1, pageSize: 100 });
      expect((await request(app).get('/api/records?page=999')).body.items).toEqual([]);
    });

    it('searches name, email and body case-insensitively', async () => {
      expect((await request(app).get('/api/records?q=eliseo@GARDNER')).body.items.map((r: { id: number }) => r.id)).toEqual([1]);
      expect((await request(app).get('/api/records?q=laudantium enim quasi')).body.total).toBeGreaterThan(0);
    });

    it('matches numeric queries against id and postId', async () => {
      const ids = (await request(app).get('/api/records?q=100&pageSize=100')).body.items.map((r: { id: number }) => r.id);
      expect(ids).toContain(100); // id 100, plus the 5 comments of post 100
      expect(ids).toEqual(expect.arrayContaining([496, 497, 498, 499, 500]));
    });

    it('treats LIKE wildcards literally', async () => {
      expect((await request(app).get('/api/records?q=%25')).body.total).toBe(0);
      expect((await request(app).get('/api/records?q=e_i')).body.total).toBe(0); // 'e.i' would match ~446 rows if _ were a wildcard
    });
  });

  describe('conflicts', () => {
    const conflictCsv = H + '1,1,id labore ex et quam laborum,NEW@mail.com,new body\n1,501,brand new,n@n.co,b\n';

    beforeEach(() => upload(sample));

    it('detects changed rows as conflicts without overwriting, and inserts new rows', async () => {
      const res = await upload(conflictCsv, 'v2.csv');
      expect(res.body).toMatchObject({ inserted: 1, conflicts: 1, unchanged: 0 });
      const [c] = await conflicts();
      expect(c).toMatchObject({
        recordId: 1,
        filename: 'v2.csv',
        changed: ['email', 'body'],
        current: { email: 'Eliseo@gardner.biz', version: 1 },
        incoming: { email: 'NEW@mail.com', body: 'new body' },
      });
      expect((await request(app).get('/api/records?q=Eliseo')).body.total).toBe(1); // stored data untouched
    });

    it('does not duplicate a pending conflict when the same file is uploaded twice', async () => {
      await upload(conflictCsv);
      const res = await upload(conflictCsv);
      expect(res.body).toMatchObject({ conflicts: 0, alreadyPending: 1 });
      expect(await conflicts()).toHaveLength(1);
    });

    it('"replace" applies the incoming data and bumps the version', async () => {
      await upload(conflictCsv);
      const [c] = await conflicts();
      const res = await request(app).post(`/api/conflicts/${c.id}/resolve`).send({ choice: 'replace', version: 1 });
      expect(res.body).toMatchObject({ status: 'replaced', record: { email: 'NEW@mail.com', version: 2 } });
      expect(await conflicts()).toEqual([]);
    });

    it('"keep" leaves the record untouched', async () => {
      await upload(conflictCsv);
      const [c] = await conflicts();
      const res = await request(app).post(`/api/conflicts/${c.id}/resolve`).send({ choice: 'keep', version: 1 });
      expect(res.body).toMatchObject({ status: 'kept', record: { email: 'Eliseo@gardner.biz', version: 1 } });
    });

    it('two users resolving the same conflict at once: exactly one wins, the other gets 409', async () => {
      await upload(conflictCsv);
      const [c] = await conflicts();
      const results = await Promise.all([
        request(app).post(`/api/conflicts/${c.id}/resolve`).send({ choice: 'replace', version: 1 }),
        request(app).post(`/api/conflicts/${c.id}/resolve`).send({ choice: 'keep', version: 1 }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body.error).toMatch(/Already resolved/);
    });

    it('rejects a resolution based on a stale version (record changed meanwhile)', async () => {
      await upload(conflictCsv);
      const [c] = await conflicts();
      await request(app).put('/api/records/1').send({ ...c.current, name: 'edited', version: 1 });
      const res = await request(app).post(`/api/conflicts/${c.id}/resolve`).send({ choice: 'replace', version: 1 });
      expect(res.status).toBe(409);
      expect(res.body.current).toMatchObject({ name: 'edited', version: 2 });
      expect((await conflicts())[0].changed).toEqual(['name', 'email', 'body']); // diff re-computed against live record
    });

    it('two simultaneous uploads overlapping the same id produce two separate conflicts', async () => {
      const a = H + '1,1,from A,a@a.co,A\n';
      const b = H + '1,1,from B,b@b.co,B\n';
      const res = await Promise.all([upload(a, 'a.csv'), upload(b, 'b.csv')]);
      expect(res.map((r) => r.body.conflicts)).toEqual([1, 1]);
      const list = await conflicts();
      expect(list.map((c: { filename: string }) => c.filename).sort()).toEqual(['a.csv', 'b.csv']);
    });

    it('two simultaneous uploads of the same NEW id: first inserts, second becomes a conflict', async () => {
      const res = await Promise.all([upload(H + '1,900,A,a@a.co,A\n'), upload(H + '1,900,B,b@b.co,B\n')]);
      expect(res.map((r) => r.body.inserted).sort()).toEqual([0, 1]);
      expect(res.map((r) => r.body.conflicts).sort()).toEqual([0, 1]);
    });

    it('accepting one version supersedes other pending conflicts that carry identical data', async () => {
      await upload(conflictCsv, 'a.csv');
      await upload(H + '1,1,something else,x@x.co,x\n', 'b.csv');
      await upload(conflictCsv, 'c.csv'); // identical to a.csv → alreadyPending, not a new row
      let list = await conflicts();
      expect(list).toHaveLength(2);
      const a = list.find((c: { filename: string }) => c.filename === 'a.csv');
      await request(app).post(`/api/conflicts/${a.id}/resolve`).send({ choice: 'replace', version: 1 });
      list = await conflicts();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ filename: 'b.csv', current: { version: 2 } });
    });

    it.each([
      [{ choice: 'maybe', version: 1 }, 400],
      [{ choice: 'keep' }, 400],
    ])('validates resolve body %j', async (body, status) => {
      await upload(conflictCsv);
      const [c] = await conflicts();
      expect((await request(app).post(`/api/conflicts/${c.id}/resolve`).send(body)).status).toBe(status);
    });

    it('404s an unknown conflict', async () => {
      expect((await request(app).post('/api/conflicts/99999/resolve').send({ choice: 'keep', version: 1 })).status).toBe(404);
    });
  });

  describe('edit', () => {
    beforeEach(() => upload(H + '1,1,a,a@b.co,b\n'));
    const edit = { postId: 1, name: 'z', email: 'z@z.co', body: 'zz' };

    it('updates with the right version and rejects a stale one (optimistic locking)', async () => {
      expect((await request(app).put('/api/records/1').send({ ...edit, version: 1 })).body).toMatchObject({ name: 'z', version: 2 });
      const stale = await request(app).put('/api/records/1').send({ ...edit, name: 'y', version: 1 });
      expect(stale.status).toBe(409);
      expect(stale.body.current.name).toBe('z');
    });

    it('validates input and 404s unknown records', async () => {
      const bad = await request(app).put('/api/records/1').send({ ...edit, email: 'nope', version: 1 });
      expect(bad.status).toBe(400);
      expect(bad.body.errors).toContain('email is invalid');
      expect((await request(app).put('/api/records/777').send({ ...edit, version: 1 })).status).toBe(404);
      expect((await request(app).put('/api/records/1').set('content-type', 'application/json').send('{bad')).status).toBe(400);
    });
  });

  describe('real-time events', () => {
    it('pushes presence, upload and conflict events to every connected client', async () => {
      const connect = () =>
        new Promise<{ ws: WebSocket; msgs: any[] }>((resolve) => {
          const ws = new WebSocket(`ws://localhost:${port}/ws`);
          const msgs: any[] = [];
          ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
          ws.on('open', () => resolve({ ws, msgs }));
        });
      const a = await connect();
      const b = await connect();
      await upload(sample);
      await upload(H + '1,1,changed,c@c.co,c\n');
      const [c] = await conflicts();
      await request(app).post(`/api/conflicts/${c.id}/resolve`).send({ choice: 'replace', version: 1 });
      await new Promise((r) => setTimeout(r, 100));
      for (const { msgs } of [a, b]) {
        const types = msgs.map((m) => m.type);
        expect(types).toEqual(expect.arrayContaining(['upload', 'conflicts-changed', 'records-changed']));
      }
      expect(a.msgs.filter((m) => m.type === 'presence').at(-1).count).toBe(2);
      a.ws.close();
      b.ws.close();
    });
  });
});
