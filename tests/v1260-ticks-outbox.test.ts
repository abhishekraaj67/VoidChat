import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeState, fakeWs, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { computeTickStatus, mergeReceipts, receiptInfoRows, sanitizeReceipts } from '../src/utils/receipts.ts';
import {
  normalizeOutbox, enqueueOutbox, failOutboxItem, rearmOutboxItem,
  dueOutboxItems, isRetryableSendError, MAX_OUTBOX_ATTEMPTS, type OutboxItem,
} from '../src/utils/outbox.ts';

// v1.2.69: WhatsApp-style ticks + offline outbox + room-full P0 fix.
// Semantics: single = server stored, double = EVERY other member
// delivered, blue = EVERY other member read. Read receipts are
// reciprocal (off = no blue either way).

const PW = 'long-enough-password';

async function setup() {
  const auth = new AuthDurableObject(fakeState().state as never);
  const signup = async (username: string) => {
    const res = await auth.fetch(req('/signup', { body: { username, password: PW } }));
    return { username, token: ((await res.json()) as { token: string }).token };
  };
  const alice = await signup('alice');
  const bob = await signup('bob');
  const carol = await signup('carol');
  const env = { ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) } };
  const makeRoom = async (code: string, users: string[], mode: 'private' | 'group' = 'private') => {
    const room = new RoomDurableObject(fakeState().state as never, env);
    await room.fetch(req('/init', { body: { roomCode: code, mode, allowedUsers: users, persistent: true } }));
    return room;
  };
  const setReceipts = async (token: string, on: boolean) => {
    const res = await auth.fetch(req('/profile', {
      token, body: { privacy: { lastSeen: 'everyone', photo: 'everyone', readReceipts: on } },
    }));
    expect(res.status).toBe(200);
  };
  return { auth, alice, bob, carol, env, makeRoom, setReceipts };
}

type Room = RoomDurableObject;
const post = (room: Room, user: string, messageId: string, text = 'hello') =>
  room.fetch(req('/post', { headers: { 'X-Username': user }, body: { messageId, text, timestamp: Date.now() } }));
const history = async (room: Room, user: string) =>
  (await (await room.fetch(req('/history', { headers: { 'X-Username': user } }))).json()) as {
    messages: Array<{ messageId: string; senderName: string; receipts?: { delivered: Record<string, number>; read: Record<string, number> } }>;
    members?: string[]; readReceiptsOn?: boolean;
  };
const receipt = (room: Room, user: string, kind: 'delivered' | 'read', messageId: string) =>
  room.fetch(req('/receipts', { headers: { 'X-Username': user }, body: { kind, messageId } }));
const tickOf = async (room: Room, sender: string, messageId: string, readReceiptsOn = true) => {
  const h = await history(room, sender);
  const msg = h.messages.find((m) => m.messageId === messageId);
  const others = (h.members || []).filter((u) => u !== sender);
  return computeTickStatus({ base: 'sent', others, receipts: msg?.receipts, readReceiptsOn });
};

