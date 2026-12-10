# CSV Records — upload, search and resolve conflicts in real time

React + TypeScript frontend, Node.js + TypeScript (Express) backend, PostgreSQL, WebSockets.
The original brief is in [ASSESSMENT.md](ASSESSMENT.md); the sample data is [data.csv](data.csv).

## Run it (Docker)

```bash
docker compose up --build
```

Open <http://localhost:3000> in **two** browser windows. The header shows `● Live · 2 sessions online`.

Run the full test suite (unit + API/Postgres integration) inside Docker:

```bash
docker compose --profile test run --rm test
```

Reset all data: `docker compose down -v`.

## Demo script

Files in [`demo/`](demo) are built from `data.csv`:

| File | What it shows |
|---|---|
| `upload-a.csv` | Edits ids 1–4, leaves id 5 identical, adds new ids 501 and 502 |
| `upload-b.csv` | Edits ids 3 and 4 **differently from A**, edits id 10, adds new ids 502 (different from A) and 503 |
| `invalid-rows.csv` | One valid row plus one of each row error: bad id, bad postId, empty name, bad email, empty body, duplicate id |
| `missing-columns.csv` | Whole file rejected: missing `email`, `body` columns |

1. `docker compose down -v && docker compose up --build`, open <http://localhost:3000> in two windows (header shows *2 sessions online*).
2. Window 1: upload `data.csv` → 500 new. Window 2's table fills in without a refresh.
3. Upload `upload-a.csv` in window 1 and `upload-b.csv` in window 2 at the same time. Both windows show the conflict list live:
   - ids 1, 2 (A only) and 10 (B only): single conflicts.
   - ids 3 and 4: **two** conflicts each, one per file. Uploads are serialised, so neither overwrites the other.
   - id 502: whichever upload committed first inserted it; the other one's version is a conflict.
   - id 5: identical → counted as unchanged, no conflict.
4. Resolve id 4 "Use incoming" (A) in window 1. Window 2 updates within a second: that card disappears and B's card for id 4 now diffs against A's data (version 2).
5. Click the same card in both windows at once: one wins, the other gets "Already resolved by another user".
6. Edit a row in window 2 while window 1 resolves a conflict on it: window 2 warns the record changed and its save is rejected (409).
7. Upload `invalid-rows.csv` (1 imported, 6 rejected with line numbers) and `missing-columns.csv` (whole file rejected).

## Run it locally (without Docker)

Requires Node 22 and a Postgres 16 database.

```bash
# backend (terminal 1)
cd backend && npm install
DATABASE_URL=postgres://user:pass@localhost:5432/app npm run dev

# frontend (terminal 2) — Vite proxies /api and /ws to :3000
cd frontend && npm install && npm run dev
```

Tests:

```bash
cd backend && TEST_DATABASE_URL=postgres://user:pass@localhost:5432/app_test npm test   # API tests are skipped without TEST_DATABASE_URL
cd frontend && npm test
```

## Features

| Requirement | How |
|---|---|
| Upload CSV with progress | `XMLHttpRequest` upload-progress bar, then a "validating and saving" phase, then a summary: new / unchanged / conflicts / invalid rows (with line numbers and reasons). |
| Stored in a database | PostgreSQL. Tables `records`, `uploads`, `conflicts` (created on startup, see `backend/src/db.ts`). |
| List with pagination | Server-side `LIMIT/OFFSET`, page size 10–100, first/prev/next/last. |
| Search | Server-side, case-insensitive across name, email, body; a numeric query also matches `id` / `postId`. LIKE wildcards in the query are escaped. |
| Responsive UI | Search is debounced (300 ms), in-flight requests are aborted when the query changes, previous results stay on screen (dimmed) while loading, layout works down to phone width. |
| Data checks | See below. |
| Real-time collaboration | One WebSocket per tab (`/ws`). The server broadcasts `upload`, `records-changed`, `conflicts-changed`, `presence`. Tabs refetch on each event — typically < 1 s, well within the 3 s requirement. Reconnects automatically and resyncs. |
| Inline edit | Edit any row; protected by optimistic locking (see below). |

### Upload validation

Whole file rejected (HTTP 400/413, nothing saved):
- no file, non-`.csv` extension, empty file, larger than 10 MB
- missing any of the columns `postId, id, name, email, body`, or duplicate column names
- malformed CSV (e.g. unterminated quote), or header with no data rows

