/**
 * Encrypted-at-rest local storage for scheduled messages.
 * AES-256-GCM with a non-extractable device key kept in IndexedDB —
 * plaintext never sits in localStorage. Ciphertext is AAD-bound to its
 * storage key so entries cannot be swapped between rooms.
 * NOTE: the device key survives logout/account switch on a shared
 * browser; callers must clear entries on logout.
 */

const DB_NAME = 'voidchat-secure';
const STORE = 'keys';
const KEY_ID = 'scheduled-key';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

async function loadOrCreateKey(): Promise<CryptoKey> {
  const db = await openDb();
  try {
    const existing = await new Promise<CryptoKey | undefined>((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).get(KEY_ID);
      req.onsuccess = () => resolve(req.result as CryptoKey | undefined);
      req.onerror = () => reject(req.error);
    });
    if (existing) return existing;
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(key, KEY_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    // Re-read: another tab may have won the race; use the stored key so
    // ciphertext is never written under a key that gets overwritten.
    const stored = await new Promise<CryptoKey | undefined>((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).get(KEY_ID);
      req.onsuccess = () => resolve(req.result as CryptoKey | undefined);
      req.onerror = () => reject(req.error);
    });
    return stored || key;
  } finally {
    db.close();
  }
}

// Memoized: concurrent first calls share one load/create, never two keys.
let deviceKeyPromise: Promise<CryptoKey> | null = null;
function deviceKey(): Promise<CryptoKey> {
  if (!deviceKeyPromise) {
    deviceKeyPromise = loadOrCreateKey().catch((err) => {
      deviceKeyPromise = null;
      throw err;
    });
  }
  return deviceKeyPromise;
}

function b64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let s = '';
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}
function unb64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

export async function secureSet(key: string, value: unknown): Promise<void> {
  const cryptoKey = await deviceKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(key) },
      cryptoKey,
      data
    )
  );
  localStorage.setItem(key, JSON.stringify({ v: 2, iv: b64(iv), data: b64(cipher) }));
}

export type SecureGetResult<T> = { ok: true; value: T | null } | { ok: false; value: null };

/**
 * Distinguishes "nothing stored" (ok, null) from "could not read"
 * (not ok). Callers doing read-modify-write MUST abort on !ok —
 * treating a decrypt/storage error as an empty queue and writing back
 * silently deletes every other pending item.
 */
export async function secureGetResult<T>(key: string): Promise<SecureGetResult<T>> {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return { ok: false, value: null };
  }
  if (!raw) return { ok: true, value: null };
  try {
    const parsed = JSON.parse(raw) as { v?: number; iv?: string; data?: string };
    if ((parsed.v !== 1 && parsed.v !== 2) || !parsed.iv || !parsed.data) return { ok: false, value: null }; // legacy/corrupt: never overwrite blind
    const cryptoKey = await deviceKey();
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: unb64(parsed.iv) as BufferSource,
        // v1 entries predate AAD binding; v2 is bound to the storage key.
        ...(parsed.v === 2 ? { additionalData: new TextEncoder().encode(key) } : {}),
      },
      cryptoKey,
      unb64(parsed.data) as BufferSource
    );
    return { ok: true, value: JSON.parse(new TextDecoder().decode(plain)) as T };
  } catch {
    return { ok: false, value: null };
  }
}

export async function secureGet<T>(key: string): Promise<T | null> {
  const r = await secureGetResult<T>(key);
  return r.ok ? r.value : null;
}