describe('v1.2.69 ticks: 1:1 acceptance', () => {
  it('B offline = single, B delivered = double, B reads = blue; reload keeps state', async () => {
    const { makeRoom } = await setup();
    const room = await makeRoom('TICKROOM01', ['alice', 'bob']);
    expect((await post(room, 'alice', 'msg-tick-0001')).status).toBe(200);
    // B offline: nothing stamped yet.
    expect(await tickOf(room, 'alice', 'msg-tick-0001')).toBe('sent');
    // B's app loads the chat: delivered.
    expect((await receipt(room, 'bob', 'delivered', 'msg-tick-0001')).status).toBe(200);
    expect(await tickOf(room, 'alice', 'msg-tick-0001')).toBe('delivered');
    // B opens the chat: read (blue). History (reload) carries it.
    expect((await receipt(room, 'bob', 'read', 'msg-tick-0001')).status).toBe(200);
    expect(await tickOf(room, 'alice', 'msg-tick-0001')).toBe('read');
    const h = await history(room, 'alice');
    expect(h.members).toEqual(['alice', 'bob']);
    expect(h.readReceiptsOn).toBe(true);
    const rows = receiptInfoRows(['bob'], h.messages[0].receipts);
    expect(rows[0].deliveredAt).toBeGreaterThan(0);
    expect(rows[0].readAt).toBeGreaterThan(0);
  });

  it('receipts are sender-only in history; cursor covers older messages', async () => {
    const { makeRoom } = await setup();
    const room = await makeRoom('TICKROOM02', ['alice', 'bob']);
    await post(room, 'alice', 'msg-tick-0002', 'one');
    await post(room, 'alice', 'msg-tick-0003', 'two');
    await receipt(room, 'bob', 'read', 'msg-tick-0003');
    // Older message covered by the cursor too.
    expect(await tickOf(room, 'alice', 'msg-tick-0002')).toBe('read');
    // Bob never sees receipts on Alice's messages.
    const bobView = await history(room, 'bob');
    expect(bobView.messages.every((m) => m.receipts === undefined)).toBe(true);
    // Outsider cannot stamp.
    expect((await receipt(room, 'mallory', 'read', 'msg-tick-0003')).status).toBe(403);
    // Unknown cursor is a clean 404, not a crash.
    expect((await receipt(room, 'bob', 'read', 'msg-nope-0000')).status).toBe(404);
  });

  it('read receipts off: no blue either way, delivered still works', async () => {
    const { makeRoom, setReceipts, bob, alice } = await setup();
    const room = await makeRoom('TICKROOM03', ['alice', 'bob']);
    await setReceipts(bob.token, false);
    await post(room, 'alice', 'msg-tick-0004');
    await receipt(room, 'bob', 'read', 'msg-tick-0004');
    // Reader off: read never recorded, delivered is.
    expect(await tickOf(room, 'alice', 'msg-tick-0004')).toBe('delivered');
    // Sender off: even a willing reader's read is not recorded.
    await setReceipts(bob.token, true);
    await setReceipts(alice.token, false);
    await post(room, 'alice', 'msg-tick-0005');
    // Fresh room DO would cache privacy 30s; the profile change above
    // lands within the cache window of the first lookup, so use a
    // message from bob->alice direction for the reciprocal display
    // rule instead: alice off means alice's own view never blues.
    await post(room, 'bob', 'msg-tick-0006');
    await receipt(room, 'alice', 'read', 'msg-tick-0006');
    expect(await tickOf(room, 'bob', 'msg-tick-0006')).toBe('delivered');
    // Display rule: my receipts off caps my own tick at delivered.
    expect(computeTickStatus({
      base: 'sent', others: ['bob'],
      receipts: { delivered: { bob: 1 }, read: { bob: 2 } }, readReceiptsOn: false,
    })).toBe('delivered');
  });

  it('group: double/blue wait for EVERY member; info lists partial progress', async () => {
    const { makeRoom } = await setup();
    const room = await makeRoom('TICKROOM04', ['alice', 'bob', 'carol'], 'group');
    await post(room, 'alice', 'msg-tick-0007');
    await receipt(room, 'bob', 'read', 'msg-tick-0007');
    expect(await tickOf(room, 'alice', 'msg-tick-0007')).toBe('sent');
    await receipt(room, 'carol', 'delivered', 'msg-tick-0007');
    expect(await tickOf(room, 'alice', 'msg-tick-0007')).toBe('delivered');
    await receipt(room, 'carol', 'read', 'msg-tick-0007');
    expect(await tickOf(room, 'alice', 'msg-tick-0007')).toBe('read');
    const h = await history(room, 'alice');
    const rows = receiptInfoRows(['bob', 'carol'], h.messages[0].receipts);
    expect(rows.map((r) => r.user).sort()).toEqual(['bob', 'carol']);
    expect(rows.every((r) => r.readAt)).toBe(true);
  });

  it('saved messages: single tick only (no other member)', () => {
    expect(computeTickStatus({
      base: 'sent', others: [],
      receipts: { delivered: {}, read: {} }, readReceiptsOn: true,
    })).toBe('sent');
  });

  it('merge is monotonic: first stamp wins, read implies delivered', () => {
    const first = mergeReceipts(undefined, { read: { bob: 100 } });
    expect(first.receipts).toEqual({ delivered: { bob: 100 }, read: { bob: 100 } });
    const again = mergeReceipts(first.receipts, { delivered: { bob: 200 }, read: { bob: 300 } });
    expect(again.changed).toBe(false);
    expect(again.receipts.read.bob).toBe(100);
    expect(sanitizeReceipts({ read: { BOB: 5 }, delivered: 'junk' }))
      .toEqual({ delivered: { bob: 5 }, read: { bob: 5 } });
  });
});

