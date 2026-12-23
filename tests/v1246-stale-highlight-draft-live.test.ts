import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(p, 'utf8');

describe('v1.2.50 stale row highlight + live draft preview', () => {
  it('every chat exit path clears previewKey so no row stays highlighted', () => {
    const app = read('src/App.tsx');
    // handleLeaveRoom, popstate back, and tryOpen failure after clearing
    // an existing chat: three clears, one per exit path.
    expect(app.match(/setPreviewKey\(''\)/g)).toHaveLength(3);
    expect(app).toContain("if (clearedExisting) { setPreviewKey(''); setViewBoth('landing'); }");
  });

  it('draft writes notify the sidebar, which re-renders rows on the event', () => {
    const input = read('src/client/components/MessageInput.tsx');
    expect(input).toContain("window.dispatchEvent(new Event('voidchat-draft-change'))");
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain("window.addEventListener('voidchat-draft-change', onDraft)");
    expect(landing).toContain("window.removeEventListener('voidchat-draft-change', onDraft)");
  });

  it('version 1.2.50 synced everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.81'");
    expect(read('package.json')).toContain('"version": "1.2.81"');
    expect(read('package-lock.json')).toContain('"version": "1.2.81"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.81');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.81'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.81"');
  });
});
