import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { fakeState } from './do-fake.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');
function req(p: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  return new Request(`https://do${p}`, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}
async function signup(auth: AuthDurableObject, username: string) {
  const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

describe('v1.2.41 delete-chat registry sync', () => {
  it('remove drops only my registry row + read marker; peer keeps theirs; idempotent', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const alice = await signup(auth, 'Alice');
    const bob = await signup(auth, 'Bob');
    await auth.fetch(req('/personal-register', { body: { a: 'alice', b: 'bob' } }));
    await auth.fetch(req('/read-marker', { token: alice, body: { key: 'personal:bob', ts: 123456 } }));
    expect(map.has('personal:alice:bob')).toBe(true);
    expect([...map.keys()].some((k) => k.startsWith('read:alice:'))).toBe(true);

    expect((await auth.fetch(req('/personal/remove', { body: { peer: 'bob' } }))).status).toBe(401);
    expect((await auth.fetch(req('/personal/remove', { token: alice, body: { peer: 'alice' } }))).status).toBe(400);
    expect((await auth.fetch(req('/personal/remove', { token: alice, body: { peer: '../etc' } }))).status).toBe(400);

    const res = await auth.fetch(req('/personal/remove', { token: alice, body: { peer: 'Bob' } }));
    expect(res.status).toBe(200);
    const alicePeers = await (await auth.fetch(req('/personal-registry', { token: alice }))).json() as { peers: string[] };
    const bobPeers = await (await auth.fetch(req('/personal-registry', { token: bob }))).json() as { peers: string[] };
    expect(alicePeers.peers).toEqual([]);
    expect(bobPeers.peers).toEqual(['Alice']); // peer's list untouched
    expect([...map.keys()].some((k) => k.startsWith('read:alice:'))).toBe(false);
    // Idempotent: deleting again still succeeds.
    expect((await auth.fetch(req('/personal/remove', { token: alice, body: { peer: 'bob' } }))).status).toBe(200);
    // Re-opening re-registers (fresh chat after delete works).
    await auth.fetch(req('/personal-register', { body: { a: 'alice', b: 'bob' } }));
    const again = await (await auth.fetch(req('/personal-registry', { token: alice }))).json() as { peers: string[] };
    expect(again.peers).toEqual(['Bob']);
  });

  it('worker routes /api/personal/remove and client delete flow calls it', () => {
    expect(read('worker/index.ts')).toContain("'/api/personal/remove'");
    expect(read('src/services/api.ts')).toContain("apiJson('/api/personal/remove'");
    expect(read('src/services/api.ts')).toContain('voidchat-opened-personal-');
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain('removePersonalChat(displayName');
    expect(read('src/client/pages/LandingPage.tsx')).toContain('voidchat-personal-removed');
  });
});
