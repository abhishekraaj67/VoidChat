import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');
describe('UI/UX polish design system', () => {
  it('one token system in index.css', () => {
    const css = read('src/index.css');
    for (const t of ['--accent: #3390EC', '--tc-bg: #0E1621', '--tc-panel: #17212B', '--tc-secondary: #8B9BAB', ':focus-visible', '.tc-skeleton', 'prefers-reduced-motion']) expect(css).toContain(t);
  });
  it('chat list: desktop width, skeleton, retry, Ctrl+K, draft preview', () => {
    const f = read('src/client/pages/LandingPage.tsx');
    for (const t of ['sm:w-[340px]', 'tc-skeleton', 'Retry', "e.key.toLowerCase() === 'k'", 'voidchat-draft:', 'folderEmptyState(folder as Folder).title', 'w-[46px] h-[46px]']) expect(f).toContain(t);
  });
  it('bubbles: date pill, grouped corners, emoji-only, scroll-down', () => {
    const f = read('src/client/components/ChatArea.tsx');
    for (const t of ['dayLabel', 'isEmojiOnly', 'rounded-br-[4px]', 'Scroll to latest messages', 'senderColor', 'tc-typing-dot']) expect(f).toContain(t);
  });
  it('composer: draft per chat, rounded field, round primary send', () => {
    const f = read('src/client/components/MessageInput.tsx');
    for (const t of ['voidchat-draft:', 'rounded-[26px]', 'bg-[#3390EC]', 'Send message', "placeholder"]) expect(f).toContain(t);
  });
});

describe('Safety number verification UI wiring', () => {
  it('info panel shows fingerprints and can mark verified; banner links to it', async () => {
    const fs = await import('node:fs');
    const panel = fs.readFileSync('src/client/components/GroupInfoPanel.tsx', 'utf8');
    const page = fs.readFileSync('src/client/pages/ChatRoomPage.tsx', 'utf8');
    expect(panel).toContain('safety numbers');
    expect(panel).toContain('Mark verified');
    expect(panel).toContain('this session only');
    expect(page).toContain('crypto.setPeerVerified');
    expect(page).toContain('crypto.peerFingerprints');
    expect(page).toContain('unverifiedPeerIds.length > 0');
    // Ephemeral keys: verified state must never persist to storage.
    expect(panel).not.toContain('localStorage');
  });
});
