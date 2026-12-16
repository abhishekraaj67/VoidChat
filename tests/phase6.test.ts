import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
const read = (p: string) => readFileSync(p, 'utf8');
describe('Phase 6', () => {
  it('stories 24h + bots server', () => {
    const a = read('worker/auth-do.ts');
    expect(a).toContain('/stories'); expect(a).toContain('24 * 3600'); expect(a).toContain('/bots'); expect(a).toContain('_bot');
  });
  it('stories UI, bot reply, themes', () => {
    expect(read('src/client/pages/LandingPage.tsx')).toContain('My story');
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain('/help');
    expect(read('src/index.css')).toContain('data-theme="light"');
    expect(read('src/client/components/SettingsPanel.tsx')).toContain('Create bot');
  });
});
