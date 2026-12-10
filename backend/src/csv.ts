import { parse } from 'csv-parse/sync';

export interface RecordData {
  postId: number;
  name: string;
  email: string;
  body: string;
}
export interface Row extends RecordData {
  id: number;
}
export interface InvalidRow {
  line: number;
  errors: string[];
}

export const REQUIRED_HEADERS = ['postId', 'id', 'name', 'email', 'body'] as const;
const MAX_INT = 2_147_483_647; // Postgres int4
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Whole-file problems (bad header, unparseable CSV) — the upload is rejected. */
export class CsvError extends Error {}

function parseId(value: string, field: string, errors: string[]): number {
  if (!/^\d+$/.test(value)) {
    errors.push(`${field} must be a positive integer`);
    return NaN;
  }
  const n = Number(value);
  if (n < 1 || n > MAX_INT) errors.push(`${field} must be between 1 and ${MAX_INT}`);
  return n;
}

/** Validates the editable fields of a record. Shared by CSV upload and the edit API. */
export function validateData(raw: Record<string, unknown>): { data?: RecordData; errors: string[] } {
  const errors: string[] = [];
  const str = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string).trim() : String(raw[k] ?? '').trim());
  const postId = parseId(str('postId'), 'postId', errors);
  const name = str('name');
  const email = str('email');
  const body = str('body');
  if (!name) errors.push('name is required');
  else if (name.length > 500) errors.push('name must be at most 500 characters');
  if (!EMAIL_RE.test(email)) errors.push('email is invalid');
  else if (email.length > 320) errors.push('email must be at most 320 characters');
  if (!body) errors.push('body is required');
  else if (body.length > 10_000) errors.push('body must be at most 10000 characters');
  return errors.length ? { errors } : { data: { postId, name, email, body }, errors };
}

export function parseCsv(input: Buffer | string): { rows: Row[]; invalid: InvalidRow[] } {
  let parsed: { record: Record<string, string>; info: { lines: number } }[];
  try {
    parsed = parse(input, {
      bom: true,
      columns: (header: string[]) => {
        const cols = header.map((h) => h.trim());
        const missing = REQUIRED_HEADERS.filter((h) => !cols.includes(h));
        if (missing.length) throw new CsvError(`Missing required column(s): ${missing.join(', ')}`);
        if (new Set(cols).size !== cols.length) throw new CsvError('Duplicate column names in header');
        return cols;
      },
      skip_empty_lines: true,
      relax_column_count: true, // wrong column count is reported per row instead of failing the file
      info: true,
    });
  } catch (e) {
    if (e instanceof CsvError) throw e;
    throw new CsvError(`Malformed CSV: ${(e as Error).message}`);
  }
  if (parsed.length === 0) throw new CsvError('CSV has no data rows');

  const rows: Row[] = [];
  const invalid: InvalidRow[] = [];
  const seen = new Map<number, number>(); // id -> line first seen
  const width = Object.keys(parsed[0].record).length;

  for (const { record, info } of parsed) {
    const line = info.lines;
    const errors: string[] = [];
    if (Object.keys(record).length !== width || REQUIRED_HEADERS.some((h) => record[h] === undefined)) {
      invalid.push({ line, errors: ['wrong number of columns'] });
      continue;
    }
    const id = parseId(record.id.trim(), 'id', errors);
    const { data, errors: dataErrors } = validateData(record);
    errors.push(...dataErrors);
    if (!errors.length && seen.has(id)) errors.push(`duplicate id ${id} in file (first on line ${seen.get(id)})`);
    if (errors.length || !data) {
      invalid.push({ line, errors });
      continue;
    }
    seen.set(id, line);
    rows.push({ id, ...data });
  }
  return { rows, invalid };
}

export function sameData(a: RecordData, b: RecordData): boolean {
  return a.postId === b.postId && a.name === b.name && a.email === b.email && a.body === b.body;
}

/** Splits incoming rows against what is already stored, keyed by id. */
export function classify(rows: Row[], existing: Map<number, RecordData>) {
  const inserts: Row[] = [];
  const unchanged: Row[] = [];
  const conflicts: Row[] = [];
  for (const row of rows) {
    const current = existing.get(row.id);
    if (!current) inserts.push(row);
    else if (sameData(current, row)) unchanged.push(row);
    else conflicts.push(row);
  }
  return { inserts, unchanged, conflicts };
}

export function changedFields(a: RecordData, b: RecordData): (keyof RecordData)[] {
  return (['postId', 'name', 'email', 'body'] as const).filter((k) => a[k] !== b[k]);
}
