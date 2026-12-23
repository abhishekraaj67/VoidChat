import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { recoveryPrompt, recoverySnoozeKey, RECOVERY_SNOOZE_MS } from '../src/utils/recovery-prompt.ts';

// No-email recovery prompt (Batch D item 3): warn before lockout,
// email stays optional, snooze stops nagging.
const base = { email: '', emailPending: '', totpEnabled: false, recoveryCodesRemaining: 0 };
const now = 1_800_000_000_000;

describe('v1.2.69 recovery prompt decision', () => {
  it('no email and no 2FA prompts with both options named', () => {
    const p = recoveryPrompt(base, 0, now);
    expect(p?.kind).toBe('no-email');
    expect(p?.section).toBe('email');
    expect(p?.body).toContain('recovery codes');
  });
  it('no email but 2FA on still prompts for email', () => {
    const p = recoveryPrompt({ ...base, totpEnabled: true, recoveryCodesRemaining: 9 }, 0, now);
    expect(p?.kind).toBe('no-email');
  });
  it('pending email prompts to verify, not to add again', () => {
    const p = recoveryPrompt({ ...base, emailPending: 'a@b.example' }, 0, now);
    expect(p?.kind).toBe('pending-email');
    expect(p?.actionLabel).toBe('Verify email');
  });
  it('verified email + healthy codes stays silent', () => {
    expect(recoveryPrompt({ email: 'a@b.example', emailPending: '', totpEnabled: true, recoveryCodesRemaining: 8 }, 0, now)).toBeNull();
    expect(recoveryPrompt({ email: 'a@b.example', emailPending: '', totpEnabled: false, recoveryCodesRemaining: 0 }, 0, now)).toBeNull();
  });
  it('low recovery codes prompt regeneration', () => {
    const p = recoveryPrompt({ email: 'a@b.example', emailPending: '', totpEnabled: true, recoveryCodesRemaining: 1 }, 0, now);
    expect(p?.kind).toBe('low-codes');
    expect(p?.section).toBe('2fa');
  });
  it('snooze hides it for a week, then it returns', () => {
    expect(recoveryPrompt(base, now + RECOVERY_SNOOZE_MS, now)).toBeNull();
    expect(recoveryPrompt(base, now - 1, now)?.kind).toBe('no-email');
    expect(RECOVERY_SNOOZE_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
  it('unknown profile never prompts; snooze key is per-account', () => {
    expect(recoveryPrompt(null, 0, now)).toBeNull();
    expect(recoverySnoozeKey('Alice')).not.toBe(recoverySnoozeKey('bob'));
  });
  it('banner wires into Settings deep-link with snooze', () => {
    const landing = readFileSync('src/client/pages/LandingPage.tsx', 'utf8');
    expect(landing).toContain('Remind me in a week');
    expect(landing).toContain('setSettingsSection(prompt.section)');
    const settings = readFileSync('src/client/components/SettingsPanel.tsx', 'utf8');
    expect(settings).toContain('initialSection');
  });
});
