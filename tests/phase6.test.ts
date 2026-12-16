import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
const read = (p: string) => readFileSync(p, 'utf8');
describe('Phase 6', () => {
  it('stories 24h server and bots removed', () => {
    const a = read('worker/auth-do.ts');
    expect(a).toContain('/stories'); expect(a).toContain('24 * 3600'); expect(a).not.toContain("'/bots'");
  });
  it('stories UI, themes, and no bot UI', () => {
    expect(read('src/client/pages/LandingPage.tsx')).toContain('My story');
    expect(read('src/client/pages/LandingPage.tsx')).not.toContain("'Bots'");
    expect(read('src/index.css')).toContain('data-theme="light"');
    expect(read('src/client/components/SettingsPanel.tsx')).not.toContain('Create bot');
  });
});
