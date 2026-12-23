import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { validateStoredAttachment } from '../worker/validation.ts';

const PW = 'long-enough-password';
function fakeWs() {
  const sent: Array<Record<string, unknown>> = [];
  const closes: number[] = [];
  return { sent, closes, ws: { send: (d: string) => { sent.push(JSON.parse(d)); }, close: (c?: number) => { closes.push(c ?? 0); } } };
}
type Room = InstanceType<typeof RoomDurableObject>;
const proc = (room: Room, ws: unknown, m: unknown) =>
  (room as unknown as { processMessage: (w: unknown, x: unknown) => Promise<boolean> }).processMessage(ws, m);

async function groupSetup() {
  const auth = new AuthDurableObject(fakeState().state as never);
  const signup = async (u: string) => {
    const r = await auth.fetch(req('/signup', { body: { username: u, password: PW } }));
    return ((await r.json()) as { token: string }).token;
  };
  const aliceToken = await signup('alice');
  const bobToken = await signup('bob');
  const created = await auth.fetch(req('/groups', { token: aliceToken, body: { name: 'Club' } }));
  const { group } = (await created.json()) as { group: { id: string; roomCode: string; inviteCode: string } };
  await auth.fetch(req('/groups/join', { token: bobToken, body: { id: group.id, inviteCode: group.inviteCode } }));
  const env = { ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) } };
  const room = new RoomDurableObject(fakeState().state as never, env);
  await room.fetch(req('/init', { body: { roomCode: group.roomCode, mode: 'group', persistent: true } }));
  const join = (ws: unknown, pid: string, token?: string, displayName = pid) =>
    proc(room, ws, { type: 'join', roomCode: group.roomCode, participantId: pid, displayName, ...(token ? { authToken: token } : {}) });
  return { auth, aliceToken, bobToken, group, room, join };
}

describe('v1.1.3 participantId takeover', () => {
  it('another member reusing victim participantId is denied, victim stays', async () => {
    const { join, aliceToken, bobToken } = await groupSetup();
    const alice = fakeWs();
    expect(await join(alice.ws, 'alice-id', aliceToken)).toBe(true);
    const bob = fakeWs();
    expect(await join(bob.ws, 'alice-id', bobToken)).toBe(false);
    expect(alice.closes).toHaveLength(0);
    expect(bob.closes).toContain(4003);
    // Same user reconnect still replaces zombie.
    const again = fakeWs();
    expect(await join(again.ws, 'alice-id', aliceToken)).toBe(true);
    expect(alice.closes).toContain(4009); // replaced (v1.2.60): no auto-reconnect ping-pong
  });

  it('verified join cannot spoof displayName', async () => {
    const { join, bobToken } = await groupSetup();
    const bob = fakeWs();
    expect(await join(bob.ws, 'bob-id', bobToken, 'alice')).toBe(true);
    const state = bob.sent.find((m) => m.type === 'room-state') as { participants: Array<{ displayName: string }> };
    expect(state.participants.map((p) => p.displayName)).toContain('bob');
    expect(state.participants.map((p) => p.displayName)).not.toContain('alice');
  });

  it('anonymous ad-hoc reuse of live id denied; fresh id works', async () => {
    const auth = new AuthDurableObject(fakeState().state as never);
    const env = { ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) } };
    const room = new RoomDurableObject(fakeState().state as never, env);
    await room.fetch(req('/init', { body: { roomCode: 'ADHOC999', mode: 'private' } }));
    const a = fakeWs(); const b = fakeWs(); const c = fakeWs();
    expect(await proc(room, a.ws, { type: 'join', roomCode: 'ADHOC999', participantId: 'p1', displayName: 'P1' })).toBe(true);
    expect(await proc(room, b.ws, { type: 'join', roomCode: 'ADHOC999', participantId: 'p1', displayName: 'Evil' })).toBe(false);
    expect(a.closes).toHaveLength(0);
    expect(await proc(room, c.ws, { type: 'join', roomCode: 'ADHOC999', participantId: 'p2', displayName: 'P2' })).toBe(true);
  });
});

describe('v1.1.3 personal/saved bind branch', () => {
  it('adopting unbound room clears planted history and evicts anonymous live socket', async () => {
    const room = new RoomDurableObject(fakeState().state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'PTEST123456', mode: 'group' } }));
    const squatter = fakeWs();
    expect(await proc(room, squatter.ws, { type: 'join', roomCode: 'PTEST123456', participantId: 'sq1', displayName: 'alice' })).toBe(true);
    const bind = await room.fetch(req('/init', { body: { roomCode: 'PTEST123456', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));
    expect(bind.status).toBe(200);
    expect(squatter.closes).toContain(4003);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }));
    expect(((await hist.json()) as { count: number }).count).toBe(0);
    // Bound to a different pair now conflicts.
    const conflict = await room.fetch(req('/init', { body: { roomCode: 'PTEST123456', mode: 'private', allowedUsers: ['alice', 'carol'], persistent: true } }));
    // already persistent+bound: plain 409 re-open path, not adoption
    expect(conflict.status).toBe(409);
  });

  it('non-persistent bound room: different pair = conflict, same pair keeps history', async () => {
    const room = new RoomDurableObject(fakeState().state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'PTEST654321', mode: 'private', allowedUsers: ['alice', 'bob'] } }));
    const post = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: 'msg-12345678', text: 'hi' } }));
    expect(post.status).toBe(200);
    const bad = await room.fetch(req('/init', { body: { roomCode: 'PTEST654321', mode: 'private', allowedUsers: ['alice', 'carol'], persistent: true } }));
    expect(bad.status).toBe(409);
    expect(((await bad.json()) as { conflict?: boolean }).conflict).toBe(true);
    const good = await room.fetch(req('/init', { body: { roomCode: 'PTEST654321', mode: 'private', allowedUsers: ['bob', 'alice'], persistent: true } }));
    // Same pair re-open: plain 409 (index treats as success), no conflict flag.
    expect(good.status).toBe(409);
    expect(((await good.json()) as { conflict?: boolean }).conflict).toBeUndefined();
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }));
    expect(((await hist.json()) as { count: number }).count).toBe(1);
  });
});

