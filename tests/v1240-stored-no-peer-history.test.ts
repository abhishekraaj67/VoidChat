import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const read = (p: string) => readFileSync(p, 'utf8');

// v1.2.45: live real-user check (20 Dec 2026) found a stored group
// showing "Previous chat loaded (1 messages, sender names
// unverified)" on open, growing on reopen. Peer history_sync is an
// encrypted-route mechanism; in stored chats the server history is
// the only source of truth, and a member coming online is not a
// timeline event.
describe('v1.2.45 stored chats: no peer history, no presence noise', () => {
  const hook = read('src/hooks/useRoomSocket.ts');

  it('sendHistoryTo is gated to the encrypted route', () => {
    const start = hook.indexOf('const sendHistoryTo');
    const slice = hook.slice(start, start + 700);
    expect(slice).toContain('if (storedChatRef.current) return;');
    expect(slice.indexOf('storedChatRef.current')).toBeLessThan(
      slice.indexOf('participantsRef.current'),
    );
  });

  it('history_sync receive is ignored in stored chats, before any epoch/timeline merge', () => {
    const start = hook.indexOf("case 'history_sync'");
    const slice = hook.slice(start, start + 900);
    expect(slice).toContain('if (storedChatRef.current) return;');
    expect(slice.indexOf('storedChatRef.current')).toBeLessThan(
      slice.indexOf('applyHistoryEpoch'),
    );
  });

  it('joined/left system lines only on the encrypted route', () => {
    expect(hook).toContain('if (!storedChatRef.current) {\n              addSystem(`${frame.participant.displayName} joined the room.`);');
    expect(hook).toContain('if (!storedChatRef.current) addSystem(`${frame.displayName} left the room.`);');
    // Pending-history queueing is part of the same gate, so a stored
    // peer joining never arms a later history send.
    expect(hook).toContain('pendingHistoryRef.current.add(frame.participant.id);');
  });

  it('storedChatRef tracks the prop for socket callbacks', () => {
    expect(hook).toContain('const storedChatRef = useRef(storedChat);');
    expect(hook).toContain('storedChatRef.current = storedChat;');
  });

  it('encrypted-route copy is grammatically singular for one message', () => {
    expect(hook).toContain("message${fresh.length === 1 ? '' : 's'}");
    expect(hook).not.toContain('${fresh.length} messages, sender names unverified');
  });

  it('version is 1.2.45 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.45'");
    expect(read('package.json')).toContain('"version": "1.2.45"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.45');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.45'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.45"');
  });
});
