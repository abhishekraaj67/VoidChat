import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { fakeState, req } from './do-fake.ts';
import { DATA_EPOCH } from '../worker/data-epoch.ts';

// v1.2.58: story live cap, group/channel membership caps, attachment
// orphan cleanup, reply carried by sticker/GIF + poll disarm,
// visibility-return read marker.

async function signup(auth: AuthDurableObject, username: string) {
  const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough' } }));
  const { token } = (await res.json()) as { token: string };
  return token;
}

describe('v1.2.58 storage caps', () => {
  it('story POST is 429 at 20 live stories for the account', async () => {
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH);
    const auth = new AuthDurableObject(state as never);
    const token = await signup(auth, 'capuser');
    for (let i = 0; i < 20; i += 1) {
      map.set(`story:story-seed${i}`, { id: `story-seed${i}`, username: 'capuser', text: 'x', hasPhoto: false, createdAt: Date.now() });
    }
    const res = await auth.fetch(req('/stories', { token, body: { text: 'one more' } }));
    expect(res.status).toBe(429);
    // Another account is unaffected by capuser's stories.
    const token2 = await signup(auth, 'otheruser');
    const ok = await auth.fetch(req('/stories', { token: token2, body: { text: 'hi' } }));
    expect(ok.status).toBe(201);
  });

  it('group join is rejected at 1000 members; existing member re-join still ok', async () => {
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH);
    const auth = new AuthDurableObject(state as never);
    const token = await signup(auth, 'joiner');
    const members = Array.from({ length: 1000 }, (_, i) => `member${i}`);
    map.set('group:G1', { id: 'G1', name: 'Big', createdBy: 'member0', members, admins: ['member0'], banned: [], visibility: 'public', roomCode: 'RC1', createdAt: Date.now() });
    const res = await auth.fetch(req('/groups/join', { token, body: { id: 'G1' } }));
    expect(res.status).toBe(400);
    const token2 = await signup(auth, 'member5');
    const again = await auth.fetch(req('/groups/join', { token: token2, body: { id: 'G1' } }));
    expect(again.status).toBe(200);
  });

  it('channel subscribe is rejected at 5000 subscribers', async () => {
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH);
    const auth = new AuthDurableObject(state as never);
    const token = await signup(auth, 'subber');
    const subscribers = Array.from({ length: 5000 }, (_, i) => `sub${i}`);
    map.set('channel:C1', { id: 'C1', name: 'Chan', owner: 'sub0', subscribers, roomCode: 'RC2', createdAt: Date.now() });
    const res = await auth.fetch(req('/channels/subscribe', { token, body: { id: 'C1' } }));
    expect(res.status).toBe(400);
  });
});

describe('v1.2.58 source guards', () => {
  const read = (p: string) => readFileSync(p, 'utf8');
  it('sticker/GIF carry reply and cancel it; poll disarms loudly', () => {
    const src = read('src/client/components/MessageInput.tsx');
    expect(src).toContain('[[STICKER]]${sticker.emoji}`, undefined, replyingTo || undefined)');
    expect(src).toContain('[[GIF]]${e}`, undefined, replyingTo || undefined)');
    expect(src).toContain('Polls cannot include a reply — reply cleared.');
  });
  it('visibility return sends the server read marker', () => {
    const src = read('src/client/pages/ChatRoomPage.tsx');
    expect(src).toContain('const ts = previewLastTimeRef.current;');
    expect(src).toContain('markChatRead(previewKey, ts)');
  });
  it('attachment chunks are cleaned on store failure paths', () => {
    const src = read('worker/room-do.ts');
    expect(src).toContain('attachment_store_failed');
    expect(src).toContain('chatlog_store_failed');
    expect(src).toContain('rollbackAtts');
    expect(src).toContain('deleteAttachmentData');
  });
  it('version is 1.2.83 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.83'");
    expect(read('package.json')).toContain('"version": "1.2.83"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.83');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.83'");
  });
});
