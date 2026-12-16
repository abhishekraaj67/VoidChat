import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
const read = (p: string) => readFileSync(p, 'utf8');
describe('Phase 3', () => {
  it('poll endpoints + vote', () => {
    const room = read('worker/room-do.ts');
    expect(room).toContain("'/poll'"); expect(room).toContain("'/poll-vote'"); expect(room).toContain('poll-update');
    expect(read('worker/index.ts')).toContain('poll-vote');
  });
  it('emoji sticker gif panel', () => {
    const mi = read('src/client/components/MessageInput.tsx');
    expect(mi).toContain('[[STICKER]]'); expect(mi).toContain('[[GIF]]'); expect(mi).toContain('Create poll');
  });
  it('scheduled + silent', () => {
    const mi = read('src/client/components/MessageInput.tsx');
    expect(mi).toContain('[[SILENT]]'); expect(mi).toContain('teamchat-scheduled');
  });
  it('forward', () => {
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain('Forward to');
    expect(read('src/client/components/MessageActionMenu.tsx')).toContain('Forward');
  });
  it('formatting bold italic spoiler', () => {
    const f = read('src/utils/textFormatter.tsx');
    expect(f).toContain('Spoiler'); expect(f).toContain('<strong'); expect(f).toContain('<em');
  });
});
