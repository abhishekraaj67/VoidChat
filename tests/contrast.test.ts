import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

// WCAG 2.x relative-luminance contrast. These tests parse the real
// constants out of the source so a future palette tweak that drops a
// pair below AA (4.5:1 normal text) fails here, not in a screenshot.
const lum = (hex: string) => {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const mixBlack = (hex: string, p: number) => {
  const h = hex.replace('#', '');
  return '#' + [0, 2, 4].map((i) => Math.round(parseInt(h.slice(i, i + 2), 16) * p).toString(16).padStart(2, '0')).join('');
};
const mixWhite = (hex: string, p: number) => {
  const h = hex.replace('#', '');
  return '#' + [0, 2, 4].map((i) => Math.round(parseInt(h.slice(i, i + 2), 16) * p + 255 * (1 - p)).toString(16).padStart(2, '0')).join('');
};
const hexList = (src: string, name: string) => {
  const m = src.match(new RegExp(`${name} = \\[([^\\]]+)\\]`));
  expect(m, name).toBeTruthy();
  return [...m![1].matchAll(/#[0-9A-Fa-f]{6}/g)].map((x) => x[0]);
};

describe('contrast: accent token split', () => {
  const css = read('src/index.css');
  it('every accent choice: text tone on dark panel and white on solid pass AA', () => {
    const rows = [...css.matchAll(/html\[data-accent="([^"]+)"\] \{ --accent: (#[0-9A-Fa-f]{6}); --accent-solid: (#[0-9A-Fa-f]{6}); \}/g)];
    expect(rows.length).toBe(5);
    for (const [, key, accent, solid] of rows) {
      expect(ratio(accent, '#17212B'), `${key} text on panel`).toBeGreaterThanOrEqual(4.5);
      expect(ratio('#FFFFFF', solid), `${key} white on solid`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(solid, '#FFFFFF'), `${key} solid as light text`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('filled accent surfaces use the solid token, not the text tone', () => {
    expect(css).toContain('[class~="bg-[#3390EC]"] { background-color: var(--accent-solid) !important; color: #FFFFFF !important; }');
    expect(css).toContain('--accent-solid: #1877C9');
    // Stored accent is only a key; JS must not pin --accent inline again.
    expect(read('src/App.tsx')).not.toContain("setProperty('--accent'");
    expect(read('src/client/components/SettingsPanel.tsx')).not.toContain("setProperty('--accent'");
  });
});

describe('contrast: light theme text', () => {
  const css = read('src/index.css');
  it('secondary/placeholder/link/status tones pass AA on light surfaces', () => {
    const pairs: [string, string][] = [
      ['#52687C', '#FFFFFF'], ['#52687C', '#E7EBF0'], ['#52687C', '#EEF2F5'],
      ['#12679E', '#FFFFFF'], ['#12679E', '#E7EBF0'],
      ['#C81E3F', '#FFFFFF'], ['#C81E3F', '#FDECEF'],
      ['#96600F', '#FFFFFF'], ['#96600F', '#FFF4E0'],
      ['#0B7A55', '#FFFFFF'], ['#0E7490', '#FFFFFF'],
    ];
    for (const [fg, bg] of pairs) {
      expect(css).toContain(fg);
      expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('own-bubble link blue passes on the dark blue bubble in both themes', () => {
    expect(ratio('#93C9F8', '#2B5278')).toBeGreaterThanOrEqual(4.5);
    expect(css).toContain('[class~="text-[#6AB3F3]"] { color: #93C9F8 !important; }');
  });
});

describe('contrast: avatar and sender palettes', () => {
  it('white initials pass AA on every avatar fill', () => {
    const colors = hexList(read('src/client/pages/LandingPage.tsx'), 'COLORS');
    expect(colors.length).toBe(8);
    for (const c of colors) expect(ratio('#FFFFFF', c), `avatar ${c}`).toBeGreaterThanOrEqual(4.5);
  });
  it('sender names pass on dark bubble, light bubble (60% mix) and own bubble (40% white mix)', () => {
    const colors = [...hexList(read('src/client/components/ChatArea.tsx'), 'SENDER_COLORS'), '#6AB3F3'];
    for (const c of colors) {
      expect(ratio(c, '#182533'), `sender ${c} dark`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(mixBlack(c, 0.6), '#FFFFFF'), `sender ${c} light`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(mixWhite(c, 0.4), '#2B5278'), `sender ${c} own`).toBeGreaterThanOrEqual(4.5);
    }
    const css = read('src/index.css');
    expect(css).toContain('color-mix(in srgb, var(--sender, #6AB3F3) 60%, black)');
    expect(css).toContain('color-mix(in srgb, var(--sender, #6AB3F3) 40%, white)');
  });
});