describe('v1.2.69 offline outbox', () => {
  const item = (over: Partial<OutboxItem> = {}): OutboxItem => ({
    id: 'msg-outbox-01', roomCode: 'ROOM1', owner: 'alice', text: 'hi',
    timestamp: 1000, attempts: 0, state: 'pending', nextRetryAt: 0, ...over,
  });

  it('network kill: queue, backoff, auto-retry due, no duplicate id', async () => {
    const { makeRoom } = await setup();
    const room = await makeRoom('TICKROOM05', ['alice', 'bob']);
    // Send lands but the response is "lost": client queues + retries
    // with the same id; server dedupes.
    expect((await post(room, 'alice', 'msg-outbox-01', 'hi')).status).toBe(200);
    const retry = await post(room, 'alice', 'msg-outbox-01', 'hi');
    expect(((await retry.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    const h = await history(room, 'bob');
    expect(h.messages.filter((m) => m.messageId === 'msg-outbox-01')).toHaveLength(1);

    let queue = enqueueOutbox([], item()) || [];
    queue = enqueueOutbox(queue, item()) || []; // same id replaces
    expect(queue).toHaveLength(1);
    const failedOnce = failOutboxItem(queue[0], 10_000, true);
    expect(failedOnce.state).toBe('pending');
    expect(failedOnce.nextRetryAt).toBeGreaterThan(10_000);
    expect(dueOutboxItems([failedOnce], 'ROOM1', 10_000)).toHaveLength(0);
    expect(dueOutboxItems([failedOnce], 'ROOM1', failedOnce.nextRetryAt)).toHaveLength(1);
    // Manual Retry re-arms immediately.
    expect(rearmOutboxItem(failedOnce).nextRetryAt).toBe(0);
  });

  it('permanent 4xx never queues; exhausted attempts flip to failed', () => {
    expect(isRetryableSendError(undefined)).toBe(true);
    expect(isRetryableSendError(500)).toBe(true);
    expect(isRetryableSendError(429)).toBe(true);
    expect(isRetryableSendError(400)).toBe(false);
    expect(isRetryableSendError(403)).toBe(false);
    expect(failOutboxItem(item(), 0, false).state).toBe('failed');
    let it2 = item();
    for (let i = 0; i < MAX_OUTBOX_ATTEMPTS; i += 1) it2 = failOutboxItem(it2, 0, true);
    expect(it2.state).toBe('failed');
  });

  it('normalize drops other-account and malformed items', () => {
    const { items } = normalizeOutbox([
      item(), item({ id: 'msg-outbox-02', owner: 'bob' }),
      { junk: true }, item({ id: 'bad id!' }),
    ], 'alice');
    expect(items).toHaveLength(1);
    expect(items[0].owner).toBe('alice');
  });
});

describe('v1.2.69 room-full P0: own sockets never fill the room', () => {
  it('reconnect/new tab of same account coexists (no false banner), peer stays, live flows', async () => {
    const { auth, alice, bob, env } = await setup();
    const room = new RoomDurableObject(fakeState().state as never, env);
    await room.fetch(req('/init', {
      body: { roomCode: 'P0123456789A', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true },
    }));
    const join = (ws: unknown, participantId: string, token: string) =>
      (room as unknown as { processMessage: (w: unknown, m: unknown) => Promise<boolean> })
        .processMessage(ws, { type: 'join', roomCode: 'P0123456789A', participantId, displayName: 'x', authToken: token });

    const aliceOld = fakeWs();
    const bobWs = fakeWs();
    expect(await join(aliceOld, 'alice-tab-1', alice.token)).toBe(true);
    expect(await join(bobWs, 'bob-tab-1', bob.token)).toBe(true);
    // Alice reloads / opens a second tab: fresh participantId, room
    // "already has 2 participants" before the fix.
    const aliceNew = fakeWs();
    expect(await join(aliceNew, 'alice-tab-2', alice.token)).toBe(true);
    const frames = aliceNew.sent.map((f) => JSON.parse(f) as { type: string; code?: string });
    expect(frames.some((f) => f.type === 'room-state')).toBe(true);
    expect(frames.some((f) => f.code === 'ROOM_FULL')).toBe(false);
    // v1.2.69: own sockets coexist in cloud chats — eviction made a
    // single login (browser + PWA) show a false "another tab" banner.
    // Nobody is closed; identity limit still guards the room.
    expect(aliceOld.closes).toHaveLength(0);
    expect(bobWs.closes).toHaveLength(0);
    // Live message reaches both of alice's sockets (and bob).
    await post(room, 'bob', 'msg-live-0001', 'live!');
    expect(aliceNew.sent.some((f) => f.includes('msg-live-0001'))).toBe(true);
    expect(aliceOld.sent.some((f) => f.includes('msg-live-0001'))).toBe(true);
    void auth;
  });

  it('a genuine third identity still gets ROOM_FULL with retryable close 4008', async () => {
    const { alice, bob, carol, env } = await setup();
    const room = new RoomDurableObject(fakeState().state as never, env);
    await room.fetch(req('/init', { body: { roomCode: 'ADHOCFULL1', mode: 'private' } }));
    const join = (ws: unknown, participantId: string, token?: string) =>
      (room as unknown as { processMessage: (w: unknown, m: unknown) => Promise<boolean> })
        .processMessage(ws, { type: 'join', roomCode: 'ADHOCFULL1', participantId, displayName: participantId, ...(token ? { authToken: token } : {}) });
    expect(await join(fakeWs(), 'alice-1', alice.token)).toBe(true);
    expect(await join(fakeWs(), 'bob-1', bob.token)).toBe(true);
    const carolWs = fakeWs();
    expect(await join(carolWs, 'carol-1', carol.token)).toBe(false);
    const frames = carolWs.sent.map((f) => JSON.parse(f) as { code?: string });
    expect(frames.some((f) => f.code === 'ROOM_FULL')).toBe(true);
    expect(carolWs.closes.map((c) => c.code)).toContain(4008);
  });

  it('client wiring: 4009 terminal-friendly, ROOM_FULL retries, resync on rejoin', () => {
    const hook = readFileSync('src/hooks/useRoomSocket.ts', 'utf8');
    expect(hook).toContain('event.code === 4009');
    expect(hook).toContain('opened in another tab or device');
    expect(hook).toContain("frame.code === 'ROOM_FULL'");
    expect(hook).toContain('resyncHistoryRef.current()');
    expect(hook).toContain('voidchat-outbox');
    expect(hook).toContain("type: 'stored-receipt'");
    const storage = readFileSync('src/utils/storage.ts', 'utf8');
    expect(storage).toContain("'voidchat-outbox'");
  });
});

describe('v1.2.69 honest labels + version', () => {
  it('cloud files do not claim encryption; stored chat info is honest', () => {
    const chatArea = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(chatArea).toContain("isEncrypted ? (");
    expect(chatArea).toContain('fileKindLabel}</span>');
    const page = readFileSync('src/client/pages/ChatRoomPage.tsx', 'utf8');
    expect(page).toContain('isEncrypted={crypto.isEncrypted && !storedChat}');
    const info = readFileSync('src/client/components/GroupInfoPanel.tsx', 'utf8');
    expect(info).toContain('not end-to-end encrypted');
    const settings = readFileSync('src/client/components/SettingsPanel.tsx', 'utf8');
    expect(settings).toContain('Read receipts');
  });

  it('version is 1.2.90 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.90'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.90"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.90');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.90'");
  });
});
