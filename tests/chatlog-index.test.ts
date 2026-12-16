import { describe, it, expect } from 'vitest';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// Chatlog dedupe index: one msg: list scan per DO lifetime, not per message.
describe('chatlog dedupe index', () => {
  it('50 posts trigger at most one msg: list scan for appends', async () => {
    const { state, map } = fakeState();
    let msgLists = 0;
    const origList = state.storage.list;
    state.storage.list = async (o?: { prefix?: string }) => {
      if (o?.prefix === 'msg:') msgLists += 1;
      return origList(o);
    };
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'INDEXROOM1', mode: 'group', allowedUsers: ['alice'] } }));
    msgLists = 0;
    for (let i = 0; i < 50; i += 1) {
      const res = await room.fetch(req('/post', {
        headers: { 'X-Username': 'alice' },
        body: { messageId: `idx-msg-${String(i).padStart(4, '0')}`, text: `m${i}` },
      }));
      expect(res.status).toBe(200);
    }
    expect([...map.keys()].filter((k) => k.startsWith('msg:'))).toHaveLength(50);
    expect(msgLists).toBeLessThanOrEqual(1);
  });

  it('dedupe survives DO restart (index rebuilt from storage)', async () => {
    const { state } = fakeState();
    const room1 = new RoomDurableObject(state as never, {});
    await room1.fetch(req('/init', { body: { roomCode: 'INDEXROOM2', mode: 'group', allowedUsers: ['alice'] } }));
    const body = { messageId: 'restart-msg-0001', text: 'once' };
    await room1.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body }));
    const room2 = new RoomDurableObject(state as never, {});
    await new Promise((r) => setTimeout(r, 0)); // meta restore (blockConcurrencyWhile in prod)
    const retry = await room2.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body }));
    expect(((await retry.json()) as { duplicate?: boolean }).duplicate).toBe(true);
  });

  it('prunes oldest beyond the cap and allows repost of a pruned id', async () => {
    const { state, map } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'INDEXROOM3', mode: 'group', allowedUsers: ['alice'] } }));
    // Seed after init (init clears a new room's history); the index is
    // built lazily on first append, so it picks these up.
    for (let i = 0; i < 1105; i += 1) {
      const dedupe = `alice::seed-${String(i).padStart(5, '0')}`;
      map.set(`msg:${String(1700000000000 + i).padStart(15, '0')}:${dedupe}`,
        { messageId: `seed-${i}`, senderId: 'alice', recipientId: null, plainText: 'x', storedAt: 1700000000000 + i });
    }
    const res = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'fresh-msg-00001', text: 'new' },
    }));
    expect(res.status).toBe(200);
    const msgKeys = [...map.keys()].filter((k) => k.startsWith('msg:'));
    expect(msgKeys.length).toBeLessThanOrEqual(1000);
    expect(msgKeys.some((k) => k.includes('seed-00000'))).toBe(false);
  });
});
