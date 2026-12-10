import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Upload } from './Upload';

/** Minimal controllable XMLHttpRequest stand-in. */
class FakeXHR {
  static last: FakeXHR;
  upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  status = 0;
  responseText = '';
  url = '';
  sent: FormData | undefined;
  constructor() {
    FakeXHR.last = this;
  }
  open(_m: string, url: string) {
    this.url = url;
  }
  send(body: FormData) {
    this.sent = body;
  }
  progress(loaded: number, total: number) {
    act(() => this.upload.onprogress?.({ lengthComputable: true, loaded, total }));
  }
  respond(status: number, body: unknown) {
    this.status = status;
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    act(() => this.onload?.());
  }
}

const pick = (file: File) => fireEvent.change(screen.getByLabelText(/Choose a CSV file/), { target: { files: [file] } });
const csv = (name = 'data.csv', content = 'postId,id,name,email,body\n') => new File([content], name, { type: 'text/csv' });

describe('Upload', () => {
  beforeEach(() => {
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
    render(<Upload />);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ['a non-.csv file', new File(['x'], 'data.txt'), 'Please choose a .csv file'],
    ['an empty file', new File([], 'empty.csv'), 'File is empty'],
    ['a file over 10 MB', new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.csv'), 'File exceeds 10 MB limit'],
  ])('rejects %s before uploading', (_n, file, msg) => {
    FakeXHR.last = undefined as unknown as FakeXHR;
    pick(file);
    expect(screen.getByRole('alert').textContent).toBe(msg);
    expect(FakeXHR.last).toBeUndefined();
  });

  it('shows upload progress, then processing, then the summary', async () => {
    pick(csv());
    const xhr = FakeXHR.last;
    expect(xhr.url).toBe('/api/upload');
    expect((xhr.sent!.get('file') as File).name).toBe('data.csv');

    xhr.progress(40, 100);
    expect(screen.getByRole('status').textContent).toContain('Uploading… 40%');
    expect((screen.getByLabelText(/Choose a CSV file/) as HTMLInputElement).disabled).toBe(true);

    xhr.progress(100, 100);
    expect(screen.getByRole('status').textContent).toContain('Validating and saving');

    xhr.respond(200, {
      uploadId: 1, filename: 'data.csv', totalRows: 3, inserted: 1, unchanged: 0,
      conflicts: 1, alreadyPending: 0, invalidCount: 1, invalid: [{ line: 4, errors: ['email is invalid'] }],
    });
    await screen.findByText('data.csv');
    const text = screen.getByRole('status').textContent!;
    expect(text).toContain('3 rows');
    expect(text).toContain('1 new');
    expect(text).toContain('1 conflicts');
    expect(text).toContain('Line 4: email is invalid');
    expect((screen.getByLabelText(/Choose a CSV file/) as HTMLInputElement).disabled).toBe(false);
  });

  it('shows the server error message when the upload is rejected', async () => {
    pick(csv());
    FakeXHR.last.respond(400, { error: 'Missing required column(s): email' });
    expect((await screen.findByRole('alert')).textContent).toBe('Missing required column(s): email');
  });

  it('handles a non-JSON error response and a network failure', async () => {
    pick(csv());
    FakeXHR.last.respond(502, '<html>Bad gateway</html>');
    expect((await screen.findByRole('alert')).textContent).toBe('Upload failed (502)');

    pick(csv());
    act(() => FakeXHR.last.onerror?.());
    expect((await screen.findByRole('alert')).textContent).toBe('Network error during upload');
  });
});
