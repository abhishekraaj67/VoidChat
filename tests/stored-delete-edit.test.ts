import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// Stored delete-for-everyone / edit (v1.1.5): the chatlog entry itself
// changes server-side, so reload/offline members see the same result.
async function roomWithPost() {
  const { state, map } = fakeState();
  const room = new RoomDurableObject(state as never, {});
  await room.fetch(req('/init', { body: { roomCode: 'DELEDIT001', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
  const post = await room.fetch(req('/post', {
    headers: { 'X-Username': 'alice' },
    body: { messageId: 'del-msg-0000001', text: 'secret text' },
  }));
  expect(post.status).toBe(200);
  return { room, map };
}
async function history(room: RoomDurableObject, user = 'bob') {
  const res = await room.fetch(req('/history', { method: 'GET', headers: { 'X-Username': user } }));
  return (await res.json()) as { messages: Array<Record<string, unknown>> };
}

describe('stored delete/edit', () => {
  it('delete tombstones history: text gone, placeholder flag, repost cannot resurrect', async () => {
    const { room } = await roomWithPost();
    const del = await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'del-msg-0000001' },
    }));
    expect(del.status).toBe(200);
    const h = await history(room);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0].deleted).toBe(true);
    expect(h.messages[0].plainText).toBeNull();
    // Idempotent second delete, and a retried /post stays duplicate.
    expect((await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'del-msg-0000001' },
    }))).status).toBe(200);
    const repost = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'del-msg-0000001', text: 'secret text' },
    }));
    expect(((await repost.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    expect((await history(room)).messages[0].plainText).toBeNull();
  });

  it('only the sender can delete/edit; unknown id 404; edit after delete 410', async () => {
    const { room } = await roomWithPost();
    expect((await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'bob' }, body: { messageId: 'del-msg-0000001' },
    }))).status).toBe(403);
    expect((await room.fetch(req('/edit-message', {
      headers: { 'X-Username': 'bob' }, body: { messageId: 'del-msg-0000001', text: 'hacked' },
    }))).status).toBe(403);
    expect((await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'nope-msg-000001' },
    }))).status).toBe(404);
    await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'del-msg-0000001' },
    }));
    expect((await room.fetch(req('/edit-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'del-msg-0000001', text: 'back' },
    }))).status).toBe(410);
  });

  it('edit updates stored text + isEdited, empty edit 400, poll edit 400', async () => {
    const { room } = await roomWithPost();
    const edit = await room.fetch(req('/edit-message', {
      headers: { 'X-Username': 'Alice' }, body: { messageId: 'del-msg-0000001', text: 'fixed text' },
    }));
    expect(edit.status).toBe(200);
    const h = await history(room);
    expect(h.messages[0].plainText).toBe('fixed text');
    expect(h.messages[0].isEdited).toBe(true);
    expect((await room.fetch(req('/edit-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'del-msg-0000001', text: '  ' },
    }))).status).toBe(400);
    const poll = await room.fetch(req('/poll', {
      headers: { 'X-Username': 'alice' }, body: { question: 'Q?', options: ['a', 'b'] },
    }));
    const pollId = ((await poll.json()) as { poll: { id: string } }).poll.id;
    expect((await room.fetch(req('/edit-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: `msg-${pollId}`, text: 'changed' },
    }))).status).toBe(400);
  });

  it('delete drops attachment chunks', async () => {
    const { state, map } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'DELEDIT002', mode: 'group', allowedUsers: ['alice'] } }));
    const dataUrl = `data:image/png;base64,${Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0,0,0]).toString('base64')}`;
    const post = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: {
        messageId: 'att-msg-0000001', text: '',
        attachment: { name: 'a.png', size: 14, type: 'image/png', dataUrl },
      },
    }));
    expect(post.status).toBe(200);
    expect([...map.keys()].some((k) => k.startsWith('att:'))).toBe(true);
    await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'att-msg-0000001' },
    }));
    expect([...map.keys()].some((k) => k.startsWith('att:'))).toBe(false);
    const h = await history(room, 'alice');
    expect(h.messages[0].attachment).toBeNull();
  });

  it('mutates every copy: WS fan-out duplicates + legacy array cannot resurrect', async () => {
    const { state, map } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'DELEDIT003', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
    // Two fan-out copies (recipient-scoped) + a legacy duplicate.
    map.set(`msg:${String(1700000000000).padStart(15, '0')}:pid1:bob:multi-msg-00001`,
      { messageId: 'multi-msg-00001', senderId: 'pid1', senderName: 'alice', recipientId: 'bob', plainText: 'copy one', timestamp: 1700000000000, storedAt: 1700000000000 });
    map.set(`msg:${String(1700000000001).padStart(15, '0')}:pid1:carol:multi-msg-00001`,
      { messageId: 'multi-msg-00001', senderId: 'pid1', senderName: 'alice', recipientId: 'carol', plainText: null, timestamp: 1700000000000, storedAt: 1700000000001 });
    map.set('chatlog', [{ messageId: 'multi-msg-00001', senderId: 'pid1', senderName: 'alice', recipientId: 'bob', plainText: 'legacy copy', timestamp: 1700000000000 }]);
    const del = await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'multi-msg-00001' },
    }));
    expect(del.status).toBe(200);
    for (const [k, v] of map.entries()) {
      if (k.startsWith('msg:')) expect((v as { plainText: unknown }).plainText).toBeNull();
    }
    expect(((map.get('chatlog') as Array<{ plainText: unknown }>)[0]).plainText).toBeNull();
    const h = await history(room);
    expect(h.messages.every((m) => m.plainText === null || m.plainText === undefined)).toBe(true);
  });

  it('client routes stored delete/edit to the server + live update frame wired', () => {
    const hook = readFileSync('src/hooks/useRoomSocket.ts', 'utf8');
    expect(hook).toContain('deleteStoredMessage(roomCode, messageId)');
    expect(hook).toContain('editStoredMessage(roomCode, messageId, trimmed)');
    expect(hook).toContain("case 'stored-message-update'");
    // Sanitizer must accept the frame too, or the live update is dead.
    expect(hook.match(/stored-message-update/g)?.length).toBeGreaterThanOrEqual(3);
    const index = readFileSync('worker/index.ts', 'utf8');
    expect(index).toContain('delete-message|edit-message');
  });
});
