/**
 * Scheduled-message queue model (pure logic, unit-tested).
 * Items carry a stable id (threaded through as the messageId so a
 * retry/crash/multi-tab fire dedupes server-side instead of posting
 * twice), the owning account (a queue surviving a session end must
 * never send as the next account), and claim state (only the tab that
 * claims an item sends it).
 */

export interface SchedItem {
  id: string;
  text: string;
  at: number;
  owner: string;
  attempts: number;
  state: 'pending' | 'sending';
  claimedAt?: number;
}

export const CLAIM_STALE_MS = 60_000;

export function newSchedId(): string {
  try {
    return `sched-${crypto.randomUUID()}`;
  } catch {
    return `sched-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }
}

/**
 * Validate + migrate stored items. Legacy {text, at} items get an id
 * and the current owner assigned once; malformed items and items owned
 * by a different account are dropped. Returns the cleaned queue and
 * whether it differs from what was stored (caller writes it back).
 */
export function normalizeQueue(
  raw: unknown,
  owner: string,
): { queue: SchedItem[]; changed: boolean } {
  if (!Array.isArray(raw)) return { queue: [], changed: raw !== null && raw !== undefined };
  let changed = false;
  const queue: SchedItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') { changed = true; continue; }
    const e = entry as Record<string, unknown>;
    const text = typeof e.text === 'string' ? e.text : '';
    const at = typeof e.at === 'number' && Number.isFinite(e.at) ? e.at : NaN;
    if (!text || !Number.isFinite(at)) { changed = true; continue; }
    const itemOwner = typeof e.owner === 'string' && e.owner ? e.owner : owner;
    if (itemOwner !== owner) { changed = true; continue; }
    const id = typeof e.id === 'string' && e.id ? e.id : newSchedId();
    if (seen.has(id)) { changed = true; continue; }
    seen.add(id);
    const item: SchedItem = {
      id,
      text,
      at,
      owner: itemOwner,
      attempts: typeof e.attempts === 'number' && Number.isFinite(e.attempts) ? Math.max(0, Math.floor(e.attempts)) : 0,
      state: e.state === 'sending' ? 'sending' : 'pending',
      ...(typeof e.claimedAt === 'number' && Number.isFinite(e.claimedAt) ? { claimedAt: e.claimedAt } : {}),
    };
    if (JSON.stringify(item) !== JSON.stringify(entry)) changed = true;
    queue.push(item);
  }
  if (queue.length !== raw.length) changed = true;
  return { queue, changed };
}

/** True when another tab holds a fresh claim on this item. */
export function isClaimedByOther(item: SchedItem, now: number): boolean {
  return item.state === 'sending' && typeof item.claimedAt === 'number' && now - item.claimedAt < CLAIM_STALE_MS;
}

/** Retry delay after a failed send: 30s, 2m, then 5m cap. */
export function retryDelayMs(attempts: number): number {
  if (attempts <= 1) return 30_000;
  if (attempts === 2) return 120_000;
  return 300_000;
}
