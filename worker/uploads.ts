/**
 * Chunked/resumable upload helpers (v1.2.63) — pure functions shared
 * by the room DO (storage + streaming) and tests.
 *
 * Why chunked at all: a SQLite-backed Durable Object caps one stored
 * value (key + value) at 2 MB, and a Worker isolate has 128 MB of
 * memory, so a 50 MB video can never travel or rest as one value.
 * Files are stored as 1 MiB binary chunks under att:<ref>:<i> — the
 * same key family legacy dataUrl attachments already use, so
 * delete/prune/clear-history keep working. See docs/UPLOADS.md.
 */
import { UPLOAD_CHUNK_BYTES } from '../src/utils/file-types.ts';

export { UPLOAD_CHUNK_BYTES };
/** Open uploads die after this long without completing (quota freed). */
export const UPLOAD_TTL_MS = 24 * 3600_000;
/** A completed upload must be posted within this window. */
export const UPLOAD_READY_TTL_MS = 24 * 3600_000;
/** Per-account storage quota (all cloud chats together). The Free
 *  plan gives the whole account 5 GB of DO storage and one room DO
 *  1 GB, so one account may hold at most 1 GB of attachments and
 *  upload at most 500 MB per day. */
export const QUOTA_TOTAL_BYTES = 1024 * 1024 * 1024;
export const QUOTA_DAILY_BYTES = 500 * 1024 * 1024;
/** Upload starts per account per hour (chunk writes are separate). */
export const UPLOAD_INIT_PER_HOUR = 60;
/** Chunk writes per account per minute inside one room DO. */
export const CHUNK_WRITES_PER_MIN = 900;

export function chunkCount(size: number, chunkSize = UPLOAD_CHUNK_BYTES): number {
  return Math.max(1, Math.ceil(size / chunkSize));
}
export function expectedChunkBytes(size: number, index: number, chunkSize = UPLOAD_CHUNK_BYTES): number {
  const start = index * chunkSize;
  return Math.max(0, Math.min(chunkSize, size - start));
}

export interface ByteRange { start: number; end: number } // inclusive

/** Parse one HTTP Range header against a known size.
 *  Returns 'full' (no/invalid-ignored range), 'unsatisfiable' (416),
 *  or the inclusive byte range. Multi-range is answered with the
 *  first range only — media players never need multipart here. */
export function parseRange(header: string | null, size: number): ByteRange | 'full' | 'unsatisfiable' {
  if (!header || size <= 0) return 'full';
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim().split(',')[0].trim());
  if (!m) return 'full';
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return 'full';
  if (rawStart === '') {
    // Suffix range: last N bytes.
    const n = Number(rawEnd);
    if (!Number.isFinite(n) || n <= 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isFinite(start) || start >= size) return 'unsatisfiable';
  const end = rawEnd === '' ? size - 1 : Math.min(size - 1, Number(rawEnd));
  if (!Number.isFinite(end) || end < start) return 'unsatisfiable';
  return { start, end };
}

export async function sha256Hex(data: Uint8Array | ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Manifest checksum: sha256 over the concatenated per-chunk sha256
 *  hex strings. WebCrypto has no incremental hash, and buffering a
 *  whole 50 MB file in the DO to hash it would waste the 128 MB
 *  isolate budget; per-chunk hashes are computed as chunks land and
 *  the manifest binds them in order. */
export async function manifestHash(chunkHashes: string[]): Promise<string> {
  return sha256Hex(new TextEncoder().encode(chunkHashes.join('')));
}

export interface UploadRecord {
  id: string;
  ref: string;
  owner: string;
  name: string;
  size: number;
  type: string;
  chunkSize: number;
  chunks: number;
  received: boolean[];
  chunkHashes: (string | null)[];
  state: 'open' | 'ready' | 'posted';
  poster?: string;
  durationSec?: number;
  sha256?: string;
  createdAt: number;
  expiresAt: number;
}

export function receivedBytes(rec: Pick<UploadRecord, 'size' | 'chunkSize' | 'received'>): number {
  let total = 0;
  rec.received.forEach((got, i) => {
    if (got) total += expectedChunkBytes(rec.size, i, rec.chunkSize);
  });
  return total;
}
