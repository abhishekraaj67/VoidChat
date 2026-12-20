import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { getTheme, THEME_CHANGED_EVENT, THEME_KEY } from '../src/utils/theme.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

describe('v1.2.42 theme switch sync', () => {
  it('defaults to dark when nothing is stored', () => {
    expect(getTheme()).toBe('dark');
    expect(THEME_KEY).toBe('voidchat-theme');
    expect(THEME_CHANGED_EVENT).toBe('voidchat-theme-change');
  });

  it('both theme controls broadcast and listen, none writes storage directly', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    const settings = read('src/client/components/SettingsPanel.tsx');
    for (const src of [landing, settings]) {
      expect(src).toContain('onThemeChange');
      expect(src).not.toContain("safeSet('local', 'voidchat-theme'");
      expect(src).not.toContain("safeGet('local', 'voidchat-theme'");
    }
    expect(landing).toContain('applyTheme(next ?');
    expect(settings).toContain('applyThemeShared(');
  });

  it('applyTheme stores, paints and broadcasts in one place', () => {
    const util = read('src/utils/theme.ts');
    expect(util).toContain('dataset.theme = theme');
    expect(util).toContain('dispatchEvent(new CustomEvent(THEME_CHANGED_EVENT');
    expect(util).toContain("addEventListener('storage'");
  });
});
