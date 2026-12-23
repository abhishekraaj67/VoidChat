/**
 * Storage access that never throws. Browsers throw on localStorage /
 * sessionStorage in private mode, with site-data blocked, or on quota —
 * an unguarded boot-path read white-screened the app before login could
 * render, and an unguarded write after a successful login surfaced as a
 * raw SecurityError with the session already set server-side.
 */

export type StoreKind = 'local' | 'session';

function store(kind: StoreKind): Storage | null {
  try {
    return kind === 'local' ? localStorage : sessionStorage;
  } catch {
    return null;
  }
}

export function safeGet(kind: StoreKind, key: string): string | null {
  try {
    return store(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** Returns false when the write did not land (quota/blocked). */
export function safeSet(kind: StoreKind, key: string, value: string): boolean {
  try {
    const s = store(kind);
    if (!s) return false;
    s.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** All keys with the given prefix; [] when storage is unavailable. */
export function safeKeys(kind: StoreKind, prefix: string): string[] {
  const s = store(kind);
  if (!s) return [];
  const out: string[] = [];
  try {
    for (let i = 0; i < s.length; i += 1) {
      const k = s.key(i);
      if (k && k.startsWith(prefix)) out.push(k);
    }
  } catch { /* storage unavailable mid-scan */ }
  return out;
}

export function safeRemove(kind: StoreKind, key: string): void {
  try {
    store(kind)?.removeItem(key);
  } catch { /* already gone / unavailable */ }
}

// Everything that belongs to an account, not the device. Theme/accent/
// call-sound are device prefs and intentionally survive.
const USER_PREFIXES = [
  'voidchat-draft:',
  'voidchat-scheduled',
  'voidchat-outbox',
  'voidchat-secure:',
  'voidchat-muted-',
  'voidchat-list-',
  'voidchat-emoji-status-',
  'voidchat-inbox-',
  'voidchat-opened-personal-',
  'voidchat-folder-',
  'voidchat-custom-folders-',
  'voidchat-hidden-chats-',
];
const USER_KEYS = ['voidchat-token', 'voidchat-user', 'voidchat-pending-invite'];

/**
 * Shared-browser safety: every exit path (logout, 401 session expiry,
 * terminate-all-sessions) must run this, or drafts/scheduled messages/
 * mute state/pending invite leak to the next account on this browser —
 * a surviving scheduled message would even send as the next account.
 */
export function purgeUserStorage(): void {
  for (const kind of ['local', 'session'] as const) {
    const s = store(kind);
    if (!s) continue;
    try {
      for (let i = s.length - 1; i >= 0; i -= 1) {
        const k = s.key(i);
        if (k && (USER_KEYS.includes(k) || USER_PREFIXES.some((p) => k.startsWith(p)))) {
          try { s.removeItem(k); } catch { /* keep purging the rest */ }
        }
      }
    } catch { /* storage unavailable */ }
  }
}

export interface ListState { pinned: string[]; archived: string[]; muted: string[] }

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** Corrupt/wrong-shape stored JSON must never crash the chat list. */
export function parseListState(raw: string | null): ListState {
  try {
    const parsed = JSON.parse(raw || '{}') as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { pinned: [], archived: [], muted: [] };
    }
    return {
      pinned: stringList(parsed.pinned),
      archived: stringList(parsed.archived),
      muted: stringList(parsed.muted),
    };
  } catch {
    return { pinned: [], archived: [], muted: [] };
  }
}
