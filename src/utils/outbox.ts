/**
 * Offline outbox model (v1.2.60, pure logic, unit-tested).
 *
 * A stored-chat send that fails (network down, timeout, 5xx) is kept
 * here instead of dying as a red bubble: the message stays visible
 * with a clock, and the queue retries automatically when the network
 * returns (online event / socket reconnect / backoff timer). Every
 * item carries the client message id it was first sent with, and the
 * server /post dedupes on sender+messageId, so a retry after a lost
 * response can never post twice.
 *
 * Items are owner-bound (a queue surviving logout must never send as
 * the next account — purgeUserStorage also drops the key) and room-
 * bound. Attachments ride along as data URLs; the queue is capped so
 * a long offline stretch with 3 MB files cannot blow localStorage —
 * past the cap the oldest item is refused loudly by the caller, never
 * silently dropped.
 */

export interface OutboxAttachment {
  name: string;
  size: number;
  type: string;
  dataUrl: string;
}

export interface OutboxItem {
  /** Client message id = idempotency key (server dedupes on it). */
  id: string;
  roomCode: string;
  owner: string;
  text: string;
  attachment?: OutboxAttachment;
  isVoiceNote?: boolean;
  voiceDurationSec?: number;
  replyToId?: string;
  /** Quote snapshot so the pending bubble keeps its reply preview. */
  replyTo?: { id: string; messageId?: string; senderName: string; snippet?: string; isFile?: boolean; fileName?: string };
  /** Original send time; bubble keeps its place in the timeline. */
  timestamp: number;
  attempts: number;
  /** 'failed' = permanent refusal (4xx) or attempts exhausted: the
      bubble shows Retry and auto-retry stops. */
  state: 'pending' | 'failed';
  nextRetryAt: number;
}

export const MAX_OUTBOX_ITEMS = 50;
/** Auto-retry budget before the bubble flips to failed+Retry. */
export const MAX_OUTBOX_ATTEMPTS = 8;

/** Backoff after attempt n (1-based): 2s, 5s, 15s, 30s, then 60s cap. */
export function outboxRetryDelayMs(attempts: number): number {
  if (attempts <= 1) return 2_000;
  if (attempts === 2) return 5_000;
  if (attempts === 3) return 15_000;
  if (attempts === 4) return 30_000;
  return 60_000;
}

