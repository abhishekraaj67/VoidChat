import { describe, it, expect } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

/** 2FA recovery codes: TOTP substitute only (password still first),
 *  single-use, hashed at rest, same login guessing budget. */
const PW = 'long-enough-password';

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

async function enable2fa(auth: Awaited<ReturnType<typeof makeAuth>>['auth'], token: string) {
  const setup = await auth.fetch(req('/2fa/setup', { token, body: { password: PW } }));
  const { secret } = (await setup.json()) as { secret: string };
  const enable = await auth.fetch(req('/2fa/enable', { token, body: { password: PW, code: await totp(secret) } }));
  expect(enable.status).toBe(200);
  const data = (await enable.json()) as { recoveryCodes: string[] };
  return { secret, codes: data.recoveryCodes };
}

describe('2FA recovery codes', () => {
  it('enable mints 10 unique shown-once codes; storage holds only hashes', async () => {
    const { auth, map, signup } = await makeAuth();
    const alice = await signup('alice');
    const { codes } = await enable2fa(auth, alice.token);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    const record = JSON.stringify(map.get('user:alice'));
    for (const c of codes) {
      expect(record).not.toContain(c);
      expect(record).not.toContain(c.replace(/-/g, ''));
    }
    const profile = await auth.fetch(req('/profile', { token: alice.token }));
    expect(((await profile.json()) as { profile: { recoveryCodesRemaining: number } }).profile.recoveryCodesRemaining).toBe(10);
  });

  it('login with a recovery code works once (case/dash tolerant), then it is dead', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const { codes } = await enable2fa(auth, alice.token);
    const messy = codes[0].toLowerCase().replace(/-/g, ' ');
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: PW, code: messy } }))).status).toBe(200);
    const again = await auth.fetch(req('/login', { body: { username: 'alice', password: PW, code: codes[0] } }));
    expect(again.status).toBe(401);
    expect(((await again.json()) as { need2fa: boolean }).need2fa).toBe(true);
    // Wrong password does not consume a code.
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: 'wrong-password', code: codes[1] } }))).status).toBe(401);
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: PW, code: codes[1] } }))).status).toBe(200);
  });

  it('wrong recovery guesses spend the login backoff budget', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    await enable2fa(auth, alice.token);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await auth.fetch(req('/login', { body: { username: 'alice', password: PW, code: 'ZZZZ-ZZZZ-ZZZZ' } }))).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429]);
  });

  it('regenerate requires password + second factor and kills old codes', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const { codes } = await enable2fa(auth, alice.token);
    expect((await auth.fetch(req('/2fa/recovery/regenerate', { body: { password: PW, code: codes[0] } }))).status).toBe(401);
    expect((await auth.fetch(req('/2fa/recovery/regenerate', { token: alice.token, body: { password: 'wrong-password', code: codes[0] } }))).status).toBe(401);
    const regen = await auth.fetch(req('/2fa/recovery/regenerate', { token: alice.token, body: { password: PW, code: codes[0] } }));
    expect(regen.status).toBe(200);
    const fresh = ((await regen.json()) as { recoveryCodes: string[] }).recoveryCodes;
    expect(fresh).toHaveLength(10);
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: PW, code: codes[1] } }))).status).toBe(401);
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: PW, code: fresh[0] } }))).status).toBe(200);
  });

  it('recovery code can disable 2FA (lost authenticator loop closes); codes die with it', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const { codes } = await enable2fa(auth, alice.token);
    expect((await auth.fetch(req('/2fa/disable', { token: alice.token, body: { password: PW, code: codes[0] } }))).status).toBe(200);
    // Plain password login again; regenerate now refuses (2FA off).
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: PW } }))).status).toBe(200);
    expect((await auth.fetch(req('/2fa/recovery/regenerate', { token: alice.token, body: { password: PW, code: codes[1] } }))).status).toBe(400);
    const profile = await auth.fetch(req('/profile', { token: alice.token }));
    expect(((await profile.json()) as { profile: { recoveryCodesRemaining: number } }).profile.recoveryCodesRemaining).toBe(0);
  });

  it('password change keeps recovery codes (no silent lockout)', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const { codes } = await enable2fa(auth, alice.token);
    const NEW = 'brand-new-password-1';
    expect((await auth.fetch(req('/auth/change-password', { token: alice.token, body: { currentPassword: PW, newPassword: NEW } }))).status).toBe(200);
    expect((await auth.fetch(req('/login', { body: { username: 'alice', password: NEW, code: codes[0] } }))).status).toBe(200);
  });
});
