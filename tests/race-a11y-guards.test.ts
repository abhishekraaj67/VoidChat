import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('async race guards', () => {
  it('Settings security actions are serialized behind one busy guard', () => {
    const s = read('src/client/components/SettingsPanel.tsx');
    expect(s).toContain('busyRef');
    expect(s).toContain("act('change-password'");
    expect(s).toContain("act('setup-2fa'");
    expect(s).toContain("act('regen-codes'");
    // No bare promise chains left on security actions.
    expect(s).not.toContain('changePassword(pw, newPw).then');
    expect(s).not.toContain('setup2fa(pw).then');
    expect(s).not.toContain('regenerateRecoveryCodes(code.trim(), pw).then');
  });

  it('Settings load cannot overwrite unsaved edits or apply stale results', () => {
    const s = read('src/client/components/SettingsPanel.tsx');
    expect(s).toContain('loadSeq');
    expect(s).toContain('dirtyRef');
    expect(s).toContain('photoGen');
  });

  it('GroupInfo actions are serialized and notes render outside the group branch', () => {
    const s = read('src/client/components/GroupInfoPanel.tsx');
    expect(s).toContain('actBusyRef');
    expect(s).toContain('role="status"');
    // Success notes only after the server confirms.
    expect(s).not.toContain("act('rotate-invite'); setNote(");
    // Typed input survives a failed add/topic.
    expect(s).toContain("void act('add', name).then((ok) => { if (ok) setAddName(''); })");
  });

  it('Forward has generation token, stable id, load states and busy-close block', () => {
    const s = read('src/client/pages/ChatRoomPage.tsx');
    expect(s).toContain('forwardGen');
    expect(s).toContain('forwardIntentRef');
    expect(s).not.toContain('messageId: `fwd-${Date.now()}`');
    expect(s).toContain("forwardLoad === 'error'");
    expect(s).toContain('Only text messages can be forwarded');
    expect(s).toContain('useBackClose(!!forwardMsg, closeForward)');
  });
});

describe('accessibility guards', () => {
  it('spoiler is keyboard-reachable and hidden from screen readers until revealed', () => {
    const s = read('src/utils/textFormatter.tsx');
    expect(s).toContain('role="button"');
    expect(s).toContain('aria-expanded={false}');
    expect(s).toContain('<span aria-hidden="true">{children}</span>');
    expect(s).toContain("e.key === 'Enter'");
  });

  it('inputs keep a visible focus indicator', () => {
    const s = read('src/index.css');
    expect(s).not.toContain('input:focus-visible, textarea:focus-visible, select:focus-visible { outline: none; }');
    expect(s).toContain('input:focus-visible, textarea:focus-visible, select:focus-visible { outline: 2px solid var(--accent)');
  });
});
