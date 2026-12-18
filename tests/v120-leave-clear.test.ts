import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');

describe('v1.2.16 leave group / clear history / delete chat', () => {
  it('server: member can leave, ownership passes, last member deletes group', () => {
    const auth = read('worker/auth-do.ts');
    expect(auth).toContain("action === 'leave'");
    expect(auth).toContain('group.createdBy = group.admins[0] || group.members[0]');
    expect(auth).toContain('deleted: true');
  });

  it('server: clear-history endpoint wipes stored history and broadcasts', () => {
    const room = read('worker/room-do.ts');
    expect(room).toContain("url.pathname === '/clear-history'");
    expect(room).toContain('clearStoredHistory()');
    expect(room).toContain("type: 'history-cleared'");
  });

  it('worker: clear-history routed and admin-gated for known rooms', () => {
    const index = read('worker/index.ts');
    expect(index).toContain('clear-history');
    expect(index).toContain('Only admins/the channel owner can clear history here');
  });

  it('ui: Group info has Add member, Clear history and Leave group', () => {
    const panel = read('src/client/components/GroupInfoPanel.tsx');
    expect(panel).toContain('Add member');
    expect(panel).toContain('Clear history');
    expect(panel).toContain('Leave group');
    expect(panel).toContain("act('leave')");
  });

  it('ui: chat menu has Clear history and Delete chat with confirm', () => {
    const header = read('src/client/components/Header.tsx');
    expect(header).toContain('Clear history');
    expect(header).toContain('Delete chat');
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('confirmClearHistory');
    expect(page).toContain('confirmDeleteChat');
  });

  it('copy: no Hinglish error strings left in useRoomSocket', () => {
    const hook = read('src/hooks/useRoomSocket.ts');
    expect(hook).not.toContain('nahi hua');
    expect(hook).not.toContain('badal gaya');
    expect(hook).toContain('Edit not saved');
  });

  it('confirm modal buttons wrap instead of overflowing', () => {
    const modal = read('src/client/components/ConfirmationModal.tsx');
    expect(modal).toContain('flex flex-wrap');
  });

  it('version is 1.2.16 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.16'");
    expect(read('package.json')).toContain('"version": "1.2.16"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.16');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.16'");
  });
});
