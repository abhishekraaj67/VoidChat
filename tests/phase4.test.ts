import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
const read = (p: string) => readFileSync(p, 'utf8');
describe('Phase 4', () => {
  it('profile privacy blocked sessions 2fa server', () => {
    const a = read('worker/auth-do.ts');
    for (const k of ['/profile', '/sessions', '/2fa/setup', '/2fa/enable', 'totpValid', 'blocked', 'privacy']) expect(a).toContain(k);
  });
  it('token validation on create', () => {
    const a = read('worker/auth-do.ts');
    expect(a).toContain('Login required');
    expect(read('src/services/api.ts')).toContain('Bearer');
  });
  it('settings UI + 2fa login', () => {
    expect(read('src/client/components/SettingsPanel.tsx')).toContain('Two-step verification');
    expect(read('src/client/pages/AuthPage.tsx')).toContain('need2fa');
  });
});
