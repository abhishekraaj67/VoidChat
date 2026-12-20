import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.16 UI feedback batch', () => {
  it('poll create explains missing question/options instead of dead-click', () => {
    const s = read('src/client/components/MessageInput.tsx');
    expect(s).toContain('Add a question first.');
    expect(s).toContain('Add at least 2 options, one per line.');
    expect(s).toContain('at most 10 options');
    expect(s).toContain('pollError');
    expect(s).toContain('MP3, WAV, OGG, M4A, WEBM');
  });
  it('light theme flips opacity variants and pinned-bar hover', () => {
    const css = read('src/index.css');
    expect(css).toContain('[class~="text-amber-400/90"]');
    expect(css).toContain('[class~="text-rose-300/80"]');
    expect(css).toContain('[class~="hover:bg-[#1B2836]"]:hover');
    // view-once stays dark: amber restored inside backdrop-blur
    expect(css).toContain('backdrop-blur-xl"] [class~="text-amber-400/90"]');
  });
  it('group info tabs scroll instead of clipping on narrow phones', () => {
    const s = read('src/client/components/GroupInfoPanel.tsx');
    expect(s).toContain('overflow-x-auto no-scrollbar');
    expect(s).toContain('whitespace-nowrap shrink-0');
  });
  it('auth timeout/network errors are human, server errors kept', () => {
    const s = read('src/client/pages/AuthPage.tsx');
    expect(s).toContain('Connection timed out — check your connection and try again.');
    expect(s).toContain("name === 'TimeoutError'");
  });
  it('landing load failures are not silent', () => {
    const s = read('src/client/pages/LandingPage.tsx');
    expect(s).not.toContain('.catch(() => undefined)');
    expect(s).toContain('Photo could not load');
    expect(s).toContain('Profile could not load');
    expect(s).not.toContain('pull to retry');
  });
  it('forward/poll notes auto-clear', () => {
    const s = read('src/client/pages/ChatRoomPage.tsx');
    expect(s).toContain('const showNote');
    expect(s).toContain("showNote('Poll could not be created");
    expect(s).toContain('5000');
  });
  it('version is 1.2.44 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.44'");
    expect(read('package.json')).toContain('"version": "1.2.44"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.44');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.44'");
  });
});
