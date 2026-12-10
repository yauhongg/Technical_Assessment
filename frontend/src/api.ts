export interface RecordData {
  postId: number;
  name: string;
  email: string;
  body: string;
}
export interface Rec extends RecordData {
  id: number;
  version: number;
  updatedAt: string;
}
export interface Page {
  items: Rec[];
  total: number;
  page: number;
  pageSize: number;
}
export interface Conflict {
  id: number;
  uploadId: number;
  filename: string;
  createdAt: string;
  recordId: number;
  current: Rec;
  incoming: RecordData;
  changed: (keyof RecordData)[];
}
export interface UploadSummary {
  uploadId: number;
  filename: string;
  totalRows: number;
  inserted: number;
  unchanged: number;
  conflicts: number;
  alreadyPending: number;
  invalidCount: number;
  invalid?: { line: number; errors: string[] }[];
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public body: any) {
    super(message);
  }
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? `Request failed (${res.status})`, body);
  return body;
}

export const getRecords = (page: number, pageSize: number, q: string, signal?: AbortSignal) =>
  fetch(`/api/records?${new URLSearchParams({ page: String(page), pageSize: String(pageSize), q })}`, { signal }).then(json<Page>);

export const updateRecord = (id: number, data: RecordData & { version: number }) =>
  fetch(`/api/records/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }).then(json<Rec>);

export const getConflicts = () => fetch('/api/conflicts').then(json<Conflict[]>);

export const resolveConflict = (id: number, choice: 'keep' | 'replace', version: number) =>
  fetch(`/api/conflicts/${id}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ choice, version }),
  }).then(json<{ status: string; record: Rec }>);

/** XHR rather than fetch: fetch has no upload-progress events. */
export function uploadCsv(file: File, onProgress: (pct: number) => void): Promise<UploadSummary> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let body: any = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new ApiError(xhr.status, body.error ?? `Upload failed (${xhr.status})`, body));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Network error during upload', {}));
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}
