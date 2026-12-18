import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.16 new chat / add person / member picker', () => {
  const src = read('src/client/pages/LandingPage.tsx');

  it('New Chat is reachable from drawer, FAB and Contacts Add person', () => {
    expect(src).toContain("'New Chat'");
    expect(src).toContain('aria-label="New chat"');
    expect(src).toContain('Add person');
    expect(src).toContain('aria-label="New chat"');
    expect(src).toContain('Search by username');
    expect(src).toContain('Type a username to find a person.');
  });

  it('starting a chat respects blocks and tracks the opened personal chat', () => {
    expect(src).toContain('is blocked. Unblock them in Settings to chat.');
    expect(src).toContain('openPersonalTracked(u)');
  });

  it('new group picker multi-ticks members and adds them after create', () => {
    expect(src).toContain('Add members (optional)');
    expect(src).toContain('selected</span>');
    expect(src).toContain("manageGroup(g.id, 'add', m)");
    expect(src).toContain('could not add:');
  });

  it('version is 1.2.17 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.17'");
    expect(read('package.json')).toContain('"version": "1.2.17"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.17');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.17'");
  });
});