/** Network/5xx failures retry; a 4xx refusal will never succeed. */
export function isRetryableSendError(status: number | undefined): boolean {
  if (status === undefined) return true; // network error / timeout
  return status === 408 || status === 429 || status >= 500;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeAttachment(raw: unknown): OutboxAttachment | undefined {
  if (!isRec(raw)) return undefined;
  const { name, size, type, dataUrl } = raw;
  if (typeof name !== 'string' || typeof type !== 'string' || typeof dataUrl !== 'string') return undefined;
  if (!dataUrl.startsWith('data:') || dataUrl.length > 4_500_000) return undefined;
  return {
    name: name.slice(0, 180),
    size: typeof size === 'number' && Number.isFinite(size) ? size : 0,
    type: type.slice(0, 80),
    dataUrl,
  };
}

/**
 * Validate stored items. Malformed items and items owned by a
 * different account are dropped; duplicate ids keep the first copy.
 */
export function normalizeOutbox(raw: unknown, owner: string): { items: OutboxItem[]; changed: boolean } {
  if (!Array.isArray(raw)) return { items: [], changed: raw !== null && raw !== undefined };
  let changed = false;
  const items: OutboxItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRec(entry)) { changed = true; continue; }
    const id = typeof entry.id === 'string' ? entry.id : '';
    const roomCode = typeof entry.roomCode === 'string' ? entry.roomCode : '';
    const itemOwner = typeof entry.owner === 'string' ? entry.owner : '';
    const text = typeof entry.text === 'string' ? entry.text.slice(0, 2000) : '';
    const attachment = sanitizeAttachment(entry.attachment);
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(id) || !roomCode || itemOwner !== owner || (!text && !attachment)) {
      changed = true;
      continue;
    }
    if (seen.has(id)) { changed = true; continue; }
    seen.add(id);
    const item: OutboxItem = {
      id,
      roomCode: roomCode.slice(0, 32),
      owner: itemOwner,
      text,
      ...(attachment ? { attachment } : {}),
      ...(entry.isVoiceNote === true ? { isVoiceNote: true } : {}),
      ...(typeof entry.voiceDurationSec === 'number' && Number.isFinite(entry.voiceDurationSec)
        ? { voiceDurationSec: entry.voiceDurationSec } : {}),
      ...(typeof entry.replyToId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(entry.replyToId)
        ? { replyToId: entry.replyToId } : {}),
      ...(isRec(entry.replyTo) && typeof entry.replyTo.id === 'string' && typeof entry.replyTo.senderName === 'string'
        ? { replyTo: {
            id: entry.replyTo.id.slice(0, 120),
            ...(typeof entry.replyTo.messageId === 'string' ? { messageId: entry.replyTo.messageId.slice(0, 120) } : {}),
            senderName: entry.replyTo.senderName.slice(0, 60),
            ...(typeof entry.replyTo.snippet === 'string' ? { snippet: entry.replyTo.snippet.slice(0, 200) } : {}),
            ...(entry.replyTo.isFile === true ? { isFile: true } : {}),
            ...(typeof entry.replyTo.fileName === 'string' ? { fileName: entry.replyTo.fileName.slice(0, 180) } : {}),
          } } : {}),
      timestamp: typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now(),
      attempts: typeof entry.attempts === 'number' && Number.isFinite(entry.attempts)
        ? Math.max(0, Math.floor(entry.attempts)) : 0,
      state: entry.state === 'failed' ? 'failed' : 'pending',
      nextRetryAt: typeof entry.nextRetryAt === 'number' && Number.isFinite(entry.nextRetryAt)
        ? entry.nextRetryAt : 0,
    };
    if (JSON.stringify(item) !== JSON.stringify(entry)) changed = true;
    items.push(item);
  }
  if (items.length !== raw.length) changed = true;
  return { items: items.slice(0, MAX_OUTBOX_ITEMS), changed };
}

/** Add or replace by id. Returns null when the queue is full. */
export function enqueueOutbox(items: OutboxItem[], item: OutboxItem): OutboxItem[] | null {
  const rest = items.filter((i) => i.id !== item.id);
  if (rest.length >= MAX_OUTBOX_ITEMS) return null;
  return [...rest, item].sort((a, b) => a.timestamp - b.timestamp);
}

export function removeOutbox(items: OutboxItem[], id: string): OutboxItem[] {
  return items.filter((i) => i.id !== id);
}

/** Record a failed attempt; exhausted/permanent => state 'failed'. */
export function failOutboxItem(item: OutboxItem, now: number, retryable: boolean): OutboxItem {
  const attempts = item.attempts + 1;
  if (!retryable || attempts >= MAX_OUTBOX_ATTEMPTS) {
    return { ...item, attempts, state: 'failed', nextRetryAt: 0 };
  }
  return { ...item, attempts, state: 'pending', nextRetryAt: now + outboxRetryDelayMs(attempts) };
}

/** Manual Retry button: fresh budget, due immediately. */
export function rearmOutboxItem(item: OutboxItem): OutboxItem {
  return { ...item, attempts: 0, state: 'pending', nextRetryAt: 0 };
}

/** Items due for an auto-retry in this room, oldest first. */
export function dueOutboxItems(items: OutboxItem[], roomCode: string, now: number): OutboxItem[] {
  return items
    .filter((i) => i.roomCode === roomCode && i.state === 'pending' && i.nextRetryAt <= now)
    .sort((a, b) => a.timestamp - b.timestamp);
}
