import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('light theme override layer', () => {
  const css = read('src/index.css');
  it('flips text, not just surfaces (white-on-white drawer bug)', () => {
    expect(css).toContain('html[data-theme="light"] .text-white');
    expect(css).toContain('[class~="text-[#8B9BAB]"]');
    expect(css).toContain('[class~="hover:text-white"]:hover');
  });
  it('is token-exact: no substring collateral on border/hover classes', () => {
    expect(css).not.toContain('[class*="17212B"]');
    expect(css).not.toContain('[class*="242F3D"]');
    expect(css).not.toContain('[class*="3390EC"]');
    expect(css).toContain('[class~="bg-[#17212B]"]');
    expect(css).toContain('[class~="border-[#242F3D]"]');
    expect(css).toContain('[class~="hover:bg-[#202B36]"]:hover');
  });
  it('keeps white on accent, own bubble, selected row and avatars', () => {
    expect(css).toContain('[class~="bg-[#2B5278]"]');
    expect(css).toContain('[style*="linear-gradient"].text-white');
    expect(css).toContain('[class~="bg-black/85"]');
  });
});

describe('version sync', () => {
  it('APP_VERSION, package.json and service worker cache agree', () => {
    const v = read('src/version.ts').match(/APP_VERSION = '([^']+)'/)?.[1];
    expect(v).toBeTruthy();
    expect(JSON.parse(read('package.json')).version).toBe(v);
    expect(read('public/sw.js')).toContain(`voidchat-${v}`);
  });
});

describe('Help & About info pages', () => {
  const panel = read('src/client/components/InfoPanel.tsx');
  const landing = read('src/client/pages/LandingPage.tsx');
  it('has all five sections with honest privacy copy', () => {
    for (const s of ['features', 'faq', 'privacy', 'updates', 'guide']) {
      expect(panel).toContain(`'${s}'`);
    }
    expect(panel).toContain('zero-knowledge nahi hain');
    expect(panel).toContain('3 MB');
    expect(panel).toContain('APP_VERSION');
    expect(panel).not.toMatch(/nexus|teamchat/i);
  });
  it('is reachable from the drawer and the version footer, back-close wired', () => {
    expect(landing).toContain("'Help & About'");
    expect(landing).toContain('useBackClose(infoSection !== null');
    expect(landing).toContain("setInfoSection('updates')");
  });
});