Row rejected (reported back with its line number; the valid rows are still imported):
- wrong number of columns
- `id` / `postId` not a positive integer within Postgres `int` range
- empty `name` / `body`, invalid `email`, over-long fields (name 500, body 10 000)
- duplicate `id` within the same file (first occurrence wins)

Handled transparently: UTF-8 BOM (present in `data.csv`), columns in any order, extra columns (ignored), quoted commas/quotes/newlines, surrounding whitespace, blank lines.

## Conflict resolution — design decisions

**Identity.** A record is identified by the CSV `id` column (unique in the sample, used as the primary key). `postId` is not unique, so it is just data.

**Classification.** Every valid uploaded row is compared with the stored record of the same `id`:
- not stored → **inserted**
- stored and identical (all fields) → **unchanged** (re-uploading a file is a no-op, which makes uploads idempotent)
- stored but different → **conflict**

**Never overwrite silently.** A conflicting row is *not* applied. It is saved in `conflicts` as `pending` with the incoming data, and the stored record stays as it was until a person decides. Silently letting the last upload win would lose the other user's data without anyone noticing.

**Real-time diff.** After the upload commits, the server broadcasts to every tab. Each tab fetches the pending conflicts and shows a side-by-side diff (*current stored* vs *incoming*) with the changed fields highlighted and the changed span marked within each value. No page refresh is needed.

**The diff is always against the live record.** The "current" side is joined from `records` when the list is fetched, not copied at upload time. If someone edits the record or resolves another conflict meanwhile, every open diff updates to show what would really be overwritten.

**Choosing a version.** "Keep current" or "Use incoming". The request carries the record `version` the user was looking at. In one transaction the server:
1. locks the record row, then the conflict row (always in that order, the same order as the edit path, so the two can't deadlock)
2. if the conflict is no longer `pending` → **409 "Already resolved by another user"** (first decision wins, the second user is told, not overwritten)
3. if the record version changed since the user looked → **409 "Record changed since you viewed it"** (optimistic concurrency: you can't approve a diff that is no longer true; the refreshed diff is shown)
4. applies the choice (`replace` bumps `version`), marks the conflict `kept` / `replaced`
5. auto-closes (`superseded`) any other pending conflict for that record whose incoming data now equals the stored data, since it is no longer a conflict

then broadcasts, so every tab removes the card and refreshes the table.

**Simultaneous uploads.** Upload processing runs in one transaction under a Postgres advisory lock, so two overlapping uploads are serialised, not interleaved:
- Both change existing record X → two separate pending conflicts for X (one per upload, each labelled with its file name). Resolving one with "Use incoming" bumps X's version; the other diff then shows the new current value, and is auto-closed if it carried the same data.
- Both contain a *new* id X → the first inserts it; the second sees it and, if its data differs, raises a conflict instead of failing or overwriting.
- The same file uploaded twice → the second upload doesn't create duplicate pending conflicts (`alreadyPending` in the summary).

The global lock is a deliberate simplification: correct and simple at this data size (500 rows commit in a few ms). Per-id locking would be the next step if uploads became large and frequent.

**Editing.** Inline edits use the same optimistic `version` check. A stale save gets 409 and the UI warns as soon as another tab changes the row being edited.

## Project layout

```
backend/
  src/csv.ts       CSV parsing, validation, classification (pure, unit tested)
  src/app.ts       REST API + WebSocket broadcast
  src/db.ts        schema
  src/index.ts     entry point (waits for the DB, then serves API + built frontend)
  test/            csv.test.ts (unit), api.test.ts (integration against Postgres)
frontend/src/
  App.tsx          layout, live events, toasts
  Upload.tsx       upload + progress + summary
  Records.tsx      search, pagination, inline edit
  Conflicts.tsx    real-time diff UI
  *.test.tsx       component tests (upload, records, conflicts)
  api.ts, useLive.ts
Dockerfile          multi-stage: build frontend, build backend, slim runtime
docker-compose.yml  db + app (+ "test" profile)
```

## API

| Method | Path | |
|---|---|---|
| POST | `/api/upload` | multipart field `file` → upload summary |
| GET | `/api/records?page=&pageSize=&q=` | `{ items, total, page, pageSize }` |
| PUT | `/api/records/:id` | `{ postId, name, email, body, version }` → 409 if stale |
| GET | `/api/conflicts` | pending conflicts with `current`, `incoming`, `changed` |
| POST | `/api/conflicts/:id/resolve` | `{ choice: "keep" \| "replace", version }` |
| WS | `/ws` | server → client events |
