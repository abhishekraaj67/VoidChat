import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// v1.2.79: message alignment. Abhishek's screenshot (23 Dec 17:36 IST):
// "Ek side m messages nahi aaye" — own blue bubbles and incoming
// bubbles both spanned nearly the full row on the left. Root cause:
// the bubble wrapper carried two max-w classes (max-w-full plus
// max-w-[88%]); max-w-full won the cascade, so every long bubble was
// full-width. The reply quote also sat outside the bubble, widening
// the wrapper while the bubble itself stayed left inside it.
// Fix: one max-w per message type (85% mobile / 65% desktop, channel
// 88%/75%), self-end/self-start side pin, and the wrapper is a flex
// column aligning the bubble to its own side under a wider quote.
// Measured in a real ChatArea harness: 360px long bubble 277px (82%
// of row) own right edge 338 / incoming left 12; 1280px long bubble
// 499px (65% of the 768px row).
const read = (f: string) => readFileSync(f, 'utf8');
const chat = read('src/client/components/ChatArea.tsx');

describe('message alignment v1.2.79', () => {
  it('bubble wrapper has exactly one max-w, never max-w-full beside it', () => {
    expect(chat).not.toContain('relative w-fit max-w-full');
    expect(chat).toContain("max-w-[85%] sm:max-w-[65%]");
    expect(chat).toContain("max-w-[88%] sm:max-w-[75%]");
  });

  it('own messages pin right, incoming pin left, bubble follows its side', () => {
    expect(chat).toContain("isOwn ? 'items-end' : 'items-start'");
    expect(chat).toContain("isOwn ? 'self-end items-end' : 'self-start items-start'");
    expect(chat).toContain('relative w-fit flex flex-col');
  });

  it('deleted-message row keeps the same side and width cap', () => {
    expect(chat).toContain("w-fit max-w-[85%] sm:max-w-[65%] ${isOwn ? 'self-end' : 'self-start'}");
  });

  it('version is 1.2.89 everywhere it is asserted', () => {
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.89'");
    expect(JSON.parse(read('package.json')).version).toBe('1.2.89');
  });
});
