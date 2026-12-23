import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { makeAuth, req } from './do-fake.ts';

const read = (p: string) => fs.readFileSync(p, 'utf8');

// Touch/keyboard reachability + loaded-only honesty batch (2026-12-17):
// message/chat menus were right-click/hover only, emoji status was a
// localStorage fake, shared tabs and the pinned bar presented loaded
// data as totals, voice rows were dead, PinnedBar nested buttons.
describe('Emoji status syncs via profile (allowlist)', () => {
  it('stores allowlisted emoji, rejects arbitrary strings, clears', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const get = async () => ((await (await auth.fetch(req('/profile', { token: alice.token }))).json()) as { profile: { emojiStatus: string } }).profile.emojiStatus;
    expect(await get()).toBe('');
    await auth.fetch(req('/profile', { token: alice.token, body: { emojiStatus: '🔥' } }));
    expect(await get()).toBe('🔥');
    await auth.fetch(req('/profile', { token: alice.token, body: { emojiStatus: '<script>alert(1)</script>' } }));
    expect(await get()).toBe('');
    await auth.fetch(req('/profile', { token: alice.token, body: { emojiStatus: '✈️' } }));
    expect(await get()).toBe('✈️');
    await auth.fetch(req('/profile', { token: alice.token, body: { emojiStatus: '' } }));
    expect(await get()).toBe('');
  });
});

describe('Long-press + keyboard menu paths exist', () => {
  it('useLongPress ignores mouse, cancels on scroll, swallows release click', () => {
    const hook = read('src/hooks/useLongPress.ts');
    expect(hook).toContain("e.pointerType === 'mouse'");
    expect(hook).toContain('onPointerCancel');
    expect(hook).toContain('onClickCapture');
    expect(hook).toContain('moveTolerance');
    // Desktop right-click must not arm click suppression.
    expect(hook).toContain("start.current?.id !== id");
  });

  it('ChatArea binds long-press, has a focusable trigger, Escape closes', () => {
    const chat = read('src/client/components/ChatArea.tsx');
    expect(chat).toContain('longPress.bind(msg.id');
    expect(chat).toContain('data-msg-actions={msg.id}');
    expect(chat).toContain('message-actions-trigger');
    expect(chat).toContain("e.key !== 'Escape'");
    // Invisible side buttons must not be blind tap targets.
    expect(chat).toContain('pointer-events-none group-hover:opacity-100');
  });

  it('LandingPage rows long-press, trigger is a sibling, menu has roles', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('rowLongPress.bind(entry.key');
    expect(landing).toContain('data-row-actions={entry.key}');
    expect(landing).toContain('role="menu"');
    expect(landing).toContain('role="menuitem"');
    // Emoji status: per-user cache + server sync, no global key.
    expect(landing).toContain('voidchat-emoji-status-${username.toLowerCase()}');
    expect(landing).not.toContain("localStorage.getItem('voidchat-emoji-status')");
    expect(landing).toContain('updateProfile({ emojiStatus: em })');
  });

  it('coarse-pointer long-press CSS keeps scrolling', () => {
    const css = read('src/index.css');
    expect(css).toContain('.tc-longpress');
    expect(css).toContain('-webkit-touch-callout: none');
    expect(css).toContain('touch-action: manipulation');
    expect(css).not.toContain('touch-action: none');
  });
});

describe('Loaded-only honesty + dead voice rows', () => {
  it('GroupInfoPanel banners loaded-only, voice plays, view-once excluded', () => {
    const panel = read('src/client/components/GroupInfoPanel.tsx');
    expect(panel).toContain('Showing loaded messages only');
    expect(panel).toContain('No shared photos or videos in loaded messages yet.');
    expect(panel).toContain('m.isVoiceNote && !m.isViewOnce');
    expect(panel).toContain('<VoiceNotePlayer');
  });

  it('PinnedBar has no nested interactive and qualifies the count', () => {
    const bar = read('src/client/components/PinnedBar.tsx');
    expect(bar).not.toContain('role="button"');
    expect(bar).toContain('hasMoreHistory');
    expect(bar).toContain("hasMoreHistory ? '+' : ''");
  });

  it('ChatRoomPage passes history state to both', () => {
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('hasMoreHistory={hasMoreHistory}');
    expect(page).toContain('onLoadOlder={() => void loadOlderHistory()}');
  });
});

describe('Small honesty fixes', () => {
  it('recovery-code copy only claims success after the clipboard resolves', () => {
    const settings = read('src/client/components/SettingsPanel.tsx');
    expect(settings).toContain("then(() => setNote('Recovery codes copied'))");
    expect(settings).toContain("setNote('Copy failed — use Download')");
  });

  it('voice note pauses on unmount', () => {
    const player = read('src/client/components/VoiceNotePlayer.tsx');
    expect(player).toContain('if (activeAudio === audio) activeAudio = null;');
  });

  it('manifest/index no longer claim temporary or wrong theme', () => {
    const manifest = read('public/manifest.json');
    const index = read('index.html');
    expect(manifest).not.toContain('temporary');
    expect(manifest).toContain('"theme_color": "#0E1621"');
    expect(manifest).not.toContain('portrait-primary');
    expect(index).not.toContain('temporary');
    expect(index).toContain('content="#0E1621"');
  });
});
