import { describe, it, expect } from 'vitest';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

/** WS join must fail closed for known group/channel rooms: no token,
 *  garbage token, or a removed member must not receive room-state,
 *  and an unauthenticated join must not kick a live socket. */
const PW = 'long-enough-password';

function fakeWs() {
  const sent: Array<Record<string, unknown>> = [];
  const closes: number[] = [];
  return {
    sent, closes,
    ws: {
      send: (data: string) => { sent.push(JSON.parse(data) as Record<string, unknown>); },
      close: (code?: number) => { closes.push(code ?? 0); },
    },
  };
}

async function setup() {
  const auth = new AuthDurableObject(fakeState().state as never);
  const signup = async (username: string) => {
    const res = await auth.fetch(req('/signup', { body: { username, password: PW } }));
    return ((await res.json()) as { token: string }).token;
  };
  const aliceToken = await signup('alice');
  const created = await auth.fetch(req('/groups', { token: aliceToken, body: { name: 'Club' } }));
  const { group } = (await created.json()) as { group: { id: string; roomCode: string } };
  const env = { ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) } };
  const room = new RoomDurableObject(fakeState().state as never, env);
  await room.fetch(req('/init', { body: { roomCode: group.roomCode, mode: 'group', persistent: true } }));
  const join = (ws: unknown, participantId: string, authToken?: string) =>
    (room as unknown as { processMessage: (w: unknown, m: unknown) => Promise<boolean> })
      .processMessage(ws, { type: 'join', roomCode: group.roomCode, participantId, displayName: participantId, ...(authToken ? { authToken } : {}) });
  return { auth, aliceToken, group, room, join, signup };
}

describe('WS join authorization', () => {
  it('no token / garbage token cannot join a known group room', async () => {
    const { join } = await setup();
    for (const token of [undefined, 'garbage-token']) {
      const { ws, sent, closes } = fakeWs();
      expect(await join(ws, 'mallory-id', token)).toBe(false);
      expect(sent.some((m) => m.type === 'room-state')).toBe(false);
      expect(sent.some((m) => m.code === 'UNAUTHORIZED')).toBe(true);
      expect(closes).toContain(4003);
    }
  });

  it('member token joins; unauthenticated reuse of participantId does not kick them', async () => {
    const { join, aliceToken } = await setup();
    const alice = fakeWs();
    expect(await join(alice.ws, 'alice-id', aliceToken)).toBe(true);
    expect(alice.sent.some((m) => m.type === 'room-state')).toBe(true);
    const attacker = fakeWs();
    expect(await join(attacker.ws, 'alice-id')).toBe(false);
    expect(alice.closes).toHaveLength(0);
    // Legit reconnect with the same participantId replaces the zombie.
    const reconnect = fakeWs();
    expect(await join(reconnect.ws, 'alice-id', aliceToken)).toBe(true);
    expect(alice.closes).toContain(4009); // replaced: old client must not auto-reconnect
  });

  it('ad-hoc ephemeral code room still joins without a token', async () => {
    const auth = new AuthDurableObject(fakeState().state as never);
    const env = { ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) } };
    const room = new RoomDurableObject(fakeState().state as never, env);
    await room.fetch(req('/init', { body: { roomCode: 'ADHOC123', mode: 'private' } }));
    const { ws, sent } = fakeWs();
    const ok = await (room as unknown as { processMessage: (w: unknown, m: unknown) => Promise<boolean> })
      .processMessage(ws, { type: 'join', roomCode: 'ADHOC123', participantId: 'p1', displayName: 'P1' });
    expect(ok).toBe(true);
    expect(sent.some((m) => m.type === 'room-state')).toBe(true);
  });
});
