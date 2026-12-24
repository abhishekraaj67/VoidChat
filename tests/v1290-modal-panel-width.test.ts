import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// v1.2.90: Abhishek screenshot 24 Dec 14:20 IST — desktop par
// Settings panel poori screen width me khul raha tha. Root cause:
// src/index.css ki .tc-modal-panel rule me max-width:100% tha.
// index.css Tailwind ke baad load hoti hai aur specificity barabar
// hai, isliye wo har panel ke apne max-w-[380px]/max-w-sm/max-w-md
// ko override kar deta tha — Settings samet saare modal full-width.
// Fix: shared rule se max-width hataya; har panel apna max-w-* rakhta
// hai, w-full + backdrop padding mobile (360px) par andar rakhta hai.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

function modalPanelRuleBody(css: string): string {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const m = noComments.match(/\.tc-modal-panel\s*\{([^}]*)\}/);
  expect(m, '.tc-modal-panel rule index.css me hona chahiye').toBeTruthy();
  return m![1];
}

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsxFiles(p));
    else if (name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

describe('v1.2.90 modal panel width', () => {
  it('.tc-modal-panel shared rule max-width set nahi karti (override wapas nahi)', () => {
    const body = modalPanelRuleBody(read('src/index.css'));
    expect(body).not.toMatch(/max-width\s*:/);
    // Height cap aur overscroll guard barkarar.
    expect(body).toContain('max-height: calc(var(--app-height, 100dvh) - 24px)');
    expect(body).toContain('overscroll-behavior: contain');
  });

  it('har tc-modal-panel usage ke paas apna max-w-* hai', () => {
    const files = tsxFiles(new URL('../src', import.meta.url).pathname);
    let usages = 0;
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const line of src.split('\n')) {
        if (!line.includes('tc-modal-panel')) continue;
        usages++;
        expect(line, `${f}: panel bina max-w ke hai`).toMatch(/max-w-(\[[^\]]+\]|sm|md|lg|xl)/);
        expect(line, `${f}: panel w-full ke bina mobile par sikud sakta hai`).toContain('w-full');
      }
    }
    expect(usages).toBeGreaterThanOrEqual(10);
  });

  it('Settings 380px aur Info 480px par hi rehte hain', () => {
    expect(read('src/client/components/SettingsPanel.tsx')).toContain('tc-modal-panel');
    expect(read('src/client/components/SettingsPanel.tsx')).toContain('max-w-[380px]');
    expect(read('src/client/components/InfoPanel.tsx')).toContain('max-w-[480px]');
  });

  it('version is 1.2.90 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.90');
    expect(read('package.json')).toContain('"version": "1.2.90"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
    expect(read('docs/API.md')).toContain('Version 1.2.90');
  });
});
