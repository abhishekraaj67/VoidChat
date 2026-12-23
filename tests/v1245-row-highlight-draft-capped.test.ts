import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { unreadFromMessages } from '../worker/index.ts';
import { withServerInboxPreviews } from '../src/utils/inbox-preview.ts';

const read = (p: string) => readFileSync(p, 'utf8');

describe('v1.2.50 row highlight, draft preview, capped unread', () => {
  it('personal/Saved rows highlight via activeKey, draft reads entry key', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('activeKey === entry.key');
    expect(landing).toContain('voidchat-draft:key:${entry.key}');
    expect(read('src/App.tsx')).toContain('activeKey={previewKey}');
    const input = read('src/client/components/MessageInput.tsx');
    expect(input).toContain('voidchat-draft:key:${entryKey}');
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain("entryKey={previewKey || ''}");
  });

  it('capped when marker is older than a full page, even under 50 unread', () => {
    const msgs = Array.from({ length: 50 }, (_, i) => ({
      timestamp: 10000 + i, senderName: i < 30 ? 'bob' : 'alice', plainText: 'hi',
    }));
    expect(unreadFromMessages(msgs, 'alice', 5000)).toEqual({ count: 30, capped: true });
    // Marker inside the page: every unread is counted, not capped.
    expect(unreadFromMessages(msgs, 'alice', 10020)).toEqual({ count: 9, capped: false });
    // Short page never capped.
    expect(unreadFromMessages(msgs.slice(0, 10), 'alice', 5000)).toEqual({ count: 10, capped: false });
  });

  it('capped flag survives the seed merge and badge shows N+', () => {
    const out = withServerInboxPreviews({}, {
      'personal:bob': { text: 'bob: hi', time: 100, lastId: 'm1', unread: 30, unreadCapped: true },
    });
    expect(out['personal:bob'].unreadCapped).toBe(true);
    expect(read('src/client/pages/LandingPage.tsx')).toContain('`${entry.unread}+`');
  });

  it('version 1.2.50 synced everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.84'");
    expect(read('package.json')).toContain('"version": "1.2.84"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.84');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.84'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.84"');
  });
});
