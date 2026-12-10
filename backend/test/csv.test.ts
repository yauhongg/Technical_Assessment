import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CsvError, changedFields, classify, parseCsv, sameData, validateData } from '../src/csv.js';

const H = '"postId","id","name","email","body"\n';
const row = (id: number | string, extra: Partial<Record<'postId' | 'name' | 'email' | 'body', string>> = {}) =>
  `"${extra.postId ?? 1}","${id}","${extra.name ?? 'n' + id}","${extra.email ?? `u${id}@x.com`}","${extra.body ?? 'b'}"\n`;

describe('parseCsv', () => {
  it('parses the provided sample file (BOM, quoted fields, 500 rows)', () => {
    const { rows, invalid } = parseCsv(readFileSync(new URL('../../data.csv', import.meta.url)));
    expect(invalid).toEqual([]);
    expect(rows).toHaveLength(500);
    expect(rows[0]).toEqual({
      id: 1,
      postId: 1,
      name: 'id labore ex et quam laborum',
      email: 'Eliseo@gardner.biz',
      body: expect.stringContaining('laudantium enim'),
    });
    expect(new Set(rows.map((r) => r.id)).size).toBe(500);
  });

  it('accepts a header with a UTF-8 BOM and columns in any order plus extra columns', () => {
    const csv = '﻿id,email,extra,postId,name,body\n7,a@b.co,zzz,2,Name,Body\n';
    expect(parseCsv(csv).rows).toEqual([{ id: 7, postId: 2, name: 'Name', email: 'a@b.co', body: 'Body' }]);
  });

  it('handles commas, escaped quotes and real newlines inside quoted fields', () => {
    const csv = H + '"1","1","a, ""quoted"" name","a@b.co","line1\nline2"\n';
    expect(parseCsv(csv).rows[0]).toMatchObject({ name: 'a, "quoted" name', body: 'line1\nline2' });
  });

  it('trims whitespace and skips blank lines', () => {
    const csv = H + '\n' + '" 1 "," 5 ","  hi  "," a@b.co ","  x "\n\n';
    expect(parseCsv(csv).rows).toEqual([{ id: 5, postId: 1, name: 'hi', email: 'a@b.co', body: 'x' }]);
  });

  it('rejects a file with missing required columns', () => {
    expect(() => parseCsv('postId,id,name\n1,1,a\n')).toThrow(/Missing required column\(s\): email, body/);
  });

  it('rejects duplicate header names', () => {
    expect(() => parseCsv('postId,id,name,email,body,id\n1,1,a,a@b.co,b,1\n')).toThrow(CsvError);
  });

  it('rejects an empty file and a header-only file', () => {
    expect(() => parseCsv('')).toThrow(CsvError);
    expect(() => parseCsv(H)).toThrow(/no data rows/);
  });

  it('rejects malformed CSV (unterminated quote)', () => {
    expect(() => parseCsv(H + '"1","1","oops,"a@b.co","b"\n')).toThrow(/Malformed CSV/);
  });

  it('reports rows with the wrong number of columns without failing the file', () => {
    const { rows, invalid } = parseCsv(H + row(1) + '"1","2","x"\n' + row(3));
    expect(rows.map((r) => r.id)).toEqual([1, 3]);
    expect(invalid).toEqual([{ line: 3, errors: ['wrong number of columns'] }]);
  });

  it.each([
    ['abc', /id must be a positive integer/],
    ['0', /id must be between/],
    ['-1', /id must be a positive integer/],
    ['1.5', /id must be a positive integer/],
    ['', /id must be a positive integer/],
    ['99999999999', /id must be between/],
  ])('flags invalid id %j', (id, msg) => {
    const { rows, invalid } = parseCsv(H + row(id));
    expect(rows).toEqual([]);
    expect(invalid[0].errors.join()).toMatch(msg);
  });

  it('flags invalid postId, name, email and body, collecting every error on the row', () => {
    const { invalid } = parseCsv(H + row(1, { postId: 'x', name: '', email: 'not-an-email', body: '' }));
    expect(invalid[0].errors).toEqual([
      'postId must be a positive integer',
      'name is required',
      'email is invalid',
      'body is required',
    ]);
  });

  it('flags duplicate ids within the same file, keeping the first occurrence', () => {
    const { rows, invalid } = parseCsv(H + row(1) + row(2) + row(1, { name: 'dupe' }));
    expect(rows.map((r) => r.id)).toEqual([1, 2]);
    expect(invalid).toEqual([{ line: 4, errors: ['duplicate id 1 in file (first on line 2)'] }]);
  });

  it('enforces length limits', () => {
    const { invalid } = parseCsv(H + row(1, { name: 'a'.repeat(501), body: 'b'.repeat(10_001) }));
    expect(invalid[0].errors).toEqual(['name must be at most 500 characters', 'body must be at most 10000 characters']);
  });
});

describe('validateData', () => {
  it('accepts numeric postId from JSON and returns normalised data', () => {
    expect(validateData({ postId: 3, name: ' a ', email: 'a@b.co', body: 'b' })).toEqual({
      data: { postId: 3, name: 'a', email: 'a@b.co', body: 'b' },
      errors: [],
    });
  });
  it('rejects missing and wrongly-typed fields', () => {
    expect(validateData({}).data).toBeUndefined();
    expect(validateData({ postId: {}, name: 'a', email: 'a@b.co', body: 'b' }).errors).toContain('postId must be a positive integer');
  });
});

describe('classify / sameData / changedFields', () => {
  const base = { postId: 1, name: 'a', email: 'a@b.co', body: 'b' };
  const existing = new Map([
    [1, base],
    [2, base],
  ]);

  it('splits rows into new, unchanged and conflicting by id', () => {
    const { inserts, unchanged, conflicts } = classify(
      [
        { id: 1, ...base },
        { id: 2, ...base, body: 'changed' },
        { id: 3, ...base },
      ],
      existing,
    );
    expect(unchanged.map((r) => r.id)).toEqual([1]);
    expect(conflicts.map((r) => r.id)).toEqual([2]);
    expect(inserts.map((r) => r.id)).toEqual([3]);
  });

  it('handles empty input and empty store', () => {
    expect(classify([], existing)).toEqual({ inserts: [], unchanged: [], conflicts: [] });
    expect(classify([{ id: 9, ...base }], new Map()).inserts).toHaveLength(1);
  });

  it('compares field by field, case-sensitively', () => {
    expect(sameData(base, { ...base })).toBe(true);
    expect(sameData(base, { ...base, email: 'A@b.co' })).toBe(false);
    expect(changedFields(base, { ...base, postId: 2, body: 'x' })).toEqual(['postId', 'body']);
    expect(changedFields(base, base)).toEqual([]);
  });
});
