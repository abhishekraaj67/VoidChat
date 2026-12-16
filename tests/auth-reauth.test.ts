import { describe, it, expect } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

/** Password change + re-auth gates: a stolen session alone must not
 *  plant/disable 2FA or change the password (permanent lockout). */
const PW = 'long-enough-password';
const NEW = 'brand-new-password-1';

async function totp(secret: string): Promise<string> {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0; const bytes: number[] = [];
  for (const c of secret) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  const counter = Math.floor(Date.now() / 30000);
  const msg = new Uint8Array(8); let cc = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = cc & 255; cc = Math.floor(cc / 256); }
  const key = await crypto.subtle.importKey('raw', new Uint8Array(bytes) as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg as BufferSource));
  const off = sig[sig.length - 1] & 15;
  return String((((sig[off] & 127) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3]) % 1000000).padStart(6, '0');
}

describe('Password change + re-auth', () => {
  it('change-password: wrong current 401 no-op, success keeps current session, revokes others', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const second = await auth.fetch(req('/login', { body: { username: 'alice', password: PW } }));
    const otherToken = ((await second.json()) as { token: string }).token;

    expect((await auth.fetch(req('/auth/change-password', { body: { currentPassword: PW, newPassword: NEW } }))).status).toBe(401);
    expect((await auth.fetch(req('/auth/change-password', { token: alice.token, body: { currentPassword: 'wrong-password', newPassword: NEW } }))).status).toBe(401);
    expect((await auth.fetch(req('/auth/change-password', { token: alice.token, body: { currentPassword: PW, newPassword: 'short' } }))).status).toBe(400);
    expect((await auth.fetch(req('/auth/change-password', { token: alice.token, body: { currentPassword: PW, newPassword: PW } }))).status).toBe(400);
    // Old password still works after failed attempts.
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: PW } }))).status).toBe(200);

    const ok = await auth.fetch(req('/auth/change-password', { token: alice.token, body: { currentPassword: PW, newPassword: NEW } }));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { revoked: number }).revoked).toBeGreaterThanOrEqual(1);
    // Current session survives, the other session is evicted.
    expect((await auth.fetch(req('/profile', { token: alice.token }))).status).toBe(200);
    expect((await auth.fetch(req('/profile', { token: otherToken }))).status).toBe(401);
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: PW } }))).status).toBe(401);
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: NEW } }))).status).toBe(200);
  });

  it('2FA setup/enable/disable require the password; pending secret never kills the active one', async () => {
    const { auth, map, signup } = await makeAuth();
    const bob = await signup('bob');
    // Stolen session, no password: cannot plant 2FA.
    expect((await auth.fetch(req('/2fa/setup', { token: bob.token, body: {} }))).status).toBe(401);
    expect((await auth.fetch(req('/2fa/setup', { token: bob.token, body: { password: 'wrong-password' } }))).status).toBe(401);

    const setup = await auth.fetch(req('/2fa/setup', { token: bob.token, body: { password: PW } }));
    expect(setup.status).toBe(200);
    const { secret } = (await setup.json()) as { secret: string };
    const code = await totp(secret);
    expect((await auth.fetch(req('/2fa/enable', { token: bob.token, body: { code } }))).status).toBe(401);
    expect((await auth.fetch(req('/2fa/enable', { token: bob.token, body: { code, password: PW } }))).status).toBe(200);

    // Re-setup writes a pending secret only: abandoning it leaves the
    // active secret (and login) untouched.
    const activeBefore = (map.get('user:bob') as { totpSecret: string }).totpSecret;
    expect(activeBefore).toBe(secret);
    // Wait-free replay guard: re-setup needs a fresh code, so simulate by
    // clearing the replay counter the way a later window would.
    (map.get('user:bob') as { lastTotpCounter: number }).lastTotpCounter = -1;
    const resetup = await auth.fetch(req('/2fa/setup', { token: bob.token, body: { password: PW, code } }));
    expect(resetup.status).toBe(200);
    const rec = map.get('user:bob') as { totpSecret: string; pendingTotpSecret?: string };
    expect(rec.totpSecret).toBe(activeBefore);
    expect(rec.pendingTotpSecret).toBeTruthy();
    expect(rec.pendingTotpSecret).not.toBe(activeBefore);

    // Disable needs password + code.
    (map.get('user:bob') as { lastTotpCounter: number }).lastTotpCounter = -1;
    expect((await auth.fetch(req('/2fa/disable', { token: bob.token, body: { code } }))).status).toBe(401);
    expect((await auth.fetch(req('/2fa/disable', { token: bob.token, body: { code, password: PW } }))).status).toBe(200);
    const after = map.get('user:bob') as { totpEnabled: boolean; pendingTotpSecret?: string };
    expect(after.totpEnabled).toBe(false);
    expect(after.pendingTotpSecret).toBeUndefined();
  });

  it('sessions list marks current and sweeps expired', async () => {
    const { auth, map, signup } = await makeAuth();
    const cara = await signup('cara');
    await auth.fetch(req('/login', { body: { username: 'cara', password: PW } }));
    // Expire the second (login) session in storage, keep cara's current.
    const keys = [...map.entries()].filter(([k, v]) => k.startsWith('session:') && (v as { username: string }).username === 'cara');
    (keys[keys.length - 1][1] as { expiresAt: number }).expiresAt = Date.now() - 1000;
    const res = await auth.fetch(req('/sessions', { token: cara.token }));
    const { sessions } = (await res.json()) as { sessions: Array<{ current?: boolean }> };
    expect(sessions).toHaveLength(1);
    // The expired entry was deleted, not just hidden.
    const remaining = [...map.keys()].filter((k) => k.startsWith('session:'));
    expect(remaining).toHaveLength(1);
  });

  it('invite miss does not rescan after backfill; malformed code is a plain 404', async () => {
    const { auth, map, signup } = await makeAuth();
    const dan = await signup('dan');
    expect((await auth.fetch(req('/groups/invite?code=bad!', { token: dan.token }))).status).toBe(404);
    expect(map.has('meta:invite-index-v1')).toBe(false);
    expect((await auth.fetch(req('/groups/invite?code=23456789AB', { token: dan.token }))).status).toBe(404);
    expect(map.get('meta:invite-index-v1')).toBe(1);
  });

  it('users list serves from the username index', async () => {
    const { auth, map, signup } = await makeAuth();
    const eve = await signup('Eve');
    await signup('frank');
    const res = await auth.fetch(req('/users', { token: eve.token }));
    const { users } = (await res.json()) as { users: string[] };
    expect(users).toContain('Eve');
    expect(users).toContain('frank');
    expect(map.get('username:eve')).toBe('Eve');
    expect(map.get('meta:username-index-v1')).toBe(1);
  });
});
