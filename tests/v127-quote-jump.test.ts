import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
describe('v1.2.16 reply-quote / pinned jump feedback', () => {
  it('quote jump loads older pages (bounded) and notes when not found', () => {
    const c = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(c).toContain('page < 5');
    expect(c).toContain('Loading the original message');
    expect(c).toContain('Original message could not be found');
    expect(c).toContain('scroll up to load more history, then select the quote again');
    expect(c).toContain('jumpingRef');
  });
  it('pinned jump is never a silent dead click', () => {
    const r = readFileSync('src/client/pages/ChatRoomPage.tsx', 'utf8');
    expect(r).toContain('Pinned message could not be found in the loaded history');
  });
  it('version is 1.2.74 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.74'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.74"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.74');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.74'");
  });
});
