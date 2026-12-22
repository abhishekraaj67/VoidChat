import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { otpCodeHash } from '../worker/email-otp.ts';
import { fakeState, req } from './do-fake.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function makeAuth() {
  const fake = fakeState();
  const sent: string[] = [];
  const env = {
    RESEND_API_KEY: 'test-key',
    OTP_FETCH: (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { text: string };
      sent.push(body.text);
      return new Response(JSON.stringify({ id: 'test' }), { status: 200 });
    }) as never,
  };
  const auth = new AuthDurableObject(fake.state as never, env as never);
  const lastCode = () => /\b(\d{6})\b/.exec(sent[sent.length - 1] || '')![1];
  const clearCooldown = (email: string) => {
    const rate = fake.map.get(`otprate:${email}`) as { lastSentAt: number } | undefined;
    if (rate) rate.lastSentAt = 0;
  };
  return { auth, fake, lastCode, clearCooldown };
}

async function verifiedUser(ctx: ReturnType<typeof makeAuth>, username: string, email: string) {
  const res = await ctx.auth.fetch(req('/signup', {
    body: { username, password: 'long-enough-password', email },
  }));
  expect(res.status).toBe(201);
  const data = (await res.json()) as { token: string };
  const confirm = await ctx.auth.fetch(req('/email/confirm', {
    token: data.token, body: { code: ctx.lastCode() },
  }));
  expect(confirm.status).toBe(200);
  ctx.clearCooldown(email);
}

describe('v1.2.50 OTP check/consume hash guard', () => {
  it('version is 1.2.56 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.56'");
    expect(read('package.json')).toContain('"version": "1.2.56"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.56');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.56'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.56"');
  });

  it('a code re-issued between check and consume survives; the stale login is refused', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'henry', 'henry@example.com');
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'henry@example.com' } }));
    const oldCode = ctx.lastCode();
    const freshCode = oldCode === '654321' ? '123456' : '654321';

    // Simulate the re-issue landing after checkOtp passed but before
    // the consume: swap the stored record when verify looks up the
    // account owner (the first emailidx read inside the handler —
    // the routing read happens before, so arm after it by counting).
    const storage = ctx.fake.state.storage as unknown as {
      get: (k: string) => Promise<unknown>;
    };
    const origGet = storage.get.bind(storage);
    let ownerReads = 0;
    let swapped = false;
    storage.get = async (k: string) => {
      if (k === 'emailidx:henry@example.com' && ++ownerReads === 2 && !swapped) {
        swapped = true;
        ctx.fake.map.set('otp:login:henry@example.com', {
          hash: await otpCodeHash('login', 'henry@example.com', freshCode),
          expiresAt: Date.now() + 600_000,
          tries: 0,
        });
      }
      return origGet(k);
    };
    const stale = await ctx.auth.fetch(req('/auth/otp/verify', {
      body: { email: 'henry@example.com', otp: oldCode },
    }));
    storage.get = origGet;
    expect(swapped).toBe(true);
    expect(stale.status).toBe(401);
    // The fresh code is still there and works.
    expect(ctx.fake.map.has('otp:login:henry@example.com')).toBe(true);
    const fresh = await ctx.auth.fetch(req('/auth/otp/verify', {
      body: { email: 'henry@example.com', otp: freshCode },
    }));
    expect(fresh.status).toBe(200);
  });

  it('a wrong guess against the old code does not burn a try on the fresh code', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'irene', 'irene@example.com');
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'irene@example.com' } }));
    const oldCode = ctx.lastCode();
    const freshCode = oldCode === '654321' ? '123456' : '654321';
    const wrongCode = ['000000', '111111', '222222'].find((c) => c !== oldCode && c !== freshCode)!;

    // Swap the record between checkOtp's read (1st otp get) and
    // spendOtpTry's re-read (2nd otp get).
    const storage = ctx.fake.state.storage as unknown as {
      get: (k: string) => Promise<unknown>;
    };
    const origGet = storage.get.bind(storage);
    let otpReads = 0;
    storage.get = async (k: string) => {
      if (k === 'otp:login:irene@example.com' && ++otpReads === 2) {
        ctx.fake.map.set(k, {
          hash: await otpCodeHash('login', 'irene@example.com', freshCode),
          expiresAt: Date.now() + 600_000,
          tries: 0,
        });
      }
      return origGet(k);
    };
    const wrong = await ctx.auth.fetch(req('/auth/otp/verify', {
      body: { email: 'irene@example.com', otp: wrongCode },
    }));
    storage.get = origGet;
    expect(wrong.status).toBe(401);
    const record = ctx.fake.map.get('otp:login:irene@example.com') as { tries: number };
    expect(record.tries).toBe(0);
    const fresh = await ctx.auth.fetch(req('/auth/otp/verify', {
      body: { email: 'irene@example.com', otp: freshCode },
    }));
    expect(fresh.status).toBe(200);
  });

  it('parallel verify of the same code mints exactly one session', async () => {
    const ctx = makeAuth();
    await verifiedUser(ctx, 'jack', 'jack@example.com');
    await ctx.auth.fetch(req('/auth/otp/request', { body: { email: 'jack@example.com' } }));
    const code = ctx.lastCode();
    const results = await Promise.all([0, 1, 2, 3].map(() =>
      ctx.auth.fetch(req('/auth/otp/verify', { body: { email: 'jack@example.com', otp: code } })),
    ));
    expect(results.filter((r) => r.status === 200).length).toBe(1);
    expect(results.filter((r) => r.status === 401).length).toBe(3);
  });
});
