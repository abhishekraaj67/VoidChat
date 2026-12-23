/**
 * Delivery/read receipt model (v1.2.60, WhatsApp-style ticks).
 *
 * Semantics (also in the in-app Update Log):
 * - clock/pending: still in the sender's outbox, not on the server.
 * - single tick ('sent'): stored on the server.
 * - double tick ('delivered'): EVERY other member's client has
 *   received it (their app fetched/rendered it). In a 1:1 chat that is
 *   simply the other person; in a group/channel it waits for all
 *   current members. Message info lists who has/hasn't got it yet.
 * - blue double tick ('read'): EVERY other member has opened the chat
 *   with the message visible. Message info shows the read-by list
 *   with times, so a group sender can see partial progress.
 * - Saved Messages has no other member: single tick only, never blue.
 * - Read-receipt privacy is reciprocal (WhatsApp rule): with receipts
 *   off you neither send read receipts nor see blue ticks on your own
 *   messages. Delivered (grey double) still works both ways.
 *
 * Receipts are keyed by lowercase verified username with a server
 * timestamp: { delivered: {user: at}, read: {user: at} }. Read implies
 * delivered. The server is the source of truth for stored (cloud)
 * chats; encrypted ad-hoc rooms keep their pairwise ack payloads and
 * reuse computeTickStatus with participant ids.
 */

export interface ReceiptMap {
  delivered: Record<string, number>;
  read: Record<string, number>;
}

export type TickStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'partial' | 'failed';

export const MAX_RECEIPT_MEMBERS = 1000;

function isRec(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeSide(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRec(raw)) return out;
  for (const [user, at] of Object.entries(raw).slice(0, MAX_RECEIPT_MEMBERS)) {
    const name = user.toLowerCase().slice(0, 60);
    if (!name || typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
    out[name] = at;
  }
  return out;
}

/** Validate receipts from the wire/storage; read implies delivered. */
export function sanitizeReceipts(raw: unknown): ReceiptMap {
  if (!isRec(raw)) return { delivered: {}, read: {} };
  const delivered = sanitizeSide(raw.delivered);
  const read = sanitizeSide(raw.read);
  for (const [user, at] of Object.entries(read)) {
    if (delivered[user] === undefined || at < delivered[user]) delivered[user] = at;
  }
  return { delivered, read };
}

export function emptyReceipts(): ReceiptMap {
  return { delivered: {}, read: {} };
}

/**
 * Merge a receipt update into a message's receipts. Monotonic: the
 * first timestamp for a user wins, a read also stamps delivered, and
 * nothing is ever removed (a stale frame cannot un-blue a tick).
 * Returns the merged map and whether anything changed.
 */
export function mergeReceipts(
  current: ReceiptMap | undefined,
  update: { delivered?: Record<string, number>; read?: Record<string, number> },
): { receipts: ReceiptMap; changed: boolean } {
  const base = sanitizeReceipts(current);
  const delivered = { ...base.delivered };
  const read = { ...base.read };
  let changed = false;
  const stamp = (side: Record<string, number>, user: string, at: number) => {
    const name = user.toLowerCase();
    if (!name || !Number.isFinite(at) || at <= 0) return;
    if (side[name] === undefined) { side[name] = at; changed = true; }
  };
  for (const [user, at] of Object.entries(update.delivered || {})) stamp(delivered, user, at);
  for (const [user, at] of Object.entries(update.read || {})) {
    stamp(read, user, at);
    stamp(delivered, user, at);
  }
  return { receipts: { delivered, read }, changed };
}

/**
 * Tick for one own message. `others` = every other member (usernames
 * for stored chats, participant ids for encrypted rooms). `base` is
 * the local send state before receipts are considered.
 */
export function computeTickStatus(opts: {
  base: TickStatus;
  others: string[];
  receipts?: ReceiptMap;
  /** Reciprocal privacy: my receipts off => never show blue. */
  readReceiptsOn: boolean;
}): TickStatus {
  const { base, readReceiptsOn } = opts;
  if (base === 'sending' || base === 'failed' || base === 'partial') return base;
  const others = [...new Set(opts.others.map((u) => u.toLowerCase()).filter(Boolean))];
  if (others.length === 0) return 'sent';
  const receipts = sanitizeReceipts(opts.receipts);
  if (readReceiptsOn && others.every((u) => receipts.read[u] !== undefined)) return 'read';
  if (others.every((u) => receipts.delivered[u] !== undefined || receipts.read[u] !== undefined)) {
    return 'delivered';
  }
  return 'sent';
}

export interface ReceiptInfoRow {
  user: string;
  deliveredAt?: number;
  readAt?: number;
}

/** Per-member rows for Message info, read first then delivered. */
export function receiptInfoRows(others: string[], receipts?: ReceiptMap): ReceiptInfoRow[] {
  const clean = sanitizeReceipts(receipts);
  const names = [...new Set(others.map((u) => u.toLowerCase()).filter(Boolean))];
  // Anyone in the receipts but no longer a member still shows (they
  // did receive/read it); members with nothing show as waiting.
  for (const user of [...Object.keys(clean.read), ...Object.keys(clean.delivered)]) {
    if (!names.includes(user)) names.push(user);
  }
  return names
    .map((user) => ({ user, deliveredAt: clean.delivered[user], readAt: clean.read[user] }))
    .sort((a, b) =>
      (b.readAt ?? 0) - (a.readAt ?? 0) ||
      (b.deliveredAt ?? 0) - (a.deliveredAt ?? 0) ||
      a.user.localeCompare(b.user));
}
