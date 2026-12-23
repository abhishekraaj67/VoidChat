import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { makeAuth, req } from './do-fake.ts';
const PW = 'long-enough-password';
describe('v1.2.16 re-auth precompute + search bar', () => {
  it('parallel wrong re-auth all 401, correct still works, revoked session cannot commit', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const second = await auth.fetch(req('/login', { body: { username: 'alice', password: PW } }));
    const other = ((await second.json()) as { token: string }).token;
    const wrong = await Promise.all(Array.from({length:4}, () =>
      auth.fetch(req('/sessions/revoke-others', { token: alice.token, body: { password: 'wrong-password' } }))));
    expect(wrong.map(r=>r.status)).toEqual([401,401,401,401]);
    const ok = await auth.fetch(req('/sessions/revoke-others', { token: alice.token, body: { password: PW } }));
    expect(ok.status).toBe(200);
    // Revoked session's re-auth must not commit.
    expect((await auth.fetch(req('/2fa/setup', { token: other, body: { password: PW } }))).status).toBe(401);
    expect((await auth.fetch(req('/auth/change-password', { token: other, body: { currentPassword: PW, newPassword: 'brand-new-password-1' } }))).status).toBe(401);
    // Error precedence kept: short new password 400 before verify.
    expect((await auth.fetch(req('/auth/change-password', { token: alice.token, body: { currentPassword: 'wrong-password', newPassword: 'short' } }))).status).toBe(400);
  });
  it('source: precompute outside queue, session binding, search mobile labels', () => {
    const a = readFileSync('worker/auth-do.ts','utf8');
    expect(a).toContain('precomputeReauth'); expect(a).toContain('reauth.sessionKey !== sessInfo.sessionKey');
    expect(a).toContain('snapshotIterations');
    const s = readFileSync('src/client/components/SearchBar.tsx','utf8');
    expect(s).toContain('whitespace-nowrap'); expect(s).toContain('>Load older</span>');
    expect(readFileSync('src/version.ts','utf8')).toContain('1.2.81');
  });
});
