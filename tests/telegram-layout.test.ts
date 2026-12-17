import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
const read = (p: string) => readFileSync(p, 'utf8');

describe('Telegram Desktop layout, no old-brand remnants', () => {
  it('folder rail + drawer + chat list', () => {
    const f = read('src/client/pages/LandingPage.tsx');
    for (const t of ['All chats', 'Personal', 'Channels', 'Groups', 'Contacts', 'Edit',
      'Archived chats', 'My Profile', 'New Group', 'New Channel', 'Saved Messages',
      'Settings', 'Night Mode', 'Set Emoji Status', 'VoidChat', 'bg-[#2B5278]']) expect(f).toContain(t);
    expect(f).not.toContain("'Bots'");
  });
  it('header is Telegram only', () => {
    const h = read('src/client/components/Header.tsx');
    for (const bad of ['SECURE', 'Leave Room', 'Waiting', 'BURN']) expect(h).not.toContain(bad);
    for (const t of ['leaveLabel', 'Mute']) expect(h).toContain(t); // labels are props now
  });
  it('chat area: no banner, forward arrow, link preview, views', () => {
    const c = read('src/client/components/ChatArea.tsx');
    expect(c).not.toContain('ZERO-KNOWLEDGE');
    expect(c).toContain('Forward');
    expect(c).toContain('Eye');
  });
  it('composer channel placeholder', () => {
    expect(read('src/client/components/MessageInput.tsx')).toContain('Write a broadcast message...');
  });
  it('old modals deleted', () => {
    for (const f of ['AboutModal', 'FaqModal', 'GuideModal', 'SecurityModal', 'RoomInspector', 'DisappearingModal'])
      expect(existsSync(`src/client/components/${f}.tsx`)).toBe(false);
    expect(existsSync('src/client/pages/CreateRoomPage.tsx')).toBe(false);
  });
  it('lists require auth; no test-name filtering in production', () => {
    const w = read('worker/auth-do.ts');
    expect(w).not.toContain('isTestName');
    expect(w).not.toContain("groups.unshift({ id: 'TEAM12'");
  });
  it('leave dialog simple', () => {
    const p = read('src/client/pages/ChatRoomPage.tsx');
    expect(p).toContain('isLeaveConfirmOpen');
    expect(p).not.toContain('BURN ROOM');
  });
});
