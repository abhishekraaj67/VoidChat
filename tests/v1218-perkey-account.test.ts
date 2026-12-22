import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeAuth, req, fakeState } from './do-fake.ts';
import { AuthDurableObject, sessionStorageKey } from '../worker/auth-do.ts';

// v1.2.22 per-key queue slice-4: the whole account family
// (login/signup/logout/profile/change-password/session revoke/2FA)
// runs on account:<username-lower>. Same-account whole-record
// writes stay serialized; different accounts no longer block each
// other; legacy-session migration serializes on the account key so
// a revoke sweep can never be undone by a concurrent migration.
describe('v1.2.22 per-key account queues', () => {
  it('parallel same-user profile updates lose neither field', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const [a, b] = await Promise.all([
      auth.fetch(req('/profile', { token: alice.token, body: { displayName: 'Alice A' } })),
      auth.fetch(req('/profile', { token: alice.token, body: { block: 'mallory' } })),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const { profile } = (await (await auth.fetch(req('/profile', { token: alice.token }))).json()) as
      { profile: { displayName: string; blocked: string[] } };
    expect(profile.displayName).toBe('Alice A');
    expect(profile.blocked).toEqual(['mallory']);
  });

  it('parallel duplicate signup: exactly one winner', async () => {
    const { auth } = await makeAuth();
    const rs = await Promise.all([0, 1].map(() =>
      auth.fetch(req('/signup', { body: { username: 'NewUser', password: 'long-enough-password' } }))));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('parallel wrong-password logins hit the lock exactly', async () => {
    const { auth, signup } = await makeAuth();
    await signup('victim');
    const rs = await Promise.all(Array.from({ length: 8 }, () =>
      auth.fetch(req('/login', { body: { username: 'victim', password: 'wrong-password' } }))));
    const codes = rs.map((r) => r.status);
    expect(codes.filter((c) => c === 401).length).toBe(4);
    expect(codes.filter((c) => c === 429).length).toBe(4);
  });

  it('one account pending write does not block another account', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const signup = async (username: string) => {
      const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
      return ((await res.json()) as { token: string }).token;
    };
    const aliceToken = await signup('alice');
    const bobToken = await signup('bob');
    // Gate the next put of alice's record until released.
    const origPut = state.storage.put.bind(state.storage);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = false;
    state.storage.put = async (k: string, v: unknown) => {
      if (k === 'user:alice' && !gated) { gated = true; await gate; }
      return origPut(k, v);
    };
    const aliceP = auth.fetch(req('/profile', { token: aliceToken, body: { displayName: 'Slow Alice' } }));
    const bobRes = await Promise.race([
      auth.fetch(req('/profile', { token: bobToken, body: { displayName: 'Fast Bob' } })),
      new Promise<null>((r) => setTimeout(() => r(null), 3000)),
    ]);
    expect(bobRes?.status).toBe(200); // bob not blocked by alice
    release();
    expect((await aliceP).status).toBe(200);
    expect((map.get('user:alice') as { displayName: string }).displayName).toBe('Slow Alice');
    expect((map.get('user:bob') as { displayName: string }).displayName).toBe('Fast Bob');
  });

  it('legacy session migration still works and lands hashed', async () => {
    const { auth, map, signup } = await makeAuth();
    await signup('carol');
    map.set('session:legacy-token-456', { username: 'carol', createdAt: Date.now() });
    const res = await auth.fetch(req('/profile', { token: 'legacy-token-456' }));
    expect(res.status).toBe(200);
    expect(map.has('session:legacy-token-456')).toBe(false);
    expect(map.has(await sessionStorageKey('legacy-token-456'))).toBe(true);
  });

  it('no-auth account POSTs still 401 (global fallback)', async () => {
    const { auth } = await makeAuth();
    expect((await auth.fetch(req('/profile', { body: { displayName: 'X' } }))).status).toBe(401);
    expect((await auth.fetch(req('/logout', { body: {} }))).status).toBe(200); // logout is idempotent-ok
    expect((await auth.fetch(req('/sessions/revoke', { body: {} }))).status).toBe(401);
  });

  it('routing is per-account in source, creates/GC stay global', () => {
    const src = readFileSync('worker/auth-do.ts', 'utf8');
    expect(src).toContain('account:${pre.username.toLowerCase()}');
    expect(src).toContain('peekSessionUsername');
    expect(src).toContain('account:${legacyPeek.username.toLowerCase()}');
    expect(src).toContain('GC stays global-only');
  });

  it('version is 1.2.56 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.56'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.56"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.56');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.56'");
  });
});
