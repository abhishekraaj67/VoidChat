import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

describe('browser back navigation', () => {
  const app = read('src/App.tsx');
  it('opening a chat pushes one history entry, same URL (no room code leak)', () => {
    expect(app).toContain("window.history.pushState({ voidchat: 'chat' }, '', window.location.href)");
    expect(app).toContain('if (pushedRef.current) return;');
  });
  it('popstate returns to the chat list instead of leaving the app', () => {
    expect(app).toContain("window.addEventListener('popstate', onPop)");
    expect(app).toContain("if (viewRef.current !== 'landing')");
  });
  it('in-app back consumes the pushed entry (no dead back press)', () => {
    expect(app).toContain('if (pushedRef.current) { pushedRef.current = false; window.history.back(); }');
    expect(app).toContain('onBack={handleLeaveRoom}');
  });
  it('invite and deep-link paths also enter the back stack', () => {
    expect(app.split('pushChatEntry(); setViewBoth').length).toBeGreaterThanOrEqual(3);
    expect(app).not.toContain("setView('chat')");
    expect(app).not.toContain("setView('join')");
    expect(app).not.toContain("setView('landing')");
  });
});
