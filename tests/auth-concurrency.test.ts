import { describe, it, expect } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

/** Login/signup PBKDF2 runs OUTSIDE the Auth DO write queue (so login
 *  spam cannot block every other POST); the commit still runs inside
 *  it on fresh re-reads. These tests pin the security semantics that
 *  split must preserve: backoff budget, no lost updates, one winner. */
const PW = 'long-enough-password';
const login = (auth: Awaited<ReturnType<typeof makeAuth>>['auth'], username: string, password: string) =>
  auth.fetch(req('/login', { body: { username, password } }));

describe('Auth concurrency (hash outside queue, commit inside)', () => {
  it('parallel wrong-password guesses cannot bypass the backoff budget', async () => {
    const { auth, map, signup } = await makeAuth();
    await signup('alice');
    const results = await Promise.all(
      Array.from({ length: 12 }, () => login(auth, 'alice', 'wrong-password')),
    );
    const statuses = results.map((r) => r.status).sort();
    // 4 free typos get a definitive 401; the 5th locks (429) and every
    // later parallel guess is refused by the in-queue lock re-check
    // without spending more budget.
    expect(statuses.filter((s) => s === 401)).toHaveLength(4);
    expect(statuses.filter((s) => s === 429)).toHaveLength(8);
    expect((map.get('loginfail:alice') as { fails: number }).fails).toBe(5);
  });

  it('parallel correct logins all succeed with distinct sessions', async () => {
    const { auth, signup } = await makeAuth();
    await signup('bob');
    const results = await Promise.all(Array.from({ length: 5 }, () => login(auth, 'bob', PW)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const tokens = await Promise.all(results.map(async (r) => ((await r.json()) as { token: string }).token));
    expect(new Set(tokens).size).toBe(5);
  });

  it('a login in flight does not block an unrelated POST', async () => {
    const { auth, signup } = await makeAuth();
    const carol = await signup('carol');
    const order: string[] = [];
    const loginDone = login(auth, 'carol', PW).then((r) => { order.push('login'); return r; });
    const profileDone = auth.fetch(req('/profile', { token: carol.token, body: { bio: 'hi' } }))
      .then((r) => { order.push('profile'); return r; });
    const [loginRes, profileRes] = await Promise.all([loginDone, profileDone]);
    expect(loginRes.status).toBe(200);
    expect(profileRes.status).toBe(200);
    // PBKDF2 (~tens of ms) happens before the login joins the queue,
    // so the profile write commits first instead of waiting behind it.
    expect(order).toEqual(['profile', 'login']);
  });

  it('concurrent profile writes to different fields both survive', async () => {
    const { auth, signup } = await makeAuth();
    const dave = await signup('dave');
    const [a, b] = await Promise.all([
      auth.fetch(req('/profile', { token: dave.token, body: { displayName: 'Dave D' } })),
      auth.fetch(req('/profile', { token: dave.token, body: { bio: 'hello' } })),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const res = await auth.fetch(req('/profile', { token: dave.token }));
    const { profile } = (await res.json()) as { profile: { displayName: string; bio: string } };
    expect(profile.displayName).toBe('Dave D');
    expect(profile.bio).toBe('hello');
  });

  it('concurrent signups of one username: exactly one wins', async () => {
    const { auth } = await makeAuth();
    const results = await Promise.all([
      auth.fetch(req('/signup', { body: { username: 'erin', password: PW } })),
      auth.fetch(req('/signup', { body: { username: 'erin', password: PW } })),
      auth.fetch(req('/signup', { body: { username: 'ERIN', password: PW } })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });
});
