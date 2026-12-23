import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, fakeWs, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

/** v1.2.22: WS block gate — HTTP writes froze after a block but an
 *  already-open socket kept relaying live E2E frames, and a blocked
 *  peer could fresh-join with the deterministic P-code. Plus PWA
 *  notifications via the service worker (Android constructor throws). */
const PW = 'long-enough-password';
const CODE = 'P0123456789A';

async function setup() {
  const auth = new AuthDurableObject(fakeState().state as never);
  const signup = async (username: string) => {
    const res = await auth.fetch(req('/signup', { body: { username, password: PW } }));
    return ((await res.json()) as { token: string }).token;
  };
  const aliceToken = await signup('alice');
  const bobToken = await signup('bob');
  const env = { ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) } };
  const room = new RoomDurableObject(fakeState().state as never, env);
  await room.fetch(req('/init', { body: { roomCode: CODE, mode: 'private', persistent: true, allowedUsers: ['alice', 'bob'] } }));
  const send = (ws: unknown, msg: unknown) =>
    (room as unknown as { processMessage: (w: unknown, m: unknown) => Promise<boolean> }).processMessage(ws, msg);
  const join = (ws: unknown, id: string, token: string) =>
    send(ws, { type: 'join', roomCode: CODE, participantId: id, displayName: id, authToken: token });
  const message = (ws: unknown, id: string, messageId: string, plainText?: string) =>
    send(ws, { type: 'message', roomCode: CODE, senderId: id, messageId, iv: 'aXY=', ciphertext: 'Y2lwaGVy', timestamp: Date.now(), ...(plainText ? { plainText } : {}) });
  const expireCache = () => {
    const r = room as unknown as { blockCache: { at: number } | null };
    if (r.blockCache) r.blockCache.at -= 6000;
  };
  return { auth, aliceToken, bobToken, room, join, message, send, expireCache };
}

const frames = (ws: ReturnType<typeof fakeWs>) => ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);

describe('v1.2.22 WS block gate', () => {
  it('unblocked personal relay works; crafted private plainText is not stored', async () => {
    const { room, join, message, aliceToken, bobToken } = await setup();
    const alice = fakeWs(); const bob = fakeWs();
    expect(await join(alice, 'alice-id', aliceToken)).toBe(true);
    expect(await join(bob, 'bob-id', bobToken)).toBe(true);
    expect(await message(alice, 'alice-id', 'm1', 'planted history text')).toBe(true);
    expect(frames(bob).some((f) => f.type === 'message' && f.messageId === 'm1')).toBe(true);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'bob' } }));
    const body = (await hist.json()) as { messages?: Array<{ plainText?: unknown }> };
    expect(JSON.stringify(body)).not.toContain('planted history text');
  });

  it('block after join stops relay + storage; peer-blocked sender socket closes 4003', async () => {
    const { auth, room, join, message, aliceToken, bobToken, expireCache } = await setup();
    const alice = fakeWs(); const bob = fakeWs();
    await join(alice, 'alice-id', aliceToken);
    await join(bob, 'bob-id', bobToken);
    await auth.fetch(req('/profile', { token: aliceToken, body: { block: 'bob' } }));
    expireCache(); // 5s cache TTL: block lands within one TTL window
    expect(await message(bob, 'bob-id', 'm2')).toBe(false);
    expect(frames(alice).some((f) => f.messageId === 'm2')).toBe(false);
    expect(frames(bob).some((f) => f.code === 'UNAUTHORIZED' && f.messageId === 'm2')).toBe(true);
    expect(bob.closes.map((c) => c.code)).toContain(4003);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }));
    expect(JSON.stringify(await hist.json())).not.toContain('m2');
  });

  it('blocked peer cannot fresh-join; sender who blocked peer keeps socket', async () => {
    const { auth, join, message, aliceToken, bobToken, expireCache } = await setup();
    const alice = fakeWs(); const bob = fakeWs();
    await join(alice, 'alice-id', aliceToken);
    await join(bob, 'bob-id', bobToken);
    await auth.fetch(req('/profile', { token: aliceToken, body: { block: 'bob' } }));
    expireCache();
    // Alice blocked bob: her own sends reject but socket stays for unblock.
    expect(await message(alice, 'alice-id', 'm3')).toBe(false);
    expect(alice.closes).toHaveLength(0);
    // Bob fresh-join denied despite knowing the P-code.
    const bob2 = fakeWs();
    expect(await join(bob2, 'bob-id-2', bobToken)).toBe(false);
    expect(frames(bob2).some((f) => f.type === 'room-state')).toBe(false);
    expect(bob2.closes.map((c) => c.code)).toContain(4003);
  });

  it('typing does not leak across a block', async () => {
    const { auth, join, send, aliceToken, bobToken, expireCache } = await setup();
    const alice = fakeWs(); const bob = fakeWs();
    await join(alice, 'alice-id', aliceToken);
    await join(bob, 'bob-id', bobToken);
    await auth.fetch(req('/profile', { token: bobToken, body: { block: 'alice' } }));
    expireCache();
    const before = alice.sent.length;
    await send(bob, { type: 'typing', roomCode: CODE, senderId: 'bob-id', isTyping: true });
    expect(alice.sent.length).toBe(before);
  });
});

describe('v1.2.22 PWA notification + touch targets', () => {
  it('notifications go through SW showNotification with constructor fallback', () => {
    const hook = readFileSync('src/hooks/useTabNotifications.ts', 'utf8');
    expect(hook).toContain('reg.showNotification');
    expect(hook).toContain('getNotifications');
    const sw = readFileSync('public/sw.js', 'utf8');
    expect(sw).toContain('notificationclick');
    expect(sw).toContain('openWindow');
  });

  it('version is 1.2.78 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.78'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.78"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.78');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.78'");
  });
});
