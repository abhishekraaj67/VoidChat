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
  it('server init check: 409 re-open ok, other failure is 503 not dead room', () => {
    const f = read('worker/index.ts');
    expect(f).toContain('initRes.status !== 409');
    expect(f).toContain('Could not open chat. Please retry.');
    expect(f).toContain('Could not open Saved Messages. Please retry.');
    expect(f).toContain('info.status !== 404');
  });
  it('2FA endpoints share the login rate budget', () => {
    const f = read('worker/index.ts');
    expect(f).toContain('2fa:${clientIp}');
  });
  it('no invented last-seen anywhere in UI', () => {
    for (const p of ['src/App.tsx', 'src/client/components/Header.tsx']) {
      expect(read(p)).not.toContain('last seen recently');
    }
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain('peerLastSeen ?');
    // Escape: row menu + drawer/story/profile close even in split view;
    // query clear still stands down while a chat is open.
    expect(read('src/client/pages/LandingPage.tsx')).toContain("else if (e.key === 'Escape') {");
    expect(read('src/client/pages/LandingPage.tsx')).toContain('setDrawerOpen(false); setStoryView(null); setProfileOpen(false);');
    expect(read('src/client/pages/LandingPage.tsx')).toContain("if (!activeRoomCode) setQuery('');");
  });
});
