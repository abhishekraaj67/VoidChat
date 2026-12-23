import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { discoveryLimiter, personalLimiter } from '../worker/rate-limit.ts';

// v1.2.58 fresh-sweep batch:
// 1. Parent-side edit cancel (Reply tap / page Escape / history clear)
//    bypassed draft restore — pre-edit draft destroyed, edit text left
//    in the composer to be sent as a new message.
// 2. Settings save forced dirty=false, silently discarding typing
//    done while the save request was in flight.
// 3. Discovery/session list GETs (whole-prefix scans in the shared
//    Auth DO) and POST /api/personal (persistent room + victim
//    registry write) had no rate limit.
const read = (p: string) => readFileSync(p, 'utf8');

describe('v1.2.58 edit-cancel draft restore', () => {
  it('any edit exit restores the pre-edit draft exactly once', () => {
    const src = read('src/client/components/MessageInput.tsx');
    expect(src).toContain('const prevEditingRef = useRef(editingMessage);');
    expect(src).toContain('if (was && !editingMessage && draftBeforeEditRef.current !== null) restoreDraft();');
    // Draft persistence must not save the edit text during the
    // parent-cancel transition render.
    expect(src).toContain('if (!roomCode || editingMessage || draftBeforeEditRef.current !== null) return;');
  });

  it('settings save recomputes dirtiness instead of forcing clean', () => {
    const src = read('src/client/components/SettingsPanel.tsx');
    expect(src).toContain('const stillDirty = profileRef.current ? isProfileDirty(baselineRef.current, profileRef.current) : false;');
    expect(src).toContain('dirtyRef.current = stillDirty;');
    expect(src).not.toContain('dirtyRef.current = false;\n      setNote');
  });
});

describe('v1.2.58 discovery + personal rate limits', () => {
  it('fallback limiters cap at 90/min and 60/min per key', () => {
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 90; i++) expect(discoveryLimiter.check('discovery:alice', t0 + i * 100).allowed).toBe(true);
    expect(discoveryLimiter.check('discovery:alice', t0 + 9_000).allowed).toBe(false);
    expect(discoveryLimiter.check('discovery:bob', t0 + 9_000).allowed).toBe(true);
    for (let i = 0; i < 60; i++) expect(personalLimiter.check('personal:alice', t0 + i * 100).allowed).toBe(true);
    expect(personalLimiter.check('personal:alice', t0 + 6_000).allowed).toBe(false);
    expect(personalLimiter.check('personal:bob', t0 + 6_000).allowed).toBe(true);
  });

  it('worker gates discovery reads + sessions/revoke before the DO fetch', () => {
    const src = read('worker/index.ts');
    const start = src.indexOf('isDiscoveryRead');
    const block = src.slice(start, start + 2200);
    for (const path of ['/api/users', '/api/groups', '/api/channels', '/api/stories', '/api/sessions']) {
      expect(block).toContain(`'${path}'`);
    }
    expect(block).toContain("url.pathname === '/api/sessions/revoke'");
    expect(block).toContain('rateAllowed(env.DISCOVERY_LIMITER ?? env.RATE_LIMIT, discoveryKey, discoveryLimiter)');
    expect(block).toContain('status: 429');
    // Session key is a hash, never the raw token.
    expect(block).toContain("crypto.subtle.digest('SHA-256'");
  });

  it('worker gates personal open per account after auth, before room init', () => {
    const src = read('worker/index.ts');
    const start = src.indexOf("url.pathname === '/api/personal' && request.method === 'POST'");
    const block = src.slice(start, start + 2600);
    expect(block).toContain('rateAllowed(env.PERSONAL_LIMITER ?? env.RATE_LIMIT, `personal:${me}`, personalLimiter)');
    expect(block.indexOf('personalAllowed')).toBeLessThan(block.indexOf('/exists'));
    expect(block).toContain('status: 429');
  });

  it('native bindings declared and typed', () => {
    expect(read('wrangler.jsonc')).toContain('"name": "DISCOVERY_LIMITER", "namespace_id": "21004", "simple": { "limit": 90, "period": 60 }');
    expect(read('wrangler.jsonc')).toContain('"name": "PERSONAL_LIMITER", "namespace_id": "21005", "simple": { "limit": 60, "period": 60 }');
    expect(read('worker/types.ts')).toContain('DISCOVERY_LIMITER?: RateLimitBinding;');
    expect(read('worker/types.ts')).toContain('PERSONAL_LIMITER?: RateLimitBinding;');
  });

  it('version is 1.2.59 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.59'");
    expect(read('package.json')).toContain('"version": "1.2.59"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.59');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.59'");
  });
});
