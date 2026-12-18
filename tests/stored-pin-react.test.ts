import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// Stored pin/reaction + delete-for-me (v1.2.16): meta persists on the
// chatlog entry, delete-for-me hides only for that user.
async function roomWithPost() {
  const { state, map } = fakeState();
  const room = new RoomDurableObject(state as never, {});
  await room.fetch(req('/init', { body: { roomCode: 'PINREACT01', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
  const post = await room.fetch(req('/post', {
    headers: { 'X-Username': 'alice' },
    body: { messageId: 'pin-msg-0000001', text: 'pin me' },
  }));
  expect(post.status).toBe(200);
  return { room, map };
}
async function history(room: RoomDurableObject, user = 'bob') {
  const res = await room.fetch(req('/history', { method: 'GET', headers: { 'X-Username': user } }));
  return (await res.json()) as { messages: Array<Record<string, unknown>> };
}
const call = (room: RoomDurableObject, path: string, user: string, body: unknown) =>
  room.fetch(req(path, { headers: { 'X-Username': user }, body }));

describe('stored pin/react/delete-for-me', () => {
  it('non-sender pin persists in history; unpin clears; repeat is no-op', async () => {
    const { room } = await roomWithPost();
    const pin = await call(room, '/pin', 'bob', { messageId: 'pin-msg-0000001', isPinned: true });
    expect(pin.status).toBe(200);
    expect(((await pin.json()) as { isPinned: boolean }).isPinned).toBe(true);
    expect((await history(room, 'alice')).messages[0].isPinned).toBe(true);
    const again = await call(room, '/pin', 'bob', { messageId: 'pin-msg-0000001', isPinned: true });
    expect(again.status).toBe(200);
    await call(room, '/pin', 'alice', { messageId: 'pin-msg-0000001', isPinned: false });
    expect((await history(room)).messages[0].isPinned).toBe(false);
  });

  it('reactions: one per user, switch emoji, remove, two users', async () => {
    const { room } = await roomWithPost();
    await call(room, '/react', 'bob', { messageId: 'pin-msg-0000001', emoji: '👍', action: 'add' });
    await call(room, '/react', 'alice', { messageId: 'pin-msg-0000001', emoji: '👍', action: 'add' });
    let h = await history(room);
    expect(h.messages[0].reactions).toEqual({ '👍': ['bob', 'alice'] });
    // Switch: bob moves to 🔥, only one reaction remains for bob.
    await call(room, '/react', 'bob', { messageId: 'pin-msg-0000001', emoji: '🔥', action: 'add' });
    h = await history(room);
    expect(h.messages[0].reactions).toEqual({ '👍': ['alice'], '🔥': ['bob'] });
    await call(room, '/react', 'bob', { messageId: 'pin-msg-0000001', emoji: '🔥', action: 'remove' });
    h = await history(room);
    expect(h.messages[0].reactions).toEqual({ '👍': ['alice'] });
  });

  it('guards: non-member 403, unknown 404, bad emoji 400, deleted 410 + meta cleared', async () => {
    const { room } = await roomWithPost();
    expect((await call(room, '/pin', 'mallory', { messageId: 'pin-msg-0000001', isPinned: true })).status).toBe(403);
    expect((await call(room, '/pin', 'bob', { messageId: 'nope-msg-000001', isPinned: true })).status).toBe(404);
    expect((await call(room, '/react', 'bob', { messageId: 'pin-msg-0000001', emoji: '💩', action: 'add' })).status).toBe(400);
    await call(room, '/pin', 'bob', { messageId: 'pin-msg-0000001', isPinned: true });
    await call(room, '/react', 'bob', { messageId: 'pin-msg-0000001', emoji: '❤️', action: 'add' });
    await call(room, '/delete-message', 'alice', { messageId: 'pin-msg-0000001' });
    const h = await history(room);
    expect(h.messages[0].isPinned).toBe(false);
    expect(h.messages[0].reactions).toEqual({});
    expect((await call(room, '/pin', 'bob', { messageId: 'pin-msg-0000001', isPinned: true })).status).toBe(410);
    expect((await call(room, '/react', 'bob', { messageId: 'pin-msg-0000001', emoji: '👍', action: 'add' })).status).toBe(410);
  });

  it('delete-for-me hides only for that user, idempotent, clear wipes tombstones', async () => {
    const { room } = await roomWithPost();
    expect((await call(room, '/delete-for-me', 'bob', { messageId: 'pin-msg-0000001' })).status).toBe(200);
    expect((await call(room, '/delete-for-me', 'bob', { messageId: 'pin-msg-0000001' })).status).toBe(200);
    expect((await history(room, 'bob')).messages).toHaveLength(0);
    expect((await history(room, 'alice')).messages).toHaveLength(1);
    expect((await call(room, '/delete-for-me', 'mallory', { messageId: 'pin-msg-0000001' })).status).toBe(403);
    await call(room, '/clear-history', 'alice', {});
    expect((await history(room, 'alice')).messages).toHaveLength(0);
  });

  it('wiring: worker routes + client stored branches + meta frame', () => {
    const index = readFileSync(new URL('../worker/index.ts', import.meta.url), 'utf8');
    expect(index).toContain('pin|pinned|react|delete-for-me');
    expect(index).toContain("access.kind === 'channel'");
    const hook = readFileSync(new URL('../src/hooks/useRoomSocket.ts', import.meta.url), 'utf8');
    expect(hook).toContain('pinStoredMessage(roomCode');
    expect(hook).toContain('reactStoredMessage(roomCode');
    expect(hook).toContain('deleteForMeStoredMessage(roomCode');
    expect((hook.match(/stored-message-meta/g) || []).length).toBeGreaterThanOrEqual(2);
    const roomDo = readFileSync(new URL('../worker/room-do.ts', import.meta.url), 'utf8');
    expect(roomDo).toContain("type: 'stored-message-meta'");
  });
});
