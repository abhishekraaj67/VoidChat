import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  parseInboxPreviews, previewTextFor, recordInboxPreview,
  clearInboxUnread, loadInboxPreviews, inboxStorageKey,
} from '../src/utils/inbox-preview.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');
const me = { id: 'me-1', name: 'Abhishek' };
const msg = (over: Record<string, unknown> = {}) => ({
  id: 'm1', senderId: 'other-1', senderName: 'Ravi',
  text: 'hello there', timestamp: 1_700_000_000_000, ...over,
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

describe('inbox preview text', () => {
  it('prefixes own/group sender, plain for personal', () => {
    expect(previewTextFor(msg(), me, false)).toBe('hello there');
    expect(previewTextFor(msg(), me, true)).toBe('Ravi: hello there');
    expect(previewTextFor(msg({ senderId: 'me-1', senderName: 'Abhishek' }), me, true)).toBe('You: hello there');
    // Stored chat on another device: participant id differs, name matches.
    expect(previewTextFor(msg({ senderId: 'other-device', senderName: 'abhishek' }), me, true)).toBe('You: hello there');
  });
  it('labels media, strips silent marker, never previews deleted/view-once content', () => {
    expect(previewTextFor(msg({ text: '', attachment: { name: 'a.png', type: 'image/png' } }), me, false)).toBe('🖼 Photo');
    expect(previewTextFor(msg({ text: '', attachment: { name: 'notes.pdf', type: 'application/pdf' } }), me, false)).toBe('📎 notes.pdf');
    expect(previewTextFor(msg({ text: '', pendingAttachment: { name: 'v.mp4', type: 'video/mp4' } }), me, false)).toBe('🎬 Video');
    expect(previewTextFor(msg({ text: '', isVoiceNote: true, voiceDurationSec: 7.4 }), me, false)).toBe('🎤 Voice message (7s)');
    expect(previewTextFor(msg({ text: '[[SILENT]]quiet' }), me, false)).toBe('quiet');
    expect(previewTextFor(msg({ isDeleted: true }), me, false)).toBeNull();
    expect(previewTextFor(msg({ isViewOnce: true, text: 'secret' }), me, false)).toBe('👁 View once');
    expect(previewTextFor(msg({ text: '   ' }), me, false)).toBeNull();
  });
});

describe('inbox preview storage', () => {
  it('records, counts hidden-tab unread once per message, clears on view', () => {
    expect(recordInboxPreview('Abhishek', 'personal:ravi', msg(), me, { showSender: false, countUnread: true })).toBe(true);
    // Same message replayed (edit/reconnect) must not recount.
    recordInboxPreview('Abhishek', 'personal:ravi', msg(), me, { showSender: false, countUnread: true });
    expect(loadInboxPreviews('abhishek')['personal:ravi'].unread).toBe(1);
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm2', text: 'again' }), me, { showSender: false, countUnread: true });
    expect(loadInboxPreviews('Abhishek')['personal:ravi']).toMatchObject({ text: 'again', unread: 2 });
    expect(clearInboxUnread('Abhishek', 'personal:ravi')).toBe(true);
    expect(loadInboxPreviews('Abhishek')['personal:ravi'].unread).toBe(0);
    // Own message never counts as unread.
    recordInboxPreview('Abhishek', 'personal:ravi', msg({ id: 'm3', senderId: 'me-1', senderName: 'Abhishek', text: 'mine' }), me, { showSender: false, countUnread: true });
    expect(loadInboxPreviews('Abhishek')['personal:ravi']).toMatchObject({ text: 'You: mine', unread: 0 });
  });
  it('deleted latest message drops its stale preview; per-account key', () => {
    recordInboxPreview('Abhishek', 'group:g1', msg(), me, { showSender: true, countUnread: false });
    expect(loadInboxPreviews('someone-else')).toEqual({});
    expect(inboxStorageKey(' Abhishek ')).toBe('voidchat-inbox-abhishek');
    recordInboxPreview('Abhishek', 'group:g1', msg({ isDeleted: true }), me, { showSender: true, countUnread: false });
    expect(loadInboxPreviews('Abhishek')['group:g1']).toBeUndefined();
  });
  it('corrupt stored JSON never crashes and is sanitized', () => {
    expect(parseInboxPreviews('not json')).toEqual({});
    expect(parseInboxPreviews('[]')).toEqual({});
    expect(parseInboxPreviews(JSON.stringify({
      a: { text: 'x', time: 5, lastId: 'm', unread: 5000 },
      b: { text: 42, time: 'soon' },
      c: null,
    }))).toEqual({ a: { text: 'x', time: 5, lastId: 'm', unread: 999 } });
  });
});

describe('inbox preview wiring', () => {
  it('App passes entry keys, chat records, list renders preview/unread', () => {
    const app = read('src/App.tsx');
    for (const t of ['personal:${other.toLowerCase()}', 'group:${group.id}', 'channel:${channel.id}', "'saved'", 'previewKey={previewKey']) {
      expect(app).toContain(t);
    }
    const room = read('src/client/pages/ChatRoomPage.tsx');
    for (const t of ['recordInboxPreview', 'clearInboxUnread', 'document.hidden', 'previewSeededRef']) {
      expect(room).toContain(t);
    }
    const landing = read('src/client/pages/LandingPage.tsx');
    for (const t of ['loadInboxPreviews', 'INBOX_PREVIEW_EVENT', "id: 'unread'", '99+', 'unread message']) {
      expect(landing).toContain(t);
    }
    // Logout purge covers previews (shared-browser safety).
    expect(read('src/utils/storage.ts')).toContain("'voidchat-inbox-'");
  });
});
