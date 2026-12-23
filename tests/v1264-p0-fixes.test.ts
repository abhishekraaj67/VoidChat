import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { RoomDurableObject } from '../worker/room-do.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { fakeState, fakeWs, req } from './do-fake.ts';

// P0 real-user report (23 Dec, v1.2.60 live): false "another tab or
// device" banner on a single session, ticks stuck at single, and an
// E2E claim in the title. Each fix is proven here.
async function wiredRoom() {
  const auth = new AuthDurableObject(fakeState().state as never);
  const signup = async (username: string) => {
    const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
    return (await res.json()) as { token: string };
  };
  const room = new RoomDurableObject(fakeState().state as never, {
    ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) },
  });
  await room.fetch(req('/init', {
    body: { roomCode: 'PTESTP064', mode: 'private', allowedUsers: ['alice', 'bob'] },
  }));
  return { auth, room, signup };
}
const post = (room: RoomDurableObject, user: string, body: Record<string, unknown>) =>
  room.fetch(req('/post', { headers: { 'X-Username': user }, body }));
const history = async (room: RoomDurableObject, user: string) => {
  const res = await room.fetch(req('/history', { headers: { 'X-Username': user } }));
  return ((await res.json()) as { messages: Array<Record<string, unknown>> }).messages;
};
const tick = () => new Promise((r) => setTimeout(r, 30));

describe('v1.2.69 P0: connection banner false alarm', () => {
  it('same account second socket coexists in a cloud chat (no 4009 eviction)', async () => {
    const { room, signup } = await wiredRoom();
    const alice = await signup('alice');
    const join = async (participantId: string) => {
      const ws = fakeWs();
      // Drive the DO's WS join path the way hibernation tests do:
      // register socket, then deliver the join frame.
      const state = (room as unknown as { state: { acceptWebSocket(ws: unknown): void } }).state;
      state.acceptWebSocket(ws);
      await (room as unknown as {
        webSocketMessage(ws: unknown, msg: string): Promise<void>;
      }).webSocketMessage(ws, JSON.stringify({
        type: 'join', roomCode: 'PTESTP064', participantId,
        displayName: 'alice', authToken: alice.token,
      }));
      return ws;
    };
    const first = await join('alice-tab-1');
    const second = await join('alice-pwa-1');
    // Neither socket was replaced: one login, two surfaces, no banner.
    expect(first.closes.map((c) => c.code)).not.toContain(4009);
    expect(second.closes.map((c) => c.code)).not.toContain(4009);
    const stateFrame = second.sent.map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === 'room-state');
    expect(stateFrame).toBeTruthy();
    // Participant list counts the account once.
    const participants = stateFrame?.participants as Array<{ displayName: string }>;
    expect(participants.filter((p) => p.displayName === 'alice')).toHaveLength(1);
    expect(stateFrame?.participantCount).toBe(1);
  });
});

describe('v1.2.69 P0: ticks tell the truth', () => {
  it('reply implies delivered+read on earlier messages (old ones too)', async () => {
    const { room } = await wiredRoom();
    await post(room, 'alice', { messageId: 'msg-old-0001', text: 'pehla' });
    await post(room, 'alice', { messageId: 'msg-old-0002', text: 'dusra' });
    // No receipt frames at all (lost / pre-ticks era): single tick.
    let msgs = await history(room, 'alice');
    expect((msgs[0].receipts as { read: Record<string, number> } | undefined)?.read?.bob).toBeUndefined();
    // Bob replies: that proves he received and read both.
    await post(room, 'bob', { messageId: 'msg-reply-01', text: 'jawab' });
    await tick();
    msgs = await history(room, 'alice');
    for (const id of ['msg-old-0001', 'msg-old-0002']) {
      const m = msgs.find((x) => x.messageId === id);
      const receipts = m?.receipts as { delivered: Record<string, number>; read: Record<string, number> };
      expect(receipts.delivered.bob, id).toBeGreaterThan(0);
      expect(receipts.read.bob, id).toBeGreaterThan(0);
    }
    // Bob's own reply is not stamped read by himself.
    const bobMsgs = await history(room, 'bob');
    const reply = bobMsgs.find((x) => x.messageId === 'msg-reply-01');
    expect((reply?.receipts as { read: Record<string, number> } | undefined)?.read?.bob).toBeUndefined();
  });

  it('fetching newest history stamps delivered (not read)', async () => {
    const { room } = await wiredRoom();
    await post(room, 'alice', { messageId: 'msg-hist-001', text: 'hello' });
    await history(room, 'bob'); // bob's app now holds it
    await tick();
    const msgs = await history(room, 'alice');
    const receipts = msgs[0].receipts as { delivered: Record<string, number>; read: Record<string, number> };
    expect(receipts.delivered.bob).toBeGreaterThan(0);
    expect(receipts.read.bob).toBeUndefined();
  });

  it('client re-stamps read on focus/visibility and infers from reply', () => {
    const hook = readFileSync('src/hooks/useRoomSocket.ts', 'utf8');
    expect(hook).toContain("document.addEventListener('visibilitychange', onVisible)");
    expect(hook).toContain("window.addEventListener('focus', onFocus)");
    expect(hook).toContain('Reply-implies-read, locally too');
  });
});

describe('v1.2.69 P0: honest title (no E2E claim for cloud chats)', () => {
  it('title/meta/manifest/tab title make no encrypted claim', () => {
    for (const path of ['index.html', 'public/manifest.json', 'src/hooks/useTabNotifications.ts']) {
      const src = readFileSync(path, 'utf8');
      expect(src, path).not.toContain('Private Encrypted Chat');
      expect(src, path).not.toContain('end-to-end encrypted live messages');
    }
    const html = readFileSync('index.html', 'utf8');
    expect(html).toContain('<title>VoidChat — Private Chat</title>');
    expect(html).toContain('not end-to-end encrypted');
    expect(html).toContain('encrypted code rooms are end-to-end encrypted');
  });
});
