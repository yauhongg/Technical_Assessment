import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConflictCard, Conflicts, splitChange } from './Conflicts';
import type { Conflict } from './api';

describe('splitChange', () => {
  it.each([
    ['abc', 'abc', ['abc', '', ''], ['abc', '', '']],
    ['hello world', 'hello there', ['hello ', 'world', ''], ['hello ', 'there', '']],
    ['a@x.com', 'b@x.com', ['', 'a', '@x.com'], ['', 'b', '@x.com']],
    ['', 'new', ['', '', ''], ['', 'new', '']],
    ['old', '', ['', 'old', ''], ['', '', '']],
    ['aaa', 'aaaa', ['aaa', '', ''], ['aaa', 'a', '']], // prefix and suffix must not overlap
  ])('%j → %j', (a, b, before, after) => {
    expect(splitChange(a, b)).toEqual({ before, after });
  });
});

const conflict: Conflict = {
  id: 7,
  uploadId: 2,
  filename: 'v2.csv',
  createdAt: '',
  recordId: 1,
  current: { id: 1, postId: 1, name: 'same', email: 'old@x.com', body: 'b', version: 3, updatedAt: '' },
  incoming: { postId: 1, name: 'same', email: 'new@x.com', body: 'b' },
  changed: ['email'],
};

describe('ConflictCard', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('highlights only the changed span of changed fields', () => {
    const { container } = render(<ConflictCard c={conflict} onError={() => {}} />);
    expect([...container.querySelectorAll('del')].map((e) => e.textContent)).toEqual(['old']);
    expect([...container.querySelectorAll('ins')].map((e) => e.textContent)).toEqual(['new']);
    expect(container.querySelectorAll('tr.changed')).toHaveLength(1);
    expect(screen.getByText('v2.csv')).toBeTruthy();
  });

  it('sends the choice with the version it was looking at', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'replaced' })));
    vi.stubGlobal('fetch', fetch);
    render(<ConflictCard c={conflict} onError={() => {}} />);
    fireEvent.click(screen.getByText('Use incoming'));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch.mock.calls[0][0]).toBe('/api/conflicts/7/resolve');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ choice: 'replace', version: 3 });
  });

  it('reports a 409 from a concurrent resolution and re-enables the buttons', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Already resolved by another user (kept)' }), { status: 409 })));
    const onError = vi.fn();
    render(<ConflictCard c={conflict} onError={onError} />);
    fireEvent.click(screen.getByText('Keep current'));
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Already resolved by another user (kept)'));
    expect((screen.getByText('Keep current') as HTMLButtonElement).disabled).toBe(false);
  });

  it('explains when the stored record already matches the upload', () => {
    render(<ConflictCard c={{ ...conflict, changed: [], incoming: { ...conflict.incoming, email: 'old@x.com' } }} onError={() => {}} />);
    expect(screen.getByText(/now matches this upload/)).toBeTruthy();
  });
});

describe('Conflicts', () => {
  afterEach(cleanup);
  it('renders nothing when there are no conflicts, and a count otherwise', () => {
    const { container, rerender } = render(<Conflicts items={[]} onError={() => {}} />);
    expect(container.innerHTML).toBe('');
    rerender(<Conflicts items={[conflict, { ...conflict, id: 8 }]} onError={() => {}} />);
    expect(screen.getByText('2')).toBeTruthy();
    expect(screen.getAllByRole('article')).toHaveLength(2);
  });
});
