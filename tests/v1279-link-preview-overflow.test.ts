import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// v1.2.79: link preview overflow. Abhishek's screenshot (23 Dec 20:36
// IST, Channel Contest group): the bare host+URL card under a long
// Google Docs/Drive link spilled out of the bubble and was cut off at
// the right edge of the phone screen. Root cause: the fallback card's
// text span had min-w-0 but no flex-1, so the nowrap (truncate) URL's
// full width became the card's width. The rich card already had
// flex-1 and stayed inside. Measured in a 360px harness with the real
// Docs link: card 617px wide, right edge 641, inside a 286px bubble;
// after the fix card 262px, right edge 286, page overflow 0.
// Message-text URLs already break-all (textFormatter), asserted here
// so a long link in the text itself can never spill either.
const read = (f: string) => readFileSync(f, 'utf8');
const card = read('src/client/components/LinkPreviewCard.tsx');

describe('link preview overflow v1.2.79', () => {
  it('fallback card text can shrink: flex-1 + min-w-0, URL truncates', () => {
    expect(card).toContain('<span className="min-w-0 flex-1">');
    expect(card).not.toContain('<span className="min-w-0">');
    expect(card).toContain('text-white/85 truncate');
  });

  it('both cards stay inside the bubble: max-w-full + overflow-hidden', () => {
    const capped = card.match(/max-w-full overflow-hidden/g) ?? [];
    expect(capped.length).toBe(2);
  });

  it('long links in message text break inside the bubble', () => {
    expect(read('src/utils/textFormatter.tsx')).toContain('break-all');
  });

  it('version is 1.2.85 everywhere it is asserted', () => {
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.85'");
    expect(JSON.parse(read('package.json')).version).toBe('1.2.85');
  });
});
