import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { previewFromMessages } from '../worker/index.ts';
import { withServerInboxPreviews, withServerSavedPreview } from '../src/utils/inbox-preview.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

describe('v1.2.29 server inbox summary', () => {
  it('preview picks the latest previewable message, skipping deleted/empty/ciphertext-only', () => {
    const pv = previewFromMessages([
      { messageId: 'a', senderName: 'Ravi', plainText: 'old', timestamp: 1000 },
      { messageId: 'b', senderName: 'Ravi', plainText: null, timestamp: 2000 },
      { messageId: 'c', senderName: 'Ravi', plainText: 'gone', timestamp: 3000, deleted: true },
    ]);
    expect(pv?.messageId).toBe('a');
    expect(pv?.text).toBe('old');
    expect(previewFromMessages([{ messageId: 'x', plainText: null, timestamp: 5 }])).toBeNull();
    expect(previewFromMessages([])).toBeNull();
  });

  it('preview carries sender, voice, attachment and forwarded-from, capped', () => {
    const pv = previewFromMessages([
      { messageId: 'v', senderName: 'Meera', plainText: '', timestamp: 4000, isVoiceNote: true, voiceDurationSec: 12, forwardedFrom: 'Kabir' },
    ]);
    expect(pv?.senderName).toBe('Meera');
    expect(pv?.isVoiceNote).toBe(true);
    expect(pv?.forwardedFrom).toBe('Kabir');
    const long = previewFromMessages([
      { messageId: 'l', senderName: 'A', plainText: 'x'.repeat(500), timestamp: 1 },
    ]);
    expect(long?.text.length).toBe(200);
  });

  it('server seed wins only when newer; local unread is preserved, never invented', () => {
    const local = {
      'group:g1': { text: 'You: local', time: 5000, lastId: 'l1', unread: 3 },
      'personal:ravi': { text: 'Ravi: old', time: 1000, lastId: 'p1', unread: 2 },
    };
    const merged = withServerInboxPreviews(local, {
      'group:g1': { text: 'Meera: stale server', time: 4000, lastId: 's1' },
      'personal:ravi': { text: 'Ravi: fresh from other device', time: 9000, lastId: 'p2' },
      'channel:c1': { text: 'Owner: announcement', time: 8000, lastId: 'c9' },
    });
    expect(merged['group:g1'].text).toBe('You: local');
    expect(merged['personal:ravi'].text).toBe('Ravi: fresh from other device');
    // Badge preserved from local; a brand-new server seed gets 0, not a guess.
    expect(merged['personal:ravi'].unread).toBe(2);
    expect(merged['channel:c1'].unread).toBe(0);
    // Saved wrapper still works.
    expect(withServerSavedPreview({}, { text: 'You: note', time: 10, lastId: 'n1' }).saved.text).toBe('You: note');
  });

  it('/api/inbox is auth-gated, membership-scoped, capped and read-only', () => {
    const worker = read('worker/index.ts');
    const start = worker.indexOf("url.pathname === '/api/inbox'");
    expect(start).toBeGreaterThan(-1);
    const block = worker.slice(start, worker.indexOf("url.pathname === '/api/saved/preview'"));
    expect(block).toContain('verifyAuth');
    expect(block).toContain('unauthorized(headers)');
    // Joined-only registry reads; roomCode present only for members.
    expect(block).toContain("https://do/groups?limit=500");
    expect(block).toContain("https://do/channels?limit=500");
    // Personal peers validated, self/blocked excluded, capped.
    expect(block).toContain('!blocked.has(u)');
    expect(block).toContain('.slice(0, 50)');
    expect(block).toContain('capInboxTargets(targets, 80)');
    // Read-only history reads; never creates a room. Unread comes
    // from the server read marker since v1.2.50 (limit 50 page).
    expect(block).toContain('/history?limit=50');
    expect(block).not.toContain('/init');
    expect(block).toContain('unreadFromMessages');
  });

  it('client validates the summary shape and Landing merges it honestly', () => {
    const api = read('src/services/api.ts');
    expect(api).toContain('getInboxPreviews');
    expect(api).toContain('/api/inbox');
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('getInboxPreviews(openedPersonalRef.current)');
    expect(landing).toContain('withServerInboxPreviews(inboxPreviews, serverSeeds)');
    // Blocked personal row keeps its Blocked label over the preview text.
    expect(landing).toContain("blocked.has(e.name.toLowerCase())");
    // Cleared chat seed is dropped so the preview cannot resurrect.
    expect(landing).toContain('delete next[key]');
  });

  it('version is 1.2.78 everywhere with its own Update Log entry', () => {
    expect(read('src/version.ts')).toContain("'1.2.78'");
    expect(read('package.json')).toContain('"version": "1.2.78"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.78');
    const info = read('src/client/components/InfoPanel.tsx');
    expect(info).toContain("version: '1.2.78'");
    expect(info).toContain("version: '1.2.29'");
    expect(info.indexOf("version: '1.2.50'")).toBeLessThan(info.indexOf("version: '1.2.29'"));
  });
});
