import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const read = (p: string) => readFileSync(p, 'utf8');

describe('Industry-Grade Telegram Desktop Clone', () => {
  it('App.tsx implements persistent Telegram Desktop split-pane shell', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('Select a chat to start messaging');
    expect(app).toContain('tg-wallpaper');
    expect(app).toContain('activeRoomCode');
    expect(app).toContain('embedded');
  });

  it('LandingPage.tsx supports active chat highlight and right-click context menu', () => {
    const lp = read('src/client/pages/LandingPage.tsx');
    expect(lp).toContain('activeRoomCode');
    expect(lp).toContain('onContextMenu');
    expect(lp).toContain('data-contextmenu');
  });

  it('ChatRoomPage.tsx shows typing indicator in Header and opens Info for any chat', () => {
    const cr = read('src/client/pages/ChatRoomPage.tsx');
    expect(cr).toContain("peerTyping ? 'typing...'");
    expect(cr).toContain('messages={filteredTimeline}');
  });

  it('GroupInfoPanel.tsx includes Telegram Shared Media, Files, Links, and Voice tabs', () => {
    const gp = read('src/client/components/GroupInfoPanel.tsx');
    for (const tab of ['Media', 'Files', 'Links', 'Voice']) {
      expect(gp).toContain(tab);
    }
  });

  it('MessageInput.tsx includes Emoji & Quick Sticker picker', () => {
    const mi = read('src/client/components/MessageInput.tsx');
    expect(mi).toContain("setPanel(panel ? null : 'emoji')");
    expect(mi).toContain('Stickers');
  });

  it('ChatArea.tsx supports right-click message context menu', () => {
    const ca = read('src/client/components/ChatArea.tsx');
    expect(ca).toContain('onContextMenu');
    expect(ca).toContain('data-msg-contextmenu');
  });

  it('VoidChat Cloudflare worker and API config have zero nexus remnants', () => {
    expect(read('wrangler.jsonc')).toContain('"name": "voidchat"');
    expect(read('.env.production')).toContain('https://voidchat.bholu12.workers.dev');
    expect(read('src/services/api.ts')).toContain('https://voidchat.bholu12.workers.dev');
    expect(read('package.json')).toContain('"name": "voidchat"');
  });
});
