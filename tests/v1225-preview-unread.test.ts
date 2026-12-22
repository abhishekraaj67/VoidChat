import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { recordInboxPreview, loadInboxPreviews } from '../src/utils/inbox-preview.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');
const me = { id: 'me-1', name: 'Abhishek' };
const T = 1_700_000_000_000;
const msg = (over: Record<string, unknown> = {}) => ({
  id: 'm1', senderId: 'other-1', senderName: 'Ravi',
  text: 'hello there', timestamp: T, ...over,
});

beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };
  (globalThis as Record<string, unknown>).window = { dispatchEvent: () => true };
});

describe('v1.2.25 preview/unread trio', () => {
  it('preserve keeps the badge on hidden-tab edits/replays (old boolean wiped it)', () => {
    recordInboxPreview('Abhishek', 'personal:ravi', msg(), me, { showSender: false, unread: 'count' });
    expect(loadInboxPreviews('Abhishek')['personal:ravi'].unread).toBe(1);
    // Edit of the same latest message while still hidden.
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ text: 'hello (edited)' }), me, { showSender: false, unread: 'preserve' });
    expect(loadInboxPreviews('Abhishek')['personal:ravi']).toMatchObject({ text: 'hello (edited)', unread: 1 });
    // Own message from another device while hidden also preserves.
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm2', senderId: 'me-1', senderName: 'Abhishek', text: 'mine', timestamp: T + 1000 }), me, { showSender: false, unread: 'count' });
    expect(loadInboxPreviews('Abhishek')['personal:ravi']).toMatchObject({ text: 'You: mine', unread: 1 });
    // Only actually viewing clears.
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm2', senderId: 'me-1', senderName: 'Abhishek', text: 'mine', timestamp: T + 1000 }), me, { showSender: false, unread: 'clear' });
    expect(loadInboxPreviews('Abhishek')['personal:ravi'].unread).toBe(0);
  });

  it('monotonic guard: stale tab cannot overwrite newer preview/unread', () => {
    recordInboxPreview('Abhishek', 'group:g1', msg({ id: 'new', text: 'newer', timestamp: T + 5000 }), me, { showSender: true, unread: 'count' });
    const changed = recordInboxPreview('Abhishek', 'group:g1', msg({ id: 'old', text: 'stale', timestamp: T }), me, { showSender: true, unread: 'clear' });
    expect(changed).toBe(false);
    expect(loadInboxPreviews('Abhishek')['group:g1']).toMatchObject({ text: 'Ravi: newer', lastId: 'new', unread: 1 });
  });

  it('delete rollback: allowRegress moves preview back and drops the unseen count', () => {
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm1', text: 'first', timestamp: T }), me, { showSender: false, unread: 'clear' });
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm2', text: 'second', timestamp: T + 1000 }), me, { showSender: false, unread: 'count' });
    expect(loadInboxPreviews('Abhishek')['personal:ravi'].unread).toBe(1);
    // m2 deleted before being seen: preview rolls back to m1, badge drops.
    const changed = recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm1', text: 'first', timestamp: T }), me,
      { showSender: false, unread: 'preserve', unreadDelta: -1, allowRegress: true });
    expect(changed).toBe(true);
    expect(loadInboxPreviews('Abhishek')['personal:ravi']).toMatchObject({ text: 'first', lastId: 'm1', unread: 0 });
  });

  it('burst counting adds every new incoming message, capped at 999', () => {
    recordInboxPreview('Abhishek', 'group:g1', msg({ id: 'm1', timestamp: T }), me, { showSender: true, unread: 'clear' });
    recordInboxPreview('Abhishek', 'group:g1', msg({ id: 'm4', text: 'burst end', timestamp: T + 3000 }), me,
      { showSender: true, unread: 'count', unreadBy: 3 });
    expect(loadInboxPreviews('Abhishek')['group:g1'].unread).toBe(3);
    // Silent-only arrival counts zero but still updates the preview.
    recordInboxPreview('Abhishek', 'group:g1', msg({ id: 'm5', text: '[[SILENT]]quiet', timestamp: T + 4000 }), me,
      { showSender: true, unread: 'count', unreadBy: 0 });
    expect(loadInboxPreviews('Abhishek')['group:g1']).toMatchObject({ text: 'Ravi: quiet', unread: 3 });
  });

  it('first message of a new chat counts when hidden (caller wiring)', () => {
    const room = read('src/client/pages/ChatRoomPage.tsx');
    // No seeding/empty-id exclusion on new arrivals any more.
    expect(room).not.toContain("previewLastIdRef.current !== '' && previewLastIdRef.current !== latest.id");
    expect(room).toContain("unread: 'preserve'");
    expect(room).toContain("unread: 'count', unreadBy");
    expect(room).toContain('allowRegress: regressed');
    expect(room).toContain('previewLastTimeRef');
    // Burst loop skips own/deleted/silent, seeding counts at most one.
    expect(room).toContain('prevIndex');
    expect(room).not.toContain('countUnread');
    const util = read('src/utils/inbox-preview.ts');
    expect(util).toContain("export type UnreadMode = 'count' | 'preserve' | 'clear'");
    expect(util).not.toContain('countUnread');
  });

  it('version 1.2.29 synced with Update Log entry', () => {
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.56'");
    expect(JSON.parse(read('package.json')).version).toBe('1.2.56');
    expect(read('public/sw.js')).toContain('voidchat-1.2.56');
    const panel = read('src/client/components/InfoPanel.tsx');
    expect(panel.indexOf("version: '1.2.50'")).toBeGreaterThan(-1);
    expect(panel.indexOf("version: '1.2.50'")).toBeLessThan(panel.indexOf("version: '1.2.24'"));
  });
});
