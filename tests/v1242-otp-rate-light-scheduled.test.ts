import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { fakeState } from './do-fake.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.50 OTP rate race + light scheduled text', () => {
  it('version is 1.2.77 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.77'");
    expect(read('package.json')).toContain('"version": "1.2.77"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.77');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.77'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.77"');
  });

  it('parallel signups naming one email send exactly one OTP code', async () => {
    const fake = fakeState();
    const sent: { to: string }[] = [];
    const env = {
      RESEND_API_KEY: 'test-key',
      OTP_FETCH: (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { to: string[] };
        sent.push({ to: body.to[0] });
        return new Response(JSON.stringify({ id: 'test' }), { status: 200 });
      }) as never,
    };
    const auth = new AuthDurableObject(fake.state as never, env as never);
    const signup = (username: string) => auth.fetch(new Request('https://do/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'long-enough-password', email: 'victim@example.com' }),
    })).then(async (res) => ({ status: res.status, data: (await res.json()) as Record<string, unknown> }));

    const results = await Promise.all(
      ['uone', 'utwo', 'uthree', 'ufour', 'ufive', 'usix', 'useven', 'ueight'].map(signup),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(sent.length).toBe(1);
    expect(sent[0].to).toBe('victim@example.com');
    expect(results.filter((r) => r.data.emailVerificationSent === true).length).toBe(1);
    const rate = fake.map.get('otprate:victim@example.com') as { count: number };
    expect(rate.count).toBe(1);
  });

  it('every text-white/<n> token used in src has a light-theme flip', () => {
    const css = read('src/index.css');
    const tokens = new Set<string>();
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.tsx')) {
          for (const m of readFileSync(p, 'utf8').matchAll(/text-white\/(\d+)/g)) tokens.add(m[1]);
        }
      }
    };
    walk(new URL('../src', import.meta.url).pathname);
    expect(tokens.size).toBeGreaterThan(0);
    for (const n of tokens) {
      expect(css, `text-white/${n} has no light flip`).toContain(`[class~="text-white/${n}"]`);
    }
  });
});
