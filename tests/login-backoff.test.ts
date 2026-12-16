import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

/** Per-account login backoff: 4 free typos, then 30s lock doubling. */
const PW = 'long-enough-password';
const login = (auth: Awaited<ReturnType<typeof makeAuth>>['auth'], username: string, password: string, code?: string) =>
  auth.fetch(req('/login', { body: { username, password, ...(code ? { code } : {}) } }));

afterEach(() => vi.restoreAllMocks());

describe('Login backoff', () => {
  it('locks after 5 fails, lock attempts do not extend, expiry escalates, success resets', async () => {
    const { auth, map, signup } = await makeAuth();
    await signup('alice');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    for (let i = 0; i < 4; i++) expect((await login(auth, 'alice', 'wrong-password')).status).toBe(401);
    const fifth = await login(auth, 'alice', 'wrong-password');
    expect(fifth.status).toBe(429);
    expect(fifth.headers.get('Retry-After')).toBe('30');

    // Even the right password is refused during the lock, and trying
    // does not extend it or bump the counter.
    const before = { ...(map.get('loginfail:alice') as object) };
    expect((await login(auth, 'alice', PW)).status).toBe(429);
    expect(map.get('loginfail:alice')).toEqual(before);

    // After expiry one more fail escalates to a 60s lock.
    now += 31_000;
    const sixth = await login(auth, 'alice', 'wrong-password');
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get('Retry-After')).toBe('60');

    // After that lock, correct login works and clears the counter.
    now += 61_000;
    expect((await login(auth, 'alice', PW)).status).toBe(200);
    expect(map.has('loginfail:alice')).toBe(false);
  });

  it('success before the threshold resets the typo budget', async () => {
    const { auth, signup } = await makeAuth();
    await signup('bob');
    for (let i = 0; i < 4; i++) await login(auth, 'bob', 'wrong-password');
    expect((await login(auth, 'bob', PW)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login(auth, 'bob', 'wrong-password')).status).toBe(401);
  });

  it('unknown username gets the same shadow counter; signup clears it', async () => {
    const { auth, map } = await makeAuth();
    for (let i = 0; i < 4; i++) expect((await login(auth, 'ghost', 'wrong-password')).status).toBe(401);
    expect((await login(auth, 'ghost', 'wrong-password')).status).toBe(429);
    const res = await auth.fetch(req('/signup', { body: { username: 'ghost', password: PW } }));
    expect(res.status).toBe(201);
    expect(map.has('loginfail:ghost')).toBe(false);
    expect((await login(auth, 'ghost', PW)).status).toBe(200);
  });

  it('counter decays after an hour and is case-insensitive', async () => {
    const { auth, signup } = await makeAuth();
    await signup('Carol');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (const name of ['Carol', 'CAROL', 'carol', 'cArOl']) {
      expect((await login(auth, name, 'wrong-password')).status).toBe(401);
    }
    now += 61 * 60_000;
    // Decayed: this fail starts a fresh budget instead of locking.
    expect((await login(auth, 'carol', 'wrong-password')).status).toBe(401);
  });

  it('wrong 2FA codes spend the same budget; the no-code prompt is free', async () => {
    const { auth, signup } = await makeAuth();
    const dave = await signup('dave');
    const setup = await auth.fetch(req('/2fa/setup', { token: dave.token, body: { password: PW } }));
    const { secret } = (await setup.json()) as { secret: string };
    // Enable with the current code (same computation as the server).
    const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, val = 0; const bytes: number[] = [];
    for (const c of secret) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; } }
    const counter = Math.floor(Date.now() / 30000);
    const msg = new Uint8Array(8); let cc = counter;
    for (let i = 7; i >= 0; i--) { msg[i] = cc & 255; cc = Math.floor(cc / 256); }
    const key = await crypto.subtle.importKey('raw', new Uint8Array(bytes) as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg as BufferSource));
    const off = sig[sig.length - 1] & 15;
    const code = String((((sig[off] & 127) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3]) % 1000000).padStart(6, '0');
    expect((await auth.fetch(req('/2fa/enable', { token: dave.token, body: { code, password: PW } }))).status).toBe(200);

    // Correct password without a code: prompt only, never locks.
    for (let i = 0; i < 6; i++) {
      const res = await login(auth, 'dave', PW);
      expect(res.status).toBe(401);
      expect(((await res.json()) as { need2fa?: boolean }).need2fa).toBe(true);
    }
    // Wrong codes: 4 free, 5th locks with need2fa kept for the UI.
    for (let i = 0; i < 4; i++) expect((await login(auth, 'dave', PW, '000000')).status).toBe(401);
    const locked = await login(auth, 'dave', PW, '000000');
    expect(locked.status).toBe(429);
    expect(((await locked.json()) as { need2fa?: boolean }).need2fa).toBe(true);
  });
});
