import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// v1.2.22: pinned-list endpoint (older pins visible before scroll),
// theme-init before paint, privacy honesty, delete-message block gate.
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.22 pinned list', () => {
  it('returns all pins, hides deleted + delete-for-me, non-member 403', async () => {
    const { state } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'PINLIST001', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
    for (const [id, text] of [['pin-a-00000001', 'first'], ['pin-b-00000002', 'second'], ['pin-c-00000003', 'third']] as const) {
      await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: id, text } }));
      await room.fetch(req('/pin', { headers: { 'X-Username': 'bob' }, body: { messageId: id, isPinned: true } }));
    }
    await room.fetch(req('/delete-message', { headers: { 'X-Username': 'alice' }, body: { messageId: 'pin-c-00000003' } }));
    await room.fetch(req('/delete-for-me', { headers: { 'X-Username': 'bob' }, body: { messageId: 'pin-b-00000002' } }));
    const bob = await room.fetch(req('/pinned', { method: 'GET', headers: { 'X-Username': 'bob' } }));
    expect(bob.status).toBe(200);
    const bobBody = (await bob.json()) as { messages: Array<{ messageId: string; plainText: string }> };
    expect(bobBody.messages.map((m) => m.messageId)).toEqual(['pin-a-00000001']);
    const alice = await room.fetch(req('/pinned', { method: 'GET', headers: { 'X-Username': 'alice' } }));
    const aliceBody = (await alice.json()) as { messages: Array<{ messageId: string }> };
    expect(aliceBody.messages.map((m) => m.messageId)).toEqual(['pin-a-00000001', 'pin-b-00000002']);
    expect((await room.fetch(req('/pinned', { method: 'GET', headers: { 'X-Username': 'mallory' } }))).status).toBe(403);
  });
  it('wiring: router, api, merge + jump-loads-older', () => {
    expect(read('worker/index.ts')).toContain('pin|pinned|react');
    expect(read('src/services/api.ts')).toContain('getPinnedMessages');
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('getPinnedMessages(roomCode)');
    expect(page).toContain('await loadOlderHistory()');
    expect(page).toContain('storedChat ? false : hasMoreHistory');
  });
});

describe('v1.2.22 theme-init + privacy honesty + block gate', () => {
  it('theme applied before paint in index.html', () => {
    const html = read('index.html');
    expect(html).toContain("localStorage.getItem('voidchat-theme')");
    expect(html.indexOf('voidchat-theme')).toBeLessThan(html.indexOf('/src/main.tsx'));
  });
  it('privacy selects carry honesty note in Settings + InfoPanel', () => {
    expect(read('src/client/components/SettingsPanel.tsx')).toContain('not enforced yet');
    expect(read('src/client/components/InfoPanel.tsx')).toContain('not enforced yet');
  });
  it('delete-message joins the personal block gate', () => {
    expect(read('worker/index.ts')).toContain("action === 'delete-message' || action === 'clear-history'");
  });
  it('version is 1.2.29 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.29'");
    expect(read('package.json')).toContain('"version": "1.2.29"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.29');
    const info = read('src/client/components/InfoPanel.tsx');
    expect(info).toContain("version: '1.2.29'");
    expect(info.match(/version: '1\.2\.22'/g)).toHaveLength(1);
    expect(info).toContain("version: '1.2.21'");
  });
});
