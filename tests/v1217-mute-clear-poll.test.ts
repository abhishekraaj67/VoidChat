import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parsePrefixes, buildForward, buildSilent, truncateToBoundary } from '../src/utils/message-text.ts';
const read = (f: string) => readFileSync(f, 'utf8');

// v1.2.17: mute unification, clear-history local apply, poll card regex,
// silent/forward tail-loss honesty, grapheme-safe truncation.
describe('v1.2.17 message-text', () => {
  it('parses silent+forward in either order', () => {
    expect(parsePrefixes('[[SILENT]][[FWD:Alice]] hi')).toEqual({ silent: true, forwardedFrom: 'Alice', body: 'hi' });
    expect(parsePrefixes('[[FWD:Alice]] [[SILENT]]hi')).toEqual({ silent: true, forwardedFrom: 'Alice', body: 'hi' });
    expect(parsePrefixes('plain')).toEqual({ silent: false, forwardedFrom: null, body: 'plain' });
  });
  it('forward overflow returns null, re-forward keeps original sender', () => {
    // Structured forward: no prefix overhead, body cap is the full 2000.
    expect(buildForward('Bob', 'x'.repeat(2001))).toBeNull();
    expect(buildForward('Bob', 'x'.repeat(2000))?.body).toHaveLength(2000);
    expect(buildForward('Bob', '[[FWD:Alice]] hi')).toEqual({ forwardedFrom: 'Alice', body: 'hi' });
    expect(buildSilent('x'.repeat(1991))).toBeNull();
    expect(buildSilent('x'.repeat(1990))?.length).toBe(2000);
  });
  it('truncate never splits a grapheme / surrogate', () => {
    const out = truncateToBoundary('a'.repeat(1999) + '😀TAIL', 2000);
    expect(out).toBe('a'.repeat(1999));
    expect(truncateToBoundary('👨‍👩‍👧‍👦x', 5)).toBe('');
    expect(truncateToBoundary('hello', 10)).toBe('hello');
  });
  it('poll card regex accepts server marker + question', () => {
    expect(read('src/client/components/ChatArea.tsx')).toContain('(\\s[\\s\\S]*)?$');
  });
  it('mute canonical entry-key + clear local apply wired', () => {
    expect(read('src/utils/mute.ts')).toContain('MUTE_CHANGED_EVENT');
    expect(read('src/client/components/Header.tsx')).toContain('foldLegacyMute');
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain('clearTimelineLocally(); if (previewKey) clearInboxPreview');
    expect(read('src/hooks/useRoomSocket.ts')).toContain('voidchat-history-cleared');
    expect(read('src/utils/inbox-preview.ts')).toContain('clearInboxPreview');
    expect(read('worker/room-do.ts')).toContain('Message too long (2000 characters max)');
  });
  it('version is 1.2.57 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.57'");
    expect(read('package.json')).toContain('"version": "1.2.57"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.57');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.57'");
  });
});
