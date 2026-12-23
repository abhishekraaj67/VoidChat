import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, fakeWs, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { toAttachment, fromAttachment } from '../worker/session-attachment.ts';

// v1.2.16: WS hibernation atomic migration — acceptWebSocket +
// webSocketMessage/Close/Error + auto-response ping/pong, prune
// auto-ping liveness, alarm close-all (incl. pre-join), dead-socket
// close so nothing resurrects. Plus: scheduled double-queue guard,
// JoinRoom retry, story limit aligned to server 200, light call cyan.

const tick = () => new Promise((r) => setTimeout(r, 0));

async function adhocRoom() {
  const fake = fakeState();
  const room = new RoomDurableObject(fake.state as never, {});
  const res = await room.fetch(req('/init', { body: { roomCode: 'ADHOC123', mode: 'group' } }));
  expect(res.status).toBe(200);
  return { fake, room };
}

function joinFrame(id: string) {
  return JSON.stringify({ type: 'join', roomCode: 'ADHOC123', participantId: id, displayName: id });
}

describe('v1.2.16 hibernation atomic', () => {
  it('registers exact auto-response ping/pong pair', async () => {
    const { fake } = await adhocRoom();
    expect(fake.autoResponse).toEqual({ request: '{"type":"ping"}', response: '{"type":"pong"}' });
  });

  it('join via webSocketMessage sets attachment; wake session works without re-join', async () => {
    const { fake, room } = await adhocRoom();
    const alice = fakeWs(); const bob = fakeWs();
    fake.state.acceptWebSocket(alice); fake.state.acceptWebSocket(bob);
    await room.webSocketMessage(alice as never, joinFrame('alice'));
    await room.webSocketMessage(bob as never, joinFrame('bob'));
    expect(fromAttachment(alice.attachment)?.participantId).toBe('alice');

    // Wake: fresh DO over same state; alice types without re-joining.
    const woken = new RoomDurableObject(fake.state as never, {});
    await tick();
    bob.sent.length = 0;
    await woken.webSocketMessage(alice as never,
      JSON.stringify({ type: 'typing', roomCode: 'ADHOC123', senderId: 'alice', isTyping: true }));
    expect(bob.sent.some((f) => f.includes('"typing"'))).toBe(true);
  });

  it('webSocketClose + webSocketError broadcast peer-left only once', async () => {
    const { fake, room } = await adhocRoom();
    const alice = fakeWs(); const bob = fakeWs();
    fake.state.acceptWebSocket(alice); fake.state.acceptWebSocket(bob);
    await room.webSocketMessage(alice as never, joinFrame('alice'));
    await room.webSocketMessage(bob as never, joinFrame('bob'));
    bob.sent.length = 0;
    await room.webSocketClose(alice as never, 1006, '');
    await room.webSocketError(alice as never);
    const left = bob.sent.filter((f) => f.includes('"peer-left"'));
    expect(left).toHaveLength(1);
    // 1006 sanitized to 1000 on the wire echo.
    expect(alice.closes[0]?.code).toBe(1000);
  });

  it('awake-DO prune does not kick a peer that only auto-pings', async () => {
    const { fake, room } = await adhocRoom();
    const alice = fakeWs();
    fake.state.acceptWebSocket(alice);
    await room.webSocketMessage(alice as never, joinFrame('alice'));
    // Simulate 10 idle minutes in-memory, but auto-pong just answered.
    const sessions = (room as unknown as { sessions: Map<unknown, { lastSeenAt: number }> }).sessions;
    sessions.get(alice)!.lastSeenAt = Date.now() - 600_000;
    alice.autoResponseAt = new Date();
    const info = await (await room.fetch(req('/info'))).json() as { participantCount: number };
    expect(info.participantCount).toBe(1);
    expect(alice.closes).toHaveLength(0);
  });

  it('alarm closes hibernated AND pre-join sockets with 4000', async () => {
    const { fake, room } = await adhocRoom();
    const alice = fakeWs(); const preJoin = fakeWs();
    fake.state.acceptWebSocket(alice); fake.state.acceptWebSocket(preJoin);
    await room.webSocketMessage(alice as never, joinFrame('alice'));
    (room as unknown as { lastActiveAt: number }).lastActiveAt = Date.now() - 16 * 60_000;
    await room.alarm();
    expect(alice.closes.some((c) => c.code === 4000)).toBe(true);
    expect(preJoin.closes.some((c) => c.code === 4000)).toBe(true);
  });

  it('toAttachment output always passes fromAttachment (caps)', () => {
    const att = toAttachment({
      participant: { id: 'x'.repeat(100), displayName: 'y'.repeat(100), joinedAt: 1 },
      verifiedUsername: 'z'.repeat(100), canPost: true,
      lastSeenAt: 1, lastTypingBroadcast: 0, lastTypingStopBroadcast: 0,
    });
    expect(fromAttachment(att)).not.toBeNull();
  });

  it('source guards: acceptWebSocket + handlers + dead-socket close', () => {
    const src = readFileSync('worker/room-do.ts', 'utf8');
    expect(src).toContain('this.state.acceptWebSocket(ws as WebSocket)');
    expect(src).toContain('async webSocketMessage');
    expect(src).toContain('async webSocketClose');
    expect(src).toContain('async webSocketError');
    expect(src).toContain("ws.close(1011, 'Send failed')");
    expect(src).toContain('WebSocketRequestResponsePair');
  });
});

describe('v1.2.16 small fixes', () => {
  it('scheduled send has an in-flight guard', () => {
    const src = readFileSync('src/client/components/MessageInput.tsx', 'utf8');
    expect(src).toContain('schedBusyRef');
    expect(src).toContain('if (schedBusyRef.current) return;');
  });
  it('JoinRoom error has Retry and uses keyboard-safe app height', () => {
    const src = readFileSync('src/client/pages/JoinRoomPage.tsx', 'utf8');
    expect(src).toContain('Retry');
    expect(src).toContain('min-h-[var(--app-height,100dvh)]');
    expect(src).not.toContain('min-h-screen');
  });
  it('story limit matches server cap 200 everywhere', () => {
    const src = readFileSync('src/client/pages/LandingPage.tsx', 'utf8');
    expect(src).toContain('maxLength={200}');
    expect(src).not.toContain('280');
  });
  it('light mode keeps call-screen cyan bright on dark surface', () => {
    const css = readFileSync('src/index.css', 'utf8');
    expect(css).toContain('.text-cyan-300, .text-cyan-400) { color: #67E8F9');
    expect(css).toContain('[class~="bg-black/40"].text-cyan-300');
  });
});
