import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { fakeState } from './do-fake.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function req(path: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  return new Request(`https://do${path}`, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

interface SentMail { to: string; subject: string; text: string; from: string }

function makeAuth(withKey = true) {
  const fake = fakeState();
  const sent: SentMail[] = [];
  const env = withKey ? {
    RESEND_API_KEY: 'test-resend-key',
    OTP_FETCH: (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { from: string; to: string[]; subject: string; text: string };
      sent.push({ from: body.from, to: body.to[0], subject: body.subject, text: body.text });
      return new Response(JSON.stringify({ id: 'test' }), { status: 200 });
    }) as never,
  } : {};
  const auth = new AuthDurableObject(fake.state as never, env as never);
  const lastCode = () => {
    const m = /\b(\d{6})\b/.exec(sent[sent.length - 1]?.text || '');
    if (!m) throw new Error('no code in last email');
    return m[1];
  };
  const clearCooldown = (email: string) => {
    const rate = fake.map.get(`otprate:${email}`) as { lastSentAt: number } | undefined;
    if (rate) rate.lastSentAt = 0;
  };
  return { auth, fake, sent, lastCode, clearCooldown };
}

async function signup(auth: AuthDurableObject, username: string, email?: string) {
  const res = await auth.fetch(req('/signup', {
    body: { username, password: 'long-enough-password', ...(email ? { email } : {}) },
  }));
  return { res, data: (await res.json()) as Record<string, unknown> };
}

/** Signup with email, confirm it, return token. */
async function verifiedUser(ctx: ReturnType<typeof makeAuth>, username: string, email: string) {
  const { res, data } = await signup(ctx.auth, username, email);
  expect(res.status).toBe(201);
  expect(data.emailPending).toBe(email);
  expect(data.emailVerificationSent).toBe(true);
  const confirm = await ctx.auth.fetch(req('/email/confirm', {
    token: data.token as string, body: { code: ctx.lastCode() },
  }));
  expect(confirm.status).toBe(200);
  ctx.clearCooldown(email);
  return data.token as string;
}

