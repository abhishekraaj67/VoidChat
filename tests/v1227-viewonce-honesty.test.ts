import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

const read = (f: string) => readFileSync(f, 'utf8');

// v1.2.29 view-once honesty: stored (cloud) chats keep media in server
// history, so view-once cannot be honoured there. Before this fix the
// 1x toggle showed in stored chats and the flag was silently dropped,
// sending a normal permanent photo. Now: no toggle in stored chats,
// the send hook refuses loudly, and the server rejects the flag.
describe('v1.2.29 view-once honesty', () => {
  it('server /post rejects isViewOnce and stores nothing', async () => {
    const { state, map } = fakeState();
    const r = new RoomDurableObject(state as never, {});
    await r.fetch(req('/init', { body: { roomCode: 'P0123456789A', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));
    const res = await r.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'msg-viewonce1', text: 'secret photo', isViewOnce: true },
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error?: string };
    expect(body.error).toContain('View once is not available');
    // Nothing stored: no chatlog entry for the rejected post.
    const stored = [...map.keys()].filter((k) => k.startsWith('msg:'));
    expect(stored).toEqual([]);
    // A normal post still works.
    const ok = await r.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'msg-normal01', text: 'hello' },
    }));
    expect(ok.status).toBe(200);
  });

  it('composer only offers the 1x toggle when allowViewOnce, honest note otherwise', () => {
    const input = read('src/client/components/MessageInput.tsx');
    expect(input).toContain('allowViewOnce = false');
    expect(input).toContain("stagedFile.type.startsWith('image/') && allowViewOnce");
    expect(input).toContain('Stays in history');
    expect(input).toContain('allowViewOnce && isViewOnce');
    expect(input).toContain('allowViewOnce && isVoiceViewOnce');
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('allowViewOnce={!storedChat}');
  });

  it('send hook refuses view-once into a stored chat instead of downgrading', () => {
    const hook = read('src/hooks/useRoomSocket.ts');
    expect(hook).toContain('if (storedChat && isViewOnce)');
    expect(hook).toContain('Nothing was sent');
    expect(hook).toContain('if (storedChat && message.isViewOnce)');
  });

  it('version is 1.2.88 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.88'");
    expect(read('package.json')).toContain('"version": "1.2.88"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.88');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.88'");
  });
});
