import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { unreadFromMessages } from '../worker/index.ts';
import { withServerInboxPreviews } from '../src/utils/inbox-preview.ts';
import { fakeState } from './do-fake.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

function req(p: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  return new Request(`https://do${p}`, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

async function signup(auth: AuthDurableObject, username: string) {
  const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

describe('v1.2.37 server personal registry + read markers', () => {
  it('personal open registers both directions; registry is auth-gated and per-user', async () => {
    const { state } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const alice = await signup(auth, 'Alice');
    const bob = await signup(auth, 'Bob');
    await signup(auth, 'Carol');

    expect((await auth.fetch(req('/personal-registry'))).status).toBe(401);

    const reg = await auth.fetch(req('/personal-register', { body: { a: 'alice', b: 'bob' } }));
    expect(reg.status).toBe(200);
    const alicePeers = await (await auth.fetch(req('/personal-registry', { token: alice }))).json() as { peers: string[] };
    const bobPeers = await (await auth.fetch(req('/personal-registry', { token: bob }))).json() as { peers: string[] };
    // Display case of the peer account is preserved.
    expect(alicePeers.peers).toEqual(['Bob']);
    expect(bobPeers.peers).toEqual(['Alice']);

    // One-way backfill grows only the caller's list.
    await auth.fetch(req('/personal-register', { body: { a: 'alice', b: 'carol', oneWay: true } }));
    const after = await (await auth.fetch(req('/personal-registry', { token: alice }))).json() as { peers: string[] };
    expect(after.peers).toContain('Carol');

    // Unknown/self/invalid pairs never register.
    expect((await auth.fetch(req('/personal-register', { body: { a: 'alice', b: 'ghost_user' } }))).status).toBe(404);
    expect((await auth.fetch(req('/personal-register', { body: { a: 'alice', b: 'alice' } }))).status).toBe(400);
    expect((await auth.fetch(req('/personal-register', { body: { a: 'alice', b: '../etc' } }))).status).toBe(400);
  });

  it('blocked pairs cannot register (either direction)', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    await signup(auth, 'alice');
    await signup(auth, 'bob');
    const acc = map.get('user:bob') as { blocked?: string[] };
    acc.blocked = ['alice'];
    map.set('user:bob', acc);
    expect((await auth.fetch(req('/personal-register', { body: { a: 'alice', b: 'bob' } }))).status).toBe(403);
    expect([...map.keys()].some((k) => k.startsWith('personal:'))).toBe(false);
  });

  it('read marker is auth-gated, validated, monotonic and future-clamped', async () => {
    const { state } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const alice = await signup(auth, 'alice');

    expect((await auth.fetch(req('/read-marker', { body: { key: 'personal:bob', ts: 1000 } }))).status).toBe(401);
    expect((await auth.fetch(req('/read-marker', { token: alice, body: { key: 'evil:key', ts: 1000 } }))).status).toBe(400);
    expect((await auth.fetch(req('/read-marker', { token: alice, body: { key: 'personal:bob', ts: -5 } }))).status).toBe(400);

    await auth.fetch(req('/read-marker', { token: alice, body: { key: 'personal:bob', ts: 5000 } }));
    // Stale device cannot move it backwards.
    const back = await (await auth.fetch(req('/read-marker', { token: alice, body: { key: 'personal:bob', ts: 3000 } }))).json() as { ts: number };
    expect(back.ts).toBe(5000);
    // Far-future sender clock is clamped near now.
    const future = await (await auth.fetch(req('/read-marker', {
      token: alice, body: { key: 'group:g1', ts: Date.now() + 365 * 24 * 3600_000 },
    }))).json() as { ts: number };
    expect(future.ts).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 1000);

    const markers = await (await auth.fetch(req('/read-markers', { token: alice }))).json() as { markers: Record<string, number> };
    expect(markers.markers['personal:bob']).toBe(5000);
    expect((await auth.fetch(req('/read-markers'))).status).toBe(401);
  });

  it('unread counts only incoming previewable messages after the marker; no marker = no guess', () => {
    const msgs = [
      { senderName: 'Bob', plainText: 'old', timestamp: 1000 },
      { senderName: 'Alice', plainText: 'mine', timestamp: 6000 },
      { senderName: 'Bob', plainText: 'new one', timestamp: 7000 },
      { senderName: 'Bob', plainText: 'deleted', timestamp: 8000, deleted: true },
      { senderName: 'Bob', plainText: null, timestamp: 9000 },
      { senderName: 'Bob', plainText: '', timestamp: 10000, isVoiceNote: true },
    ];
    expect(unreadFromMessages(msgs, 'alice', undefined)).toBeUndefined();
    expect(unreadFromMessages(msgs, 'alice', 5000)).toEqual({ count: 2, capped: false });
    expect(unreadFromMessages(msgs, 'alice', 20000)).toEqual({ count: 0, capped: false });
  });

  it('server unread wins at equal/newer seed; fresher local preview keeps local badge', () => {
    const local = { 'personal:bob': { text: 'Bob: hi', time: 9000, lastId: 'm1', unread: 3 } };
    // Read on another device: same preview, server unread 0 clears badge.
    const cleared = withServerInboxPreviews(local, {
      'personal:bob': { text: 'Bob: hi', time: 9000, lastId: 'm1', unread: 0 },
    });
    expect(cleared['personal:bob'].unread).toBe(0);
    // Stale server seed never clobbers a fresher local preview/badge.
    const stale = withServerInboxPreviews(local, {
      'personal:bob': { text: 'Bob: old', time: 1000, lastId: 'm0', unread: 0 },
    });
    expect(stale['personal:bob']).toEqual(local['personal:bob']);
    // No server unread in seed: local badge preserved (v1.2.29 behaviour).
    const noUnread = withServerInboxPreviews(local, {
      'personal:bob': { text: 'Bob: newer', time: 12000, lastId: 'm2' },
    });
    expect(noUnread['personal:bob'].unread).toBe(3);
  });

  it('worker wires registry, markers and personalPeers; client marks read only when visible', () => {
    const worker = read('worker/index.ts');
    expect(worker).toContain("https://do/personal-register");
    expect(worker).toContain("https://do/personal-registry");
    expect(worker).toContain("https://do/read-markers");
    expect(worker).toContain("url.pathname === '/api/read-marker'");
    expect(worker).toContain('personalPeers: peers.map');
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('serverPersonal');
    expect(landing).toContain('unread: pv.unread');
    const chat = read('src/client/pages/ChatRoomPage.tsx');
    expect(chat).toContain('markChatRead(previewKey, latest.timestamp)');
    // Marker send sits in the visible branch, before the hidden return.
    expect(chat.indexOf('markChatRead(previewKey')).toBeLessThan(chat.indexOf("unread: 'preserve'"));
  });

  it('version is 1.2.37 everywhere with its own Update Log entry', () => {
    expect(read('src/version.ts')).toContain("'1.2.37'");
    expect(read('package.json')).toContain('"version": "1.2.37"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.37');
    const info = read('src/client/components/InfoPanel.tsx');
    expect(info).toContain("version: '1.2.37'");
    expect(info.indexOf("version: '1.2.37'")).toBeLessThan(info.indexOf("version: '1.2.29'"));
  });
});
