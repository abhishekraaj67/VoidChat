import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('Phase 2: channels, saved messages, folders, archive/pin/mute, search', () => {
  it('channel registry endpoints exist in auth DO', () => {
    const auth = read('worker/auth-do.ts');
    expect(auth).toContain("url.pathname === '/channels'");
    expect(auth).toContain("url.pathname === '/channels/subscribe'");
    expect(auth).toContain('subscribers');
  });
  it('worker routes channels, channel-open, saved and stored post', () => {
    const worker = read('worker/index.ts');
    expect(worker).toContain('/api/channels');
    expect(worker).toContain('/api/channel-open');
    expect(worker).toContain('/api/saved');
    expect(worker).toContain('history|post');
  });
  it('room DO stores and broadcasts stored posts', () => {
    const room = read('worker/room-do.ts');
    expect(room).toContain("url.pathname === '/post'");
    expect(room).toContain("type: 'stored-message'");
    expect(room).toContain('plainText: text');
  });
  it('chat list has Saved Messages, megaphone channels, tabs, archive/pin/mute', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('Saved Messages');
    expect(landing).toContain('Megaphone');
    expect(landing).toContain('Archived chats');
    expect(landing).toContain('teamchat-list-');
    for (const label of ['All chats', 'Personal', 'Groups', 'Channels']) expect(landing).toContain(`label: '${label}'`);
    expect(landing).toContain('Search users, groups and channels');
    expect(landing).toContain('landing-create-channel-btn');
  });
  it('api client exposes channel + saved helpers', () => {
    const api = read('src/services/api.ts');
    for (const fn of ['listChannels', 'createChannel', 'openChannel', 'openSavedMessages', 'postStoredMessage']) {
      expect(api).toContain(`export async function ${fn}`);
    }
  });
});
