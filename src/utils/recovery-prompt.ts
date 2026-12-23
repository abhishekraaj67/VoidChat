/**
 * Account-recovery prompt (v1.2.66): warn BEFORE lockout, never force.
 * Email stays optional; the banner is dismissible and snoozes for a
 * week per account so it cannot nag on every open.
 */
export interface RecoveryProfile {
  email: string;
  emailPending: string;
  totpEnabled: boolean;
  recoveryCodesRemaining: number;
}

export type RecoveryPromptKind = 'no-email' | 'pending-email' | 'low-codes';

export interface RecoveryPrompt {
  kind: RecoveryPromptKind;
  title: string;
  body: string;
  actionLabel: string;
  section: 'email' | '2fa';
}

export const RECOVERY_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export function recoverySnoozeKey(username: string): string {
  return `voidchat-recovery-snooze-${username.toLowerCase()}`;
}

/** Decide whether to show the prompt. Pure: caller supplies the
 *  snooze timestamp it persisted for this account. */
export function recoveryPrompt(
  profile: RecoveryProfile | null,
  snoozedUntil: number,
  now: number,
): RecoveryPrompt | null {
  if (!profile) return null;
  if (Number.isFinite(snoozedUntil) && snoozedUntil > now) return null;
  if (!profile.email && profile.emailPending) {
    return {
      kind: 'pending-email',
      title: 'Finish adding your recovery email',
      body: 'Your email is not verified yet, so it cannot reset your password. Enter the code we sent to finish — or remove it in Settings.',
      actionLabel: 'Verify email',
      section: 'email',
    };
  }
  if (!profile.email) {
    return {
      kind: 'no-email',
      title: 'No way back in if you forget your password',
      body: profile.totpEnabled
        ? 'This account has no recovery email. Add one (optional) so a forgotten password does not lock you out for good.'
        : 'This account has no recovery email and no two-step verification. Add an email or save recovery codes so a forgotten password does not lock you out for good.',
      actionLabel: 'Add recovery email',
      section: 'email',
    };
  }
  if (profile.totpEnabled && profile.recoveryCodesRemaining <= 2) {
    return {
      kind: 'low-codes',
      title: 'Recovery codes almost used up',
      body: `Only ${profile.recoveryCodesRemaining} recovery code(s) left. Generate a fresh set and save them somewhere safe.`,
      actionLabel: 'Regenerate codes',
      section: '2fa',
    };
  }
  return null;
}
