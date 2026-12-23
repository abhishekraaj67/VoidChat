import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { inboxLimiter } from '../worker/rate-limit.ts';

// v1.2.53: GET /api/inbox had no rate limit. One authenticated request
// fans out to the account registry (4 fetches) plus up to 80 room
// history reads, so a loop amplified ~85 Durable Object fetches per
// request without bound. Now capped per account at 30/min (client
// refreshes at most once per 3s per tab; 429 keeps local previews).
const read = (p: string) => readFileSync(p, 'utf8');

describe('v1.2.53 inbox rate limit', () => {
  it('fallback limiter allows 30/min per account key, then blocks', () => {
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 30; i++) {
      expect(inboxLimiter.check('inbox:alice', t0 + i * 1000).allowed).toBe(true);
    }
    expect(inboxLimiter.check('inbox:alice', t0 + 30_000).allowed).toBe(false);
    // A different account has its own budget.
    expect(inboxLimiter.check('inbox:bob', t0 + 30_000).allowed).toBe(true);
    // Window slides: after 60s from the first hit, alice can read again.
    expect(inboxLimiter.check('inbox:alice', t0 + 61_000).allowed).toBe(true);
  });

  it('worker gates /api/inbox per account after auth, before fan-out', () => {
    const src = read('worker/index.ts');
    const start = src.indexOf("url.pathname === '/api/inbox'");
    const block = src.slice(start, start + 3200);
    expect(block).toContain('verifyAuth(request, env)');
    expect(block).toContain('rateAllowed(env.INBOX_LIMITER ?? env.RATE_LIMIT, `inbox:${me}`, inboxLimiter)');
    expect(block).toContain('status: 429');
    expect(block).toContain("'Retry-After', '60'");
    // Gate sits before the registry fan-out.
    expect(block.indexOf('inboxAllowed')).toBeLessThan(block.indexOf('personal-registry'));
    expect(src).toContain('inboxLimiter');
  });

  it('native binding is declared at 30/min and typed', () => {
    expect(read('wrangler.jsonc')).toContain('"name": "INBOX_LIMITER", "namespace_id": "21003", "simple": { "limit": 30, "period": 60 }');
    expect(read('worker/types.ts')).toContain('INBOX_LIMITER?: RateLimitBinding;');
  });

  it('client already survives a 429 (local previews stay)', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('getInboxPreviews(openedPersonalRef.current)');
    expect(landing).toContain('local previews stay; list must not break');
  });

  it('version is 1.2.83 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.83'");
    expect(read('package.json')).toContain('"version": "1.2.83"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.83');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.83'");
  });
});
