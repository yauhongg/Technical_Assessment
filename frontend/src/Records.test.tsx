import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Records } from './Records';
import type { Rec } from './api';

const rec = (id: number, extra: Partial<Rec> = {}): Rec => ({
  id, postId: 1, name: `name ${id}`, email: `u${id}@x.com`, body: 'b', version: 1, updatedAt: '', ...extra,
});

let fetchMock: ReturnType<typeof vi.fn>;
const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const listCalls = () =>
  fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/records?')).map(([u]) => new URLSearchParams(String(u).split('?')[1]));

describe('Records', () => {
  beforeEach(() => {
    fetchMock = vi.fn((url: string) => {
      const p = new URLSearchParams(url.split('?')[1]);
      const page = Number(p.get('page'));
      const q = p.get('q');
      if (q === 'zzz') return reply({ items: [], total: 0, page: 1, pageSize: 20 });
      return reply({ items: [rec(page * 100 + 1), rec(page * 100 + 2)], total: 45, page, pageSize: Number(p.get('pageSize')) });
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('loads the first page and shows paging info', async () => {
    render(<Records reloadKey={0} onError={() => {}} />);
    await screen.findByText('name 101');
    expect(screen.getByText(/Page 1 of 3 · 45 records/)).toBeTruthy();
    expect((screen.getByText('‹ Prev') as HTMLButtonElement).disabled).toBe(true);
  });

  it('navigates pages and disables Next on the last page', async () => {
    render(<Records reloadKey={0} onError={() => {}} />);
    await screen.findByText('name 101');
    fireEvent.click(screen.getByText('Next ›'));
    await screen.findByText('name 201');
    fireEvent.click(screen.getByText('»'));
    await screen.findByText('name 301');
    expect((screen.getByText('Next ›') as HTMLButtonElement).disabled).toBe(true);
  });

  it('changing page size resets to page 1', async () => {
    render(<Records reloadKey={0} onError={() => {}} />);
    await screen.findByText('name 101');
    fireEvent.click(screen.getByText('Next ›'));
    await screen.findByText('name 201');
    fireEvent.change(screen.getByLabelText('Page size'), { target: { value: '50' } });
    await waitFor(() => expect(listCalls().at(-1)!.get('pageSize')).toBe('50'));
    expect(listCalls().at(-1)!.get('page')).toBe('1');
  });

  it('debounces search: one request after typing stops, and resets to page 1', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Records reloadKey={0} onError={() => {}} />);
    await screen.findByText('name 101');
    const before = listCalls().length;
    for (const v of ['z', 'zz', 'zzz']) fireEvent.change(screen.getByLabelText('Search'), { target: { value: v } });
    expect(listCalls().length).toBe(before); // nothing sent while typing
    await act(() => vi.advanceTimersByTimeAsync(300));
    await screen.findByText(/No records match “zzz”/);
    const searches = listCalls().slice(before);
    expect(searches.map((p) => p.get('q'))).toEqual(['zzz']);
    expect(searches[0].get('page')).toBe('1');
  });

  it('refetches when reloadKey changes (a live event from another tab)', async () => {
    const { rerender } = render(<Records reloadKey={0} onError={() => {}} />);
    await screen.findByText('name 101');
    const before = listCalls().length;
    rerender(<Records reloadKey={1} onError={() => {}} />);
    await waitFor(() => expect(listCalls().length).toBe(before + 1));
  });

  it('saves an edit with the version it started from', async () => {
    render(<Records reloadKey={0} onError={() => {}} />);
    await screen.findByText('name 101');
    fetchMock.mockImplementationOnce(() => reply(rec(101, { name: 'renamed', version: 2 })));
    fireEvent.click(screen.getAllByText('Edit')[0]);
    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'renamed' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/api/records/101')).toBe(true));
    const [, init] = fetchMock.mock.calls.find(([u]) => u === '/api/records/101')!;
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toMatchObject({ name: 'renamed', version: 1 });
    await waitFor(() => expect(screen.queryByText('Save')).toBeNull()); // back to read-only row
  });

  it('reports validation and stale-version errors from the server and stays in edit mode', async () => {
    const onError = vi.fn();
    render(<Records reloadKey={0} onError={onError} />);
    await screen.findByText('name 101');
    fireEvent.click(screen.getAllByText('Edit')[0]);

    fetchMock.mockImplementationOnce(() => reply({ error: 'Invalid record', errors: ['email is invalid'] }, 400));
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Invalid record: email is invalid'));

    fetchMock.mockImplementationOnce(() => reply({ error: 'Record was changed by someone else' }, 409));
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Record was changed by someone else'));
    expect(screen.getByText('Save')).toBeTruthy();
  });

  it('warns while editing if another user bumps the record version', async () => {
    const { rerender } = render(<Records reloadKey={0} onError={() => {}} />);
    await screen.findByText('name 101');
    fireEvent.click(screen.getAllByText('Edit')[0]);
    fetchMock.mockImplementationOnce(() => reply({ items: [rec(101, { version: 2 }), rec(102)], total: 45, page: 1, pageSize: 20 }));
    rerender(<Records reloadKey={1} onError={() => {}} />);
    await screen.findByText(/Someone else changed this record \(v2\)/);
  });

  it('reports a failed list request', async () => {
    fetchMock.mockImplementationOnce(() => reply({ error: 'Internal server error' }, 500));
    const onError = vi.fn();
    render(<Records reloadKey={0} onError={onError} />);
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Internal server error'));
  });
});