describe('v1.2.47 optional email OTP login', () => {
  it('version is 1.2.47 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.47'");
    expect(read('package.json')).toContain('"version": "1.2.47"');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.47'");
  });

  it('OTP is clearly optional in the UI; password login stays default', () => {
    const authPage = read('src/client/pages/AuthPage.tsx');
    expect(authPage).toContain('Log in with email code (optional)');
    expect(authPage).toContain('Email (optional — for OTP login)');
    expect(authPage).toContain("useState<'login' | 'signup' | 'otp'>('login')");
    const settings = read('src/client/components/SettingsPanel.tsx');
    expect(settings).toContain("'Email OTP login'");
    expect(settings).toContain("'Optional'");
    expect(settings).toContain('an email is never required');
  });

  it('signup without email works exactly as before', async () => {
    const ctx = makeAuth();
    const { res, data } = await signup(ctx.auth, 'alice');
    expect(res.status).toBe(201);
    expect(ctx.sent.length).toBe(0);
    const profile = await ctx.auth.fetch(req('/profile', { token: data.token as string }));
    const p = ((await profile.json()) as { profile: Record<string, unknown> }).profile;
    expect(p.email).toBe('');
    expect(p.emailPending).toBe('');
  });

  it('signup email verifies, then OTP login issues a real session, single-use', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'bob', 'bob@example.com');

    const request = await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'Bob@Example.com' } }));
    expect(request.status).toBe(200);
    const code = ctx.lastCode();

    const wrong = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'bob@example.com', otp: code === '000000' ? '111111' : '000000' } }));
    expect(wrong.status).toBe(401);

    const login = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'bob@example.com', otp: code } }));
    expect(login.status).toBe(200);
    const data = (await login.json()) as { username: string; token: string };
    expect(data.username).toBe('bob');
    expect(login.headers.get('Set-Cookie')).toContain('HttpOnly');
    const verify = await ctx.auth.fetch(req('/verify', { token: data.token }));
    expect(verify.status).toBe(200);

    // Single-use: the same code never works twice.
    const again = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'bob@example.com', otp: code } }));
    expect(again.status).toBe(401);
  });

  it('unknown email gets the identical request answer and no email', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'carol', 'carol@example.com');
    const before = ctx.sent.length;
    const known = await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'carol@example.com' } }));
    const knownBody = await known.json();
    const unknown = await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'nobody@example.com' } }));
    expect(unknown.status).toBe(known.status);
    expect(await unknown.json()).toEqual(knownBody);
    expect(ctx.sent.length).toBe(before + 1); // only carol's code went out
    const badVerify = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'nobody@example.com', otp: '123456' } }));
    expect(badVerify.status).toBe(401);
  });

  it('no Resend key = plain not-set-up error, never a fake sent', async () => {
    const ctx = makeAuth(false);
    const request = await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'x@example.com' } }));
    expect(request.status).toBe(503);
    expect(((await request.json()) as { error: string }).error).toContain('not set up yet');

    const { res, data } = await signup(ctx.auth, 'dave', 'dave@example.com');
    expect(res.status).toBe(201);
    expect(data.emailVerificationSent).toBe(false);
    // Password login is unaffected.
    const login = await ctx.auth.fetch(req('/login', { body: { username: 'dave', password: 'long-enough-password' } }));
    expect(login.status).toBe(200);
    const add = await ctx.auth.fetch(req('/email/request', {
      token: data.token as string, body: { email: 'dave2@example.com', password: 'long-enough-password' },
    }));
    expect(add.status).toBe(503);
  });

  it('five wrong tries destroy the code; expiry destroys it too', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'erin', 'erin@example.com');
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'erin@example.com' } }));
    const code = ctx.lastCode();
    const wrongCode = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'erin@example.com', otp: wrongCode } }));
      expect(r.status).toBe(401);
    }
    const after = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'erin@example.com', otp: code } }));
    expect(after.status).toBe(401);

    ctx.clearCooldown('erin@example.com');
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'erin@example.com' } }));
    const code2 = ctx.lastCode();
    const record = ctx.fake.map.get('otp:login:erin@example.com') as { expiresAt: number };
    record.expiresAt = Date.now() - 1000;
    const expired = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'erin@example.com', otp: code2 } }));
    expect(expired.status).toBe(401);
    expect(ctx.fake.map.has('otp:login:erin@example.com')).toBe(false);
  });

  it('rate limit: one code a minute and a daily cap per email', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'frank', 'frank@example.com');
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'frank@example.com' } }));
    const afterFirst = ctx.sent.length;
    const second = await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'frank@example.com' } }));
    expect(second.status).toBe(200); // same generic answer
    expect(ctx.sent.length).toBe(afterFirst); // but no second email

    const rate = ctx.fake.map.get('otprate:frank@example.com') as { lastSentAt: number; count: number; day: string };
    rate.lastSentAt = 0;
    rate.count = 10;
    rate.day = new Date().toISOString().slice(0, 10);
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'frank@example.com' } }));
    expect(ctx.sent.length).toBe(afterFirst);
  });

  it('only the code hash is stored, never the plain code', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'grace', 'grace@example.com');
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'grace@example.com' } }));
    const code = ctx.lastCode();
    const record = ctx.fake.map.get('otp:login:grace@example.com') as Record<string, unknown>;
    expect(record).toBeTruthy();
    expect(record.hash).not.toBe(code);
    expect(JSON.stringify(record)).not.toContain(`"${code}"`);
    expect(String(record.hash)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('2FA still applies on OTP login (recovery code path)', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'heidi', 'heidi@example.com');
    const account = ctx.fake.map.get('user:heidi') as Record<string, unknown>;
    account.totpEnabled = true;
    account.totpSecret = 'JBSWY3DPEHPK3PXP';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('voidchat-recovery:ABCD2345EFGH'));
    account.recoveryCodeHashes = [[...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('')];

    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'heidi@example.com' } }));
    const code = ctx.lastCode();
    const noFactor = await ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'heidi@example.com', otp: code } }));
    expect(noFactor.status).toBe(401);
    expect(((await noFactor.json()) as { need2fa?: boolean }).need2fa).toBe(true);
    const wrongFactor = await ctx.auth.fetch(req('/auth/otp/verify', {
      body: { email: 'heidi@example.com', otp: code, code: 'ZZZZ-9999-YYYY' },
    }));
    expect(wrongFactor.status).toBe(401);
    const ok = await ctx.auth.fetch(req('/auth/otp/verify', {
      body: { email: 'heidi@example.com', otp: code, code: 'ABCD-2345-EFGH' },
    }));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { username: string }).username).toBe('heidi');
    // Recovery code consumed.
    const after = ctx.fake.map.get('user:heidi') as { recoveryCodeHashes: string[] };
    expect(after.recoveryCodeHashes.length).toBe(0);
  });

  it('old account adds email in Settings flow, remove turns OTP off', async () => {
    const ctx = makeAuth();
    const { data } = await signup(ctx.auth, 'ivan');
    const token = data.token as string;
    const badPw = await ctx.auth.fetch(req('/email/request', {
      token, body: { email: 'ivan@example.com', password: 'wrong-password' },
    }));
    expect(badPw.status).toBe(401);
    const add = await ctx.auth.fetch(req('/email/request', {
      token, body: { email: 'ivan@example.com', password: 'long-enough-password' },
    }));
    expect(add.status).toBe(200);
    const confirm = await ctx.auth.fetch(req('/email/confirm', { token, body: { code: ctx.lastCode() } }));
    expect(confirm.status).toBe(200);

    const remove = await ctx.auth.fetch(req('/email/remove', {
      token, body: { password: 'long-enough-password' },
    }));
    expect(remove.status).toBe(200);
    ctx.clearCooldown('ivan@example.com');
    const before = ctx.sent.length;
    const request = await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'ivan@example.com' } }));
    expect(request.status).toBe(200);
    expect(ctx.sent.length).toBe(before);
    // Password login still fine.
    const login = await ctx.auth.fetch(req('/login', { body: { username: 'ivan', password: 'long-enough-password' } }));
    expect(login.status).toBe(200);
  });

  it('an email verified by one account cannot be claimed by another', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'judy', 'shared@example.com');
    const dupe = await signup(ctx.auth, 'karl', 'shared@example.com');
    expect(dupe.res.status).toBe(409);
  });
});
