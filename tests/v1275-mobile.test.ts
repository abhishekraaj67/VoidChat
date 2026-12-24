import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// v1.2.79 (Abhishek, 23 Dec 2026): "Chat m reply ka option nahi h na
// reaction" + "Mobile friendly bana". Reply/reaction lived only in a
// compact hover-style toolbar; on a phone it was undiscoverable and
// could hide under the composer. Now an explicit open (long-press /
// right-click / tap / keyboard) is a labelled bottom sheet, and the
// whole app gets a 44px touch floor, keyboard-safe app height,
// safe-area margins and no page-level horizontal scroll.
const read = (f: string) => readFileSync(f, 'utf8');

describe('message action sheet (reply + reaction on touch)', () => {
  it('sheet shows all six reactions at 44px+ with selected state', () => {
    const s = read('src/client/components/MessageActionMenu.tsx');
    expect(s).toContain("export const QUICK_EMOJIS = ['❤️', '👍', '😂', '😮', '😢', '🔥']");
    expect(s).toContain("presentation?: 'toolbar' | 'sheet'");
    expect(s).toContain('data-message-sheet="true"');
    expect(s).toContain('aria-label="React to message"');
    expect(s).toContain('min-w-11 h-12');
    expect(s).toContain('aria-pressed={hasReacted}');
  });

  it('sheet has labelled Reply/Copy/Forward/Pin/Edit/Report, Delete separated', () => {
    const s = read('src/client/components/MessageActionMenu.tsx');
    for (const label of ['> Reply', '> Forward', "{isPinned ? 'Unpin' : 'Pin'}", '> Edit', '> Report', '> Delete', 'Delete for me', 'Delete for everyone']) {
      expect(s).toContain(label);
    }
    expect(s).toContain('min-h-12 flex items-center gap-3');
    // Destructive group sits below a divider, not beside Reply.
    expect(s.indexOf('> Report')).toBeLessThan(s.indexOf('> Delete'));
    expect(s).toContain('my-2 border-t border-[#242F3D]');
  });

  it('sheet stays inside the viewport: fixed, dynamic height, safe-area, backdrop close', () => {
    const s = read('src/client/components/MessageActionMenu.tsx');
    expect(s).toContain('fixed inset-0 z-[80]');
    expect(s).toContain('max-h-[calc(var(--app-height,100dvh)-16px)]');
    expect(s).toContain('env(safe-area-inset-bottom, 0px)');
    expect(s).toContain('if (e.target === e.currentTarget) onClose?.()');
    expect(s).toContain('role="dialog"');
  });

  it('long-press opens the sheet from any bubble part, incl. media/poll/approval buttons', () => {
    const s = read('src/client/components/ChatArea.tsx');
    expect(s).toContain("longPress.bind(msg.id, 'input,textarea,select,[data-no-longpress]')");
    expect(s).not.toContain("'a,button,input,textarea,select,[data-no-longpress]'");
    expect(s).toContain("presentation={activeActionMenuId === msg.id ? 'sheet' : 'toolbar'}");
    expect(s).toContain('useBackClose(activeActionMenuId !== null');
    // Sticker favorite/save survives inside the sheet, no competing menu.
    expect(s).toContain("label: 'Add sticker to favorites'");
    expect(s).toContain("label: 'Save sticker to pack'");
  });

  it('reply quote bar + reaction pills are 44px and toggle with count', () => {
    const input = read('src/client/components/MessageInput.tsx');
    expect(input).toContain('id="reply-preview-banner"');
    expect(input).toContain('Replying to {replyingTo.senderName}');
    expect(input).toContain('aria-label="Cancel reply"');
    const area = read('src/client/components/ChatArea.tsx');
    expect(area).toContain('inline-flex min-h-11 items-center gap-1.5 px-3 py-2 rounded-full text-sm');
    expect(area).toContain('onClick={() => onReact(msg.id, emoji)}');
    expect(area).toContain('{userIds.length}');
  });
});

