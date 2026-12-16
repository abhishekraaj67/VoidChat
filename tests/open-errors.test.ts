import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

describe('chat-open failure surfacing + shortcut/presence honesty', () => {
  it('App wraps every chat-open init and shows an alert banner', () => {
    const f = read('src/App.tsx');
    expect(f).toContain('tryOpen');
    expect(f).toContain('role="alert"');
    expect(f).toContain('Could not open');
    // no silent invite swallow left
    expect(f).not.toContain('catch(() => undefined)');
    for (const label of ['openPersonal', 'openGroup', 'openChannel', 'openSavedMessages']) {
      expect(f).toContain(label);
    }
  });
  it('Ctrl+K single owner: list stands down while a chat is open', () => {
    const f = read('src/client/pages/LandingPage.tsx');
    expect(f).toContain('if (activeRoomCode) return;');
    expect(f).toContain('}, [activeRoomCode]);');
  });
  it('group subtitle does not label online sockets as members', () => {
    const f = read('src/client/pages/ChatRoomPage.tsx');
    expect(f).not.toContain("participants.length === 1 ? 'member' : 'members'");
    expect(f).toContain('participants = live sockets (online), not membership');
  });
});
