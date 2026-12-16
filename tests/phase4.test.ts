import { describe, it, expect } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

// Behaviour tests (converted from string-matching).
describe('Phase 4: profile, sessions, 2FA (behaviour)', () => {
  it('profile update, block list, sessions, revoke', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const upd = await auth.fetch(req('/profile', {
      token: alice.token, body: { displayName: 'Alice A', block: 'mallory' },
    }));
    expect(upd.status).toBe(200);
    const prof = await auth.fetch(req('/profile', { token: alice.token }));
    const { profile } = (await prof.json()) as { profile: { displayName: string; blocked: string[] } };
    expect(profile.displayName).toBe('Alice A');
    expect(profile.blocked).toContain('mallory');

    const sess = await auth.fetch(req('/sessions', { token: alice.token }));
    const { sessions } = (await sess.json()) as { sessions: Array<{ id: string }> };
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).not.toContain(alice.token.slice(0, 8));

    const revoke = await auth.fetch(req('/sessions/revoke', { token: alice.token, body: {} }));
    expect(revoke.status).toBe(200);
    const after = await auth.fetch(req('/profile', { token: alice.token }));
    expect(after.status).toBe(401);
  });

  it('2FA setup returns secret; wrong enable code rejected; unauth rejected', async () => {
    const { auth, signup } = await makeAuth();
    expect((await auth.fetch(req('/profile'))).status).toBe(401);
    const alice = await signup('alice');
    const setup = await auth.fetch(req('/2fa/setup', { token: alice.token, body: { password: 'long-enough-password' } }));
    expect(setup.status).toBe(200);
    const { secret } = (await setup.json()) as { secret: string };
    expect(secret.length).toBeGreaterThanOrEqual(16);
    const bad = await auth.fetch(req('/2fa/enable', { token: alice.token, body: { code: '000000', password: 'long-enough-password' } }));
    expect(bad.status).toBe(400);
  });
});
