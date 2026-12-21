import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  loadListState, setListFlag, toggleListFlag, hasListFlag,
  listStorageKey, listEntryKey,
} from '../src/utils/list-state.ts';
import { isEntryMuted, setEntryMuted, foldLegacyMute } from '../src/utils/mute.ts';
import { purgeUserStorage } from '../src/utils/storage.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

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

describe('v1.2.29 per-entry list-state keys', () => {
  it('flagging one chat never rewrites another chat (cross-tab lost-update gone)', () => {
    setListFlag('Abhishek', 'pinned', 'personal:ravi', true);
    // Another tab mutes a different chat after our tab loaded.
    setListFlag('Abhishek', 'muted', 'group:g1', true);
    const groupRaw = store.get(listEntryKey('Abhishek', 'muted', 'group:g1'));
    // Our tab archives a third chat — the group mute key is untouched.
    setListFlag('Abhishek', 'archived', 'channel:c1', true);
    expect(store.get(listEntryKey('Abhishek', 'muted', 'group:g1'))).toBe(groupRaw);
    const state = loadListState('Abhishek');
    expect(state.pinned).toEqual(['personal:ravi']);
    expect(state.muted).toEqual(['group:g1']);
    expect(state.archived).toEqual(['channel:c1']);
    // No whole-map key is written any more.
    expect(store.has(listStorageKey('Abhishek'))).toBe(false);
  });

  it('legacy whole-map flags still show and scrub on write (no resurrection)', () => {
    store.set(listStorageKey('Abhishek'), JSON.stringify({
      pinned: ['personal:ravi'], archived: [], muted: ['group:g1'],
    }));
    let state = loadListState('Abhishek');
    expect(state.pinned).toEqual(['personal:ravi']);
    expect(state.muted).toEqual(['group:g1']);
    // Unpinning a legacy-only flag removes it for good.
    expect(toggleListFlag('Abhishek', 'pinned', 'personal:ravi')).toBe(false);
    state = loadListState('Abhishek');
    expect(state.pinned).toEqual([]);
    expect(state.muted).toEqual(['group:g1']);
    // Unmuting the last legacy flag removes the legacy key entirely.
    setListFlag('Abhishek', 'muted', 'group:g1', false);
    expect(store.has(listStorageKey('Abhishek'))).toBe(false);
    expect(loadListState('Abhishek').muted).toEqual([]);
  });

  it('corrupt legacy JSON and corrupt per-entry values never crash or leak', () => {
    store.set(listStorageKey('Abhishek'), '{"pinned":123}');
    store.set(listEntryKey('Abhishek', 'pinned', 'saved'), 'yes');
    store.set(`${listStorageKey('Abhishek')}:bogus:saved`, '1');
    expect(loadListState('Abhishek')).toEqual({ pinned: [], archived: [], muted: [] });
    expect(hasListFlag('Abhishek', 'pinned', 'saved')).toBe(false);
  });

  it('flags are per-account and purged on logout', () => {
    setListFlag('Abhishek', 'muted', 'saved', true);
    expect(loadListState('Ravi').muted).toEqual([]);
    purgeUserStorage();
    expect(loadListState('Abhishek').muted).toEqual([]);
    expect([...store.keys()].filter((k) => k.startsWith('voidchat-list-'))).toEqual([]);
  });

  it('legacy roomCode mute folds once and cannot re-mute after list unmute', () => {
    store.set('voidchat-muted-PROOM1', '1');
    expect(foldLegacyMute('Abhishek', 'personal:ravi', 'PROOM1')).toBe(true);
    expect(isEntryMuted('Abhishek', 'personal:ravi')).toBe(true);
    // Legacy key consumed by the fold.
    expect(store.has('voidchat-muted-PROOM1')).toBe(false);
    // List unmute (personal rows carry no roomCode) now sticks.
    setEntryMuted('Abhishek', 'personal:ravi', false);
    expect(foldLegacyMute('Abhishek', 'personal:ravi', 'PROOM1')).toBe(false);
    expect(isEntryMuted('Abhishek', 'personal:ravi')).toBe(false);
  });

  it('LandingPage writes only per-entry flags, decided from fresh storage', () => {
    const src = read('src/client/pages/LandingPage.tsx');
    expect(src).toContain('loadListState(username)');
    expect(src).toContain('hasListFlag(username, field, key)');
    expect(src).toContain('setListFlag(username, field, key, next)');
    expect(src).not.toContain('saveListState');
  });

  it('version is 1.2.47 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.47'");
    expect(read('package.json')).toContain('"version": "1.2.47"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.47');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.47'");
    // Previous release keeps its own label (no duplicate-label regression).
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.28'");
  });
});
