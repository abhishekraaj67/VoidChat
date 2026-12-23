/**
 * Resumable chunked upload client (v1.2.63).
 *
 * Flow: init (server says which 1 MiB chunks it already holds) ->
 * send only the missing chunks, each with its sha256, retrying
 * network/5xx failures with backoff -> complete (server verifies
 * the manifest checksum + signature). Pause/cancel are checked
 * between chunks; a paused or failed upload keeps its uploadId, so
 * resuming never restarts from zero — the server reports the chunks
 * it holds and only the rest travel again.
 */
import { uploadFetch, ApiError } from '../services/api.ts';
import { normalizeRoomCode } from './room-code.ts';
import { UPLOAD_CHUNK_BYTES } from './file-types.ts';

export interface UploadControl {
  paused: boolean;
  cancelled: boolean;
}
export interface UploadProgress {
  sentBytes: number;
  totalBytes: number;
  state: 'uploading' | 'paused' | 'failed';
}
export interface UploadResult {
  uploadId: string;
  sha256: string;
  ref: string;
}

type FetchFn = typeof uploadFetch;

async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function newUploadId(): string {
  const uuid = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : [...crypto.getRandomValues(new Uint8Array(16))]
      .map((x) => x.toString(16).padStart(2, '0')).join('');
  return `up-${uuid}`;
}

/** Remember an in-progress upload so re-picking the same file after
 *  a reload resumes it instead of starting a second copy. Keyed by
 *  room + name + size + lastModified; value is only the uploadId. */
export function uploadResumeKey(roomCode: string, file: { name: string; size: number; lastModified?: number }): string {
  return `voidchat-upload:${normalizeRoomCode(roomCode)}:${file.name}:${file.size}:${file.lastModified || 0}`;
}
export function recallUploadId(roomCode: string, file: { name: string; size: number; lastModified?: number }): string | null {
  try {
    const v = localStorage.getItem(uploadResumeKey(roomCode, file));
    return v && /^[A-Za-z0-9_-]{8,80}$/.test(v) ? v : null;
  } catch { return null; }
}
export function rememberUploadId(roomCode: string, file: { name: string; size: number; lastModified?: number }, uploadId: string): void {
  try { localStorage.setItem(uploadResumeKey(roomCode, file), uploadId); } catch { /* private mode */ }
}
export function forgetUploadId(roomCode: string, file: { name: string; size: number; lastModified?: number }): void {
  try { localStorage.removeItem(uploadResumeKey(roomCode, file)); } catch { /* ignore */ }
}

export class UploadPaused extends Error {
  constructor() { super('Upload paused'); this.name = 'UploadPaused'; }
}
export class UploadCancelled extends Error {
  constructor() { super('Upload cancelled'); this.name = 'UploadCancelled'; }
}

export async function uploadFileResumable(opts: {
  roomCode: string;
  blob: Blob;
  name: string;
  type: string;
  uploadId: string;
  poster?: string;
  durationSec?: number;
  control: UploadControl;
  onProgress?: (p: UploadProgress) => void;
  fetchFn?: FetchFn;
  sleepFn?: (ms: number) => Promise<void>;
  maxChunkRetries?: number;
}): Promise<UploadResult> {
  const fetchFn = opts.fetchFn || uploadFetch;
  const sleepFn = opts.sleepFn || sleep;
  const room = normalizeRoomCode(opts.roomCode);
  const total = opts.blob.size;
  const head = new Uint8Array(await opts.blob.slice(0, 4096).arrayBuffer());
  const init = await fetchFn(`/api/rooms/${room}/upload-init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadId: opts.uploadId, name: opts.name, size: total, type: opts.type,
      headBase64: bytesToBase64(head), poster: opts.poster, durationSec: opts.durationSec,
    }),
  });
  const chunkSize = typeof init.chunkSize === 'number' ? init.chunkSize : UPLOAD_CHUNK_BYTES;
  const chunks = typeof init.chunks === 'number' ? init.chunks : Math.ceil(total / chunkSize);
  const received = Array.isArray(init.received)
    ? init.received.map((v) => v === true) : Array.from({ length: chunks }, () => false);
  const chunkBytes = (i: number) => Math.min(chunkSize, total - i * chunkSize);
  let sentBytes = received.reduce((n, got, i) => n + (got ? chunkBytes(i) : 0), 0);
  const report = (state: UploadProgress['state']) =>
    opts.onProgress?.({ sentBytes, totalBytes: total, state });
  report('uploading');

  // Hashes for chunks the server already holds are unknown locally;
  // the manifest is verified server-side from its stored hashes, and
  // the client manifest below only covers chunks sent this session.
  // Complete therefore sends no claimed hash when resuming.
  const sentHashes = new Map<number, string>();
  const resumed = received.some(Boolean);

  for (let i = 0; i < chunks; i += 1) {
    if (received[i]) continue;
    if (opts.control.cancelled) throw new UploadCancelled();
    if (opts.control.paused) { report('paused'); throw new UploadPaused(); }
    const slice = opts.blob.slice(i * chunkSize, i * chunkSize + chunkBytes(i));
    const buf = await slice.arrayBuffer();
    const hash = await sha256Hex(buf);
    sentHashes.set(i, hash);
    let attempt = 0;
    for (;;) {
      try {
        await fetchFn(`/api/rooms/${room}/upload-chunk?uploadId=${encodeURIComponent(opts.uploadId)}&index=${i}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': hash },
          body: buf,
        });
        break;
      } catch (err) {
        attempt += 1;
        const status = err instanceof ApiError ? err.status : undefined;
        const retryable = status === undefined || status >= 500 || status === 429;
        if (!retryable || attempt > (opts.maxChunkRetries ?? 5)) {
          report('failed');
          throw err;
        }
        if (opts.control.cancelled) throw new UploadCancelled();
        await sleepFn(Math.min(8000, 500 * 2 ** attempt));
        if (opts.control.paused) { report('paused'); throw new UploadPaused(); }
      }
    }
    sentBytes += chunkBytes(i);
    report('uploading');
  }

  let claimed: string | undefined;
  if (!resumed && sentHashes.size === chunks) {
    const ordered = Array.from({ length: chunks }, (_, i) => sentHashes.get(i) || '');
    claimed = await sha256Hex(new TextEncoder().encode(ordered.join('')));
  }
  const done = await fetchFn(`/api/rooms/${room}/upload-complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId: opts.uploadId, sha256: claimed }),
  });
  const att = (done.attachment && typeof done.attachment === 'object')
    ? done.attachment as Record<string, unknown> : {};
  return {
    uploadId: opts.uploadId,
    sha256: typeof done.sha256 === 'string' ? done.sha256 : '',
    ref: typeof att.ref === 'string' ? att.ref : '',
  };
}

export async function abortUpload(roomCode: string, uploadId: string): Promise<void> {
  await uploadFetch(`/api/rooms/${normalizeRoomCode(roomCode)}/upload-abort`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId }),
  }).catch(() => undefined);
}