describe('v1.1.3 attachment MIME server gate', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  it('rejects html/svg/exe, mismatch, non-base64, size lie; accepts png/mp3', () => {
    expect(validateStoredAttachment({ dataUrl: `data:text/html;base64,${png}`, type: 'text/html', size: 4, name: 'x' }).ok).toBe(false);
    expect(validateStoredAttachment({ dataUrl: `data:image/svg+xml;base64,${png}`, type: 'image/svg+xml', size: 4, name: 'x' }).ok).toBe(false);
    expect(validateStoredAttachment({ dataUrl: `data:image/png;base64,${png}`, type: 'text/html', size: 4, name: 'x' }).ok).toBe(false);
    expect(validateStoredAttachment({ dataUrl: 'data:image/png,hello', type: 'image/png', size: 5, name: 'x' }).ok).toBe(false);
    expect(validateStoredAttachment({ dataUrl: `data:image/png;base64,${png}`, type: 'image/png', size: 999999, name: 'x' }).ok).toBe(false);
    expect(validateStoredAttachment({ dataUrl: `data:image/png;base64,${png}`, type: 'image/png', size: 4, name: 'a/b.png' })).toMatchObject({ ok: true, name: 'a_b.png', size: 4 });
    const mp3 = Buffer.from('ID3\x03\x00\x00\x00').toString('base64');
    expect(validateStoredAttachment({ dataUrl: `data:audio/mpeg;base64,${mp3}`, type: 'audio/mpeg', size: 7, name: 's.mp3' }).ok).toBe(true);
    // Signature gate: PNG bytes renamed .mp3 are now refused.
    expect(validateStoredAttachment({ dataUrl: `data:audio/mpeg;base64,${png}`, type: 'audio/mpeg', size: 4, name: 's.mp3' }).ok).toBe(false);
  });

  it('/post with bad attachment stores nothing (text not stored either)', async () => {
    const room = new RoomDurableObject(fakeState().state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'STEST123456', mode: 'group', allowedUsers: ['alice'], persistent: true } }));
    const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    const exe = Buffer.from([0x4d, 0x5a, 0x00, 0x00]).toString('base64');
    const bad = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: 'msg-badatt01', text: 'hi', attachment: { dataUrl: `data:text/html;base64,${exe}`, type: 'text/html', size: 4, name: 'x.html' } } }));
    expect(bad.status).toBe(400);
    const good = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: 'msg-goodatt1', text: '', attachment: { dataUrl: `data:image/png;base64,${png2}`, type: 'image/png', size: 4, name: 'x.png' } } }));
    expect(good.status).toBe(200);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }));
    expect(((await hist.json()) as { count: number }).count).toBe(1);
  });
});

describe('v1.1.3 caps + retry guards', () => {
  it('poll same-option vote is a no-op (version unchanged)', async () => {
    const room = new RoomDurableObject(fakeState().state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'GTEST123456', mode: 'group', allowedUsers: ['alice'], persistent: true } }));
    const created = await room.fetch(req('/poll', { headers: { 'X-Username': 'alice' }, body: { question: 'Q?', options: ['a', 'b'], requestId: 'poll-req-1234' } }));
    const { poll } = (await created.json()) as { poll: { id: string } };
    const v1 = await room.fetch(req('/poll-vote', { headers: { 'X-Username': 'alice' }, body: { pollId: poll.id, option: 0 } }));
    const v2 = await room.fetch(req('/poll-vote', { headers: { 'X-Username': 'alice' }, body: { pollId: poll.id, option: 0 } }));
    const p1 = ((await v1.json()) as { poll: { version: number; votes: number[] } }).poll;
    const p2 = ((await v2.json()) as { poll: { version: number; votes: number[] } }).poll;
    expect(p2.version).toBe(p1.version);
    expect(p2.votes).toEqual([1, 0]);
  });

  it('stored retry branch precedes recipient logic; typing-stop throttle present', () => {
    const hook = readFileSync('src/hooks/useRoomSocket.ts', 'utf8');
    const retry = hook.slice(hook.indexOf('const retrySendMessage'));
    expect(retry.indexOf('if (storedChat)')).toBeGreaterThan(-1);
    expect(retry.indexOf('if (storedChat)')).toBeLessThan(retry.indexOf('const currentIds'));
    const room = readFileSync('worker/room-do.ts', 'utf8');
    expect(room).toContain('lastTypingStopBroadcast');
  });
});
