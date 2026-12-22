import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { isOwnPreview, previewTextFor } from '../src/utils/inbox-preview.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');
const msg = (over: Record<string, unknown> = {}) => ({
  id: 'm1', senderId: '', senderName: 'Astro478',
  text: 'meeting summary', timestamp: 1_700_000_000_000, ...over,
});

describe('v1.2.50 preview You-prefix', () => {
  it('server seed (empty ids both sides) is not own — sender name shows', () => {
    // LandingPage seeds previews with senderId '' and me.id ''.
    // '' === '' used to label every server preview "You:".
    const me = { id: '', name: 'Manager12' };
    expect(isOwnPreview(msg(), me)).toBe(false);
    expect(previewTextFor(msg(), me, true)).toBe('Astro478: meeting summary');
    expect(previewTextFor(msg(), me, false)).toBe('meeting summary');
  });

  it('own server seed still says You (name match, empty ids)', () => {
    const me = { id: '', name: 'Manager12' };
    expect(previewTextFor(msg({ senderName: 'manager12' }), me, true))
      .toBe('You: meeting summary');
  });

  it('device participant id surviving an account switch is not own', () => {
    // Same browser, previous account sent it: participant id matches,
    // sender name does not — name decides, like ChatArea bubbles.
    const me = { id: 'device-1', name: 'Abhishek' };
    expect(isOwnPreview(msg({ senderId: 'device-1', senderName: 'Manager12' }), me)).toBe(false);
    expect(previewTextFor(msg({ senderId: 'device-1', senderName: 'Manager12' }), me, true))
      .toBe('Manager12: meeting summary');
  });

  it('id fallback only when a name is missing, and never for empty ids', () => {
    expect(isOwnPreview(msg({ senderId: 'device-1', senderName: '' }), { id: 'device-1', name: 'Abhishek' })).toBe(true);
    expect(isOwnPreview(msg({ senderId: '', senderName: '' }), { id: '', name: '' })).toBe(false);
    expect(isOwnPreview(msg({ senderId: 'device-2', senderName: '' }), { id: 'device-1', name: '' })).toBe(false);
  });

  it('hover "..." reserves row space instead of covering time/badge', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('group-hover:pr-11');
    expect(landing).toContain('data-row-actions');
  });

  it('version 1.2.50 synced with update log entry', () => {
    expect(read('src/version.ts')).toContain("'1.2.54'");
    expect(read('package.json')).toContain('"version": "1.2.54"');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.54'");
  });
});
