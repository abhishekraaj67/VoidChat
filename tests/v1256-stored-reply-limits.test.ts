import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { RoomDurableObject } from '../worker/room-do.ts';
import { fakeState, req } from './do-fake.ts';
import { replySnippet } from '../src/utils/message-text.ts';

// v1.2.57: stored reply quote end-to-end (server-derived), media
// quote + caption markers, story photo error guard, key-exchange
// budget, open/saved/invite rate limits, pin cap 100.

describe('v1.2.57 stored reply quote', () => {
  it('quote is derived from the source message, stored, and in history', async () => {
    const { state } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'REPLY00001', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
    await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: 'orig-0000001', text: '[[SILENT]]kal meeting hai' } }));
    // Client tries to spoof sender/snippet — only replyToId is read.
    const res = await room.fetch(req('/post', { headers: { 'X-Username': 'bob' }, body: { messageId: 'reply-000001', text: 'theek hai', replyToId: 'orig-0000001', replyTo: { senderName: 'mallory', snippet: 'fake' } } }));
    expect(res.status).toBe(200);
    const body = await res.json() as { replyTo?: { senderName: string; snippet: string } };
    expect(body.replyTo?.senderName).toBe('alice');
    expect(body.replyTo?.snippet).toBe('kal meeting hai');
    const hist = await room.fetch(req('/history', { method: 'GET', headers: { 'X-Username': 'alice' } }));
    const data = await hist.json() as { messages: { messageId: string; replyTo?: { senderName: string } | null }[] };
    expect(data.messages.find((m) => m.messageId === 'reply-000001')?.replyTo?.senderName).toBe('alice');
  });

  it('unknown/deleted source posts without a quote; malformed id is 400', async () => {
    const { state } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'REPLY00002', mode: 'group', allowedUsers: ['alice'] } }));
    const ok = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: 'reply-000002', text: 'hi', replyToId: 'gone-0000001' } }));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { replyTo: unknown }).replyTo).toBeNull();
    const bad = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: 'reply-000003', text: 'hi', replyToId: '../etc' } }));
    expect(bad.status).toBe(400);
  });

  it('replySnippet strips markers, keeps poll question and sticker', () => {
    expect(replySnippet('[[SILENT]]hello', null)).toBe('hello');
    expect(replySnippet('[[POLL:abc123]] Best chai?', null)).toBe('Best chai?');
    expect(replySnippet('[[STICKER]]🔥', null)).toBe('🔥');
    expect(replySnippet('[[FWD:eve]] purana', undefined)).toBe('purana');
  });
});

describe('v1.2.57 pin cap', () => {
  it('101st pin is 429; unpin frees a slot', async () => {
    const { state, map } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'PINCAP0001', mode: 'group', allowedUsers: ['alice'] } }));
    const entries = Array.from({ length: 101 }, (_, i) => ({
      messageId: `pinmsg-${String(i).padStart(4, '0')}`, senderId: 'alice', senderName: 'alice',
      plainText: `m${i}`, timestamp: i, isPinned: i < 100,
    }));
    map.set('chatlog', entries);
    const over = await room.fetch(req('/pin', { headers: { 'X-Username': 'alice' }, body: { messageId: 'pinmsg-0100', isPinned: true } }));
    expect(over.status).toBe(429);
    const unpin = await room.fetch(req('/pin', { headers: { 'X-Username': 'alice' }, body: { messageId: 'pinmsg-0000', isPinned: false } }));
    expect(unpin.status).toBe(200);
    const nowOk = await room.fetch(req('/pin', { headers: { 'X-Username': 'alice' }, body: { messageId: 'pinmsg-0100', isPinned: true } }));
    expect(nowOk.status).toBe(200);
  });
});

describe('v1.2.57 source guards', () => {
  const read = (p: string) => readFileSync(p, 'utf8');
  it('client sends replyToId on send and retry; quote renders above every branch', () => {
    const hook = read('src/hooks/useRoomSocket.ts');
    expect(hook.match(/replyToId:/g)?.length).toBeGreaterThanOrEqual(2);
    expect(hook).toContain('replyTo: sanitizeReply(raw.replyTo) ?? null');
    const area = read('src/client/components/ChatArea.tsx');
    expect(area.indexOf('Quoted Reply Preview')).toBeLessThan(area.indexOf('VOICE NOTE PLAYER'));
    expect(area).not.toContain('renderFormattedMessageText(msg.text');
  });
  it('key-exchange is budgeted and not room activity; open/saved/invite limited', () => {
    const room = read('worker/room-do.ts');
    expect(room).toContain('session.keyExchangeAt.length >= 30');
    const idx = read('worker/index.ts');
    expect(idx).toContain('`open:${auth.username.toLowerCase()}`');
    expect(idx).toContain('`saved:${me}`');
    expect(idx).toContain("'/api/groups/invite'].includes");
  });
  it('story photo error is id-guarded', () => {
    expect(read('src/client/pages/LandingPage.tsx')).toContain('storyViewIdRef.current === st.id');
  });
  it('version is 1.2.57 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.57'");
    expect(read('package.json')).toContain('"version": "1.2.57"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.57');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.57'");
  });
});