describe('mobile foundation', () => {
  it('44px touch floor on coarse pointers / small screens, no horizontal page scroll', () => {
    const css = read('src/index.css');
    expect(css).toContain('@media (pointer: coarse), (max-width: 640px)');
    expect(css).toContain('button, [role="button"] { min-height: 44px; min-width: 44px; }');
    expect(css).toContain('overflow-x: clip');
    expect(css).toContain('--app-height: 100dvh');
    expect(css).toContain('.tc-modal-panel');
    expect(css).toContain('max-height: calc(var(--app-height, 100dvh) - 24px)');
    expect(css).toContain('env(safe-area-inset-bottom, 0px)');
    // The old 40px floor is gone.
    expect(css).not.toContain('button { min-height: 40px; }');
  });

  it('keyboard: visualViewport drives app height; last message stays visible', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('window.visualViewport?.height');
    expect(app).toContain("setProperty('--app-height'");
    expect(app).toContain('h-[var(--app-height,100dvh)]');
    const area = read('src/client/components/ChatArea.tsx');
    expect(area).toContain("window.visualViewport?.addEventListener('resize', onViewportResize)");
    expect(area).toContain('nearBottomRef.current');
  });

  it('composer panel: tabs scroll inside, close stays visible, panel height is keyboard-safe', () => {
    const s = read('src/client/components/MessageInput.tsx');
    expect(s).toContain('max-h-[min(460px,calc(var(--app-height,100dvh)*0.55))]');
    expect(s).toContain('flex-1 min-w-0 items-center gap-1 overflow-x-auto no-scrollbar');
    expect(s).toContain('min-h-11 shrink-0 px-3.5 py-2 rounded-full');
    expect(s).toContain('aria-label="Close panel" className="w-11 h-11 shrink-0');
    expect(s).toContain('env(safe-area-inset-left, 0px)');
  });

  it('chat list: row menu is a mobile bottom sheet, folder tabs never shrink, FAB is safe-area aware', () => {
    const s = read('src/client/pages/LandingPage.tsx');
    expect(s).toContain('fixed inset-x-3 bottom-3 z-[70]');
    expect(s).toContain('aria-label="Close chat options"');
    expect(s).toContain('min-h-11 shrink-0 px-2 py-2 text-sm font-medium whitespace-nowrap');
    expect(s).toContain("bottom: 'max(16px, env(safe-area-inset-bottom, 0px))'");
    expect(s).toContain('tc-modal-backdrop');
  });

  it('header menu: fits, scrolls, destructive actions separated', () => {
    const s = read('src/client/components/Header.tsx');
    expect(s).toContain('max-w-[calc(100vw-16px)]');
    expect(s).toContain('max-h-[calc(var(--app-height,100dvh)-76px)]');
    expect(s).toContain('w-11 h-11 rounded-full');
    expect(s.indexOf('Send silently')).toBeLessThan(s.indexOf('Clear history'));
    expect(s).toContain('my-1.5 border-t border-[#242F3D]');
  });

  it('settings/info/group/confirm modals use dynamic-height safe panels with 44px close', () => {
    for (const f of [
      'src/client/components/SettingsPanel.tsx',
      'src/client/components/InfoPanel.tsx',
      'src/client/components/GroupInfoPanel.tsx',
      'src/client/components/ConfirmationModal.tsx',
    ]) {
      const s = read(f);
      expect(s).toContain('tc-modal-backdrop');
      expect(s).toContain('tc-modal-panel');
      expect(s).not.toContain('max-h-[88vh]');
      expect(s).not.toContain('max-h-[85dvh]');
    }
    expect(read('src/client/components/SettingsPanel.tsx')).toContain('w-11 h-11 shrink-0 rounded-full');
    expect(read('src/client/components/GroupInfoPanel.tsx')).toContain('min-h-11 px-3 py-2.5 border-b-2');
  });

  it('poll/approval/sticker/search/pinned controls are 44px', () => {
    expect(read('src/client/components/PollCard.tsx')).toContain('block w-full min-h-11 text-left');
    expect(read('src/client/components/ApprovalCard.tsx')).toContain('min-h-11 rounded-full bg-amber-400');
    expect(read('src/client/components/StickerPanel.tsx')).toContain('absolute -top-2 -right-2 w-11 h-11');
    expect(read('src/client/components/SearchBar.tsx')).toContain('w-11 h-11 grid place-items-center rounded-full');
    expect(read('src/client/components/PinnedBar.tsx')).toContain('w-11 h-11 grid place-items-center rounded-full');
  });

  it('auth/join scroll inside the keyboard-safe height instead of hiding behind it', () => {
    expect(read('src/client/pages/AuthPage.tsx')).toContain('max-h-[var(--app-height,100dvh)] overflow-y-auto');
    expect(read('src/client/pages/JoinRoomPage.tsx')).toContain('max-h-[var(--app-height,100dvh)] overflow-y-auto');
  });

  it('version is 1.2.90 everywhere it is asserted', () => {
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.90'");
    expect(read('package.json')).toContain('"version": "1.2.90"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
  });
});
