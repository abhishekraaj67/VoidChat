import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Ban-confirm + remaining focus traps 2026-12-17 (Assistant 87):
// window.confirm is gone — Ban, Reset link and call-leave use the
// in-app ConfirmationModal (themed, focus-trapped, Escape = top only).
const read = (f: string) => readFileSync(f, 'utf8');

describe('no window.confirm anywhere', () => {
  it('src has zero window.confirm calls', () => {
    for (const f of [
      'src/client/components/GroupInfoPanel.tsx',
      'src/client/pages/ChatRoomPage.tsx',
      'src/client/pages/LandingPage.tsx',
      'src/client/components/ConfirmationModal.tsx',
    ]) {
      expect(read(f), f).not.toContain('window.confirm');
    }
  });
});

describe('ban / reset-link confirm modal', () => {
  const panel = read('src/client/components/GroupInfoPanel.tsx');
  it('Ban opens the modal with the ban warning, red-400 for contrast', () => {
    expect(panel).toContain("title: `Ban ${m}?`");
    expect(panel).toContain('invite link se bhi wapas join nahi kar payega');
    expect(panel).toContain('text-red-400 font-semibold');
    expect(panel).not.toContain('text-red-500');
  });
  it('Reset link opens the modal; confirm runs rotate-invite', () => {
    expect(panel).toContain("title: 'Reset invite link?'");
    expect(panel).toContain("act('rotate-invite'");
    expect(panel).toContain('<ConfirmationModal');
  });
});

describe('call-leave confirm + Escape top-dialog only', () => {
  it('back during a minimized call opens the leave modal with call copy', () => {
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('if (callActive) { setIsLeaveConfirmOpen(true); return; }');
    expect(page).toContain('Call chal rahi hai — chat chhodne se call kat jayegi. Leave karein?');
  });
  it('ConfirmationModal Escape is capture + stopPropagation', () => {
    const modal = read('src/client/components/ConfirmationModal.tsx');
    expect(modal).toContain('e.stopPropagation(); onClose()');
    expect(modal).toContain("window.addEventListener('keydown', onKey, true)");
  });
});

describe('remaining dialogs trap focus', () => {
  it('forward, drawer, story, profile and expanded call are trapped', () => {
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('useFocusTrap<HTMLDivElement>(!!forwardMsg)');
    expect(page).toContain('ref={forwardTrapRef}');
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('ref={drawerTrapRef}');
    expect(landing).toContain('ref={storyTrapRef}');
    expect(landing).toContain('ref={profileTrapRef}');
    const call = read('src/client/components/VoiceCallModal.tsx');
    expect(call).toContain("useFocusTrap<HTMLDivElement>(!minimized && callState !== 'idle')");
    expect(call).toContain('aria-hidden={minimized || undefined}');
  });
});
