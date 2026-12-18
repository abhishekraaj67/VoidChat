import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  recordInboxPreview, loadInboxPreviews, clearInboxPreview,
  clearInboxUnread, inboxStorageKey, inboxEntryKey,
} from '../src/utils/inbox-preview.ts';
import { purgeUserStorage } from '../src/utils/storage.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');
const me = { id: 'me-1', name: 'Abhishek' };
const T = 1_700_000_000_000;
const msg = (over: Record<string, unknown> = {}) => ({
  id: 'm1', senderId: 'other-1', senderName: 'Ravi',
  text: 'hello there', timestamp: T, ...over,
});

let store: Map<string, string>;
beforeEach(() => {
  store = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };
  (globalThis as Record<string, unknown>).sessionStorage = (globalThis as Record<string, unknown>).localStorage;
  (globalThis as Record<string, unknown>).window = { dispatchEvent: () => true };
});

describe('v1.2.26 per-entry inbox keys', () => {
  it('recording one chat never rewrites another chat (cross-tab lost-update gone)', () => {
    recordInboxPreview('Abhishek', 'personal:ravi', msg(), me, { showSender: false, unread: 'count' });
    // Another tab records a different chat after our tab loaded.
    recordInboxPreview('Abhishek', 'group:g1', msg({ id: 'g1m', text: 'group hi' }), me, { showSender: true, unread: 'count' });
    const groupRaw = store.get(inboxEntryKey('Abhishek', 'group:g1'));
    // Our tab records again — the group entry must be byte-identical.
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm2', text: 'again', timestamp: T + 1000 }), me, { showSender: false, unread: 'count' });
    expect(store.get(inboxEntryKey('Abhishek', 'group:g1'))).toBe(groupRaw);
    const map = loadInboxPreviews('Abhishek');
    expect(map['personal:ravi']).toMatchObject({ text: 'again', unread: 2 });
    expect(map['group:g1']).toMatchObject({ text: 'Ravi: group hi', unread: 1 });
    // No whole-map key is written any more.
    expect(store.has(inboxStorageKey('Abhishek'))).toBe(false);
  });

  it('legacy whole-map previews still show, newer wins, and scrub on write', () => {
    store.set(inboxStorageKey('Abhishek'), JSON.stringify({
      'personal:ravi': { text: 'legacy ravi', time: T, lastId: 'old1', unread: 3 },
      'group:g1': { text: 'Ravi: legacy group', time: T + 5000, lastId: 'old2', unread: 1 },
    }));
    // Per-entry older than legacy group entry: legacy (newer) wins.
    store.set(inboxEntryKey('Abhishek', 'group:g1'),
      JSON.stringify({ text: 'Ravi: stale entry', time: T, lastId: 'old0', unread: 0 }));
    let map = loadInboxPreviews('Abhishek');
    expect(map['personal:ravi']).toMatchObject({ text: 'legacy ravi', unread: 3 });
    expect(map['group:g1']).toMatchObject({ text: 'Ravi: legacy group', unread: 1 });
    // Writing ravi migrates it out of the legacy map; group stays legacy.
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm9', text: 'fresh', timestamp: T + 9000 }), me, { showSender: false, unread: 'preserve' });
    const legacy = JSON.parse(store.get(inboxStorageKey('Abhishek')) || '{}');
    expect(legacy['personal:ravi']).toBeUndefined();
    expect(legacy['group:g1']).toBeDefined();
    map = loadInboxPreviews('Abhishek');
    expect(map['personal:ravi']).toMatchObject({ text: 'fresh', unread: 3 });
  });

  it('clearing a legacy-only chat removes it for good (no resurrection)', () => {
    store.set(inboxStorageKey('Abhishek'), JSON.stringify({
      'personal:ravi': { text: 'legacy ravi', time: T, lastId: 'old1', unread: 2 },
    }));
    expect(clearInboxPreview('Abhishek', 'personal:ravi')).toBe(true);
    expect(loadInboxPreviews('Abhishek')['personal:ravi']).toBeUndefined();
    // Legacy key removed once empty.
    expect(store.has(inboxStorageKey('Abhishek'))).toBe(false);
    expect(clearInboxPreview('Abhishek', 'personal:ravi')).toBe(false);
  });

  it('clear-unread migrates a legacy entry and keeps the preview', () => {
    store.set(inboxStorageKey('Abhishek'), JSON.stringify({
      'personal:ravi': { text: 'legacy ravi', time: T, lastId: 'old1', unread: 4 },
    }));
    expect(clearInboxUnread('Abhishek', 'personal:ravi')).toBe(true);
    expect(loadInboxPreviews('Abhishek')['personal:ravi']).toMatchObject({ text: 'legacy ravi', unread: 0 });
    expect(store.has(inboxStorageKey('Abhishek'))).toBe(false);
  });

  it('corrupt per-entry JSON is skipped, other chats survive', () => {
    recordInboxPreview('Abhishek', 'personal:ravi', msg(), me, { showSender: false, unread: 'clear' });
    store.set(inboxEntryKey('Abhishek', 'group:bad'), 'not json{');
    store.set(inboxEntryKey('Abhishek', 'group:shape'), JSON.stringify({ text: 42 }));
    const map = loadInboxPreviews('Abhishek');
    expect(map['personal:ravi']).toBeDefined();
    expect(map['group:bad']).toBeUndefined();
    expect(map['group:shape']).toBeUndefined();
  });

  it('entry keys with special chars round-trip and stay per-account', () => {
    recordInboxPreview('Abhishek', 'personal:weird/name?x', msg(), me, { showSender: false, unread: 'clear' });
    expect(loadInboxPreviews('Abhishek')['personal:weird/name?x']).toBeDefined();
    expect(loadInboxPreviews('someone-else')).toEqual({});
  });

  it('cap prunes oldest per-entry keys beyond 200', () => {
    for (let i = 0; i < 205; i += 1) {
      recordInboxPreview('Abhishek', `group:g${i}`, msg({ id: `m${i}`, timestamp: T + i * 1000 }), me, { showSender: true, unread: 'clear' });
    }
    const map = loadInboxPreviews('Abhishek');
    expect(Object.keys(map).length).toBe(200);
    expect(map['group:g204']).toBeDefined();
    expect(map['group:g0']).toBeUndefined();
  });

  it('logout purge removes per-entry keys (prefix still matches)', () => {
    recordInboxPreview('Abhishek', 'personal:ravi', msg(), me, { showSender: false, unread: 'clear' });
    store.set('voidchat-theme', 'dark');
    purgeUserStorage();
    expect([...store.keys()].filter((k) => k.startsWith('voidchat-inbox-'))).toEqual([]);
    expect(store.get('voidchat-theme')).toBe('dark');
  });

  it('source guard: no whole-map save path remains', () => {
    const src = read('src/utils/inbox-preview.ts');
    expect(src).not.toContain('saveInboxPreviews');
    expect(src).toContain('inboxEntryKey');
    expect(read('src/utils/storage.ts')).toContain('safeKeys');
  });
});
