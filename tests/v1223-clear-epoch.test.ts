import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { sanitizeInnerPayload } from '../src/hooks/payload-sanitize.ts';

// v1.2.24 clear-history epoch: a peer offline during a clear must not
// resurrect cleared messages on reconnect / history_sync / preview.
async function makeRoom() {
  const { state, map } = fakeState();
  const room = new RoomDurableObject(state as never, {});
  await room.fetch(req('/init', { body: { roomCode: 'EPOCHROOM1', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
  return { room, state, map };
}
const call = (room: RoomDurableObject, path: string, user: string, body: unknown) =>
  room.fetch(req(path, { headers: { 'X-Username': user }, body }));
async function history(room: RoomDurableObject, q = '') {
  const res = await room.fetch(req(`/history${q}`, { method: 'GET', headers: { 'X-Username': 'bob' } }));
  return (await res.json()) as { messages: Array<Record<string, unknown>>; historyEpoch?: number; hasMore?: boolean };
}
const post = (room: RoomDurableObject, id: string, text: string) =>
  call(room, '/post', 'alice', { messageId: id, text });

describe('clear-history epoch', () => {
  it('post stamps epoch 0; clear bumps to 1; new post visible with epoch 1', async () => {
    const { room } = await makeRoom();
    await post(room, 'epoch-msg-00001', 'before clear');
    let h = await history(room);
    expect(h.historyEpoch).toBe(0);
    expect(h.messages[0].historyEpoch).toBe(0);
    const clear = await call(room, '/clear-history', 'alice', {});
    expect(((await clear.json()) as { historyEpoch: number }).historyEpoch).toBe(1);
    h = await history(room);
    expect(h.historyEpoch).toBe(1);
    expect(h.messages).toHaveLength(0);
    await post(room, 'epoch-msg-00002', 'after clear');
    h = await history(room, '?limit=50');
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0].historyEpoch).toBe(1);
    // Double clear -> epoch 2
    await call(room, '/clear-history', 'bob', {});
    expect((await history(room)).historyEpoch).toBe(2);
  });

  it('stale-generation leftovers are filtered from history, pinned, edit/pin', async () => {
    const { room, map } = await makeRoom();
    await post(room, 'epoch-msg-00003', 'will clear');
    await call(room, '/pin', 'bob', { messageId: 'epoch-msg-00003', isPinned: true });
    await call(room, '/clear-history', 'alice', {});
    // Simulate a race leftover: re-insert the old entry directly.
    map.set('msg:000000000000001:alice::epoch-msg-00003', {
      messageId: 'epoch-msg-00003', senderId: 'alice', senderName: 'alice',
      recipientId: null, plainText: 'zombie', timestamp: 1, storedAt: 1,
      isPinned: true, historyEpoch: 0,
    });
    expect((await history(room)).messages).toHaveLength(0);
    expect((await history(room, '?limit=50')).messages).toHaveLength(0);
    const pinned = await room.fetch(req('/pinned', { method: 'GET', headers: { 'X-Username': 'bob' } }));
    const pj = (await pinned.json()) as { messages: unknown[]; historyEpoch?: number };
    expect(pj.messages).toHaveLength(0);
    expect(pj.historyEpoch).toBe(1);
    expect((await call(room, '/pin', 'bob', { messageId: 'epoch-msg-00003', isPinned: false })).status).toBe(404);
    expect((await call(room, '/edit-message', 'alice', { messageId: 'epoch-msg-00003', text: 'x' })).status).toBe(404);
  });

  it('epoch persists across DO restart (same storage)', async () => {
    const { room, state } = await makeRoom();
    await call(room, '/clear-history', 'alice', {});
    await call(room, '/clear-history', 'alice', {});
    const room2 = new RoomDurableObject(state as never, {});
    // blockConcurrencyWhile in fake runs synchronously-ish; give it a tick
    await new Promise((r) => setTimeout(r, 10));
    expect((await history(room2)).historyEpoch).toBe(2);
  });

  it('history_sync sanitize: epoch carried, future timestamp dropped', () => {
    const ok = sanitizeInnerPayload({
      version: 2, kind: 'history_sync', historyEpoch: 3,
      messages: [{ messageId: 'sync-msg-000001', senderId: 'peer-1', senderName: 'Bob', text: 'hi', timestamp: Date.now() - 1000, historyEpoch: 3 }],
    }, 'peer-1');
    expect(ok?.kind).toBe('history_sync');
    if (ok?.kind === 'history_sync') {
      expect(ok.historyEpoch).toBe(3);
      expect(ok.messages[0].historyEpoch).toBe(3);
    }
    const future = sanitizeInnerPayload({
      version: 2, kind: 'history_sync', historyEpoch: 3,
      messages: [{ messageId: 'sync-msg-000002', senderId: 'peer-1', senderName: 'Bob', text: 'fake', timestamp: Date.now() + 365 * 24 * 3600_000 }],
    }, 'peer-1');
    expect(future).toBeNull();
  });

  it('wiring: epoch gate on every client surface', () => {
    const hook = readFileSync(new URL('../src/hooks/useRoomSocket.ts', import.meta.url), 'utf8');
    for (const t of ['applyHistoryEpoch(frame.historyEpoch)', 'applyHistoryEpoch(pageEpoch)',
      'payload.historyEpoch < knownEpoch', 'pendingEncryptedRef.current.clear()',
      '!item.isUnverifiedHistory', 'historyEpoch: historyEpochRef.current']) {
      expect(hook).toContain(t);
    }
    const page = readFileSync(new URL('../src/client/pages/ChatRoomPage.tsx', import.meta.url), 'utf8');
    expect(page).toContain('applyHistoryEpoch(historyEpoch)');
    expect(page).toContain('setServerPins([])');
    const roomDo = readFileSync(new URL('../worker/room-do.ts', import.meta.url), 'utf8');
    expect(roomDo).toContain('capturedEpoch < this.historyEpoch');
    expect(roomDo).toContain("clearStoredHistory('bump')");
  });
});
