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
  /** False when the server has no email provider configured: the
   *  email route is a dead end, so offer recovery codes instead. */
  emailServiceConfigured?: boolean;
}

export type RecoveryPromptKind = 'no-email' | 'pending-email' | 'low-codes';

export interface RecoveryPrompt {
  kind: RecoveryPromptKind;
  title: string;
  body: string;
  /** One short line for the compact chat-list strip. */
  line: string;
  actionLabel: string;
  section: 'email' | '2fa';
}

export const RECOVERY_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export function recoverySnoozeKey(username: string): string {
  return `voidchat-recovery-snooze-${username.toLowerCase()}`;
}

/** Permanent dismiss (the strip's X): never nag this account again. */
export function recoveryDismissKey(username: string): string {
  return `voidchat-recovery-dismissed-${username.toLowerCase()}`;
}

/** Decide whether to show the prompt. Pure: caller supplies the
 *  snooze timestamp it persisted for this account. */
export function recoveryPrompt(
  profile: RecoveryProfile | null,
  snoozedUntil: number,
  now: number,
  dismissed = false,
): RecoveryPrompt | null {
  if (!profile || dismissed) return null;
  if (Number.isFinite(snoozedUntil) && snoozedUntil > now) return null;
  const emailWorks = profile.emailServiceConfigured !== false;
  // No email service + healthy 2FA codes = a working way back in
  // already; prompting for an email nobody can verify is a dead end.
  const codesHealthy = profile.totpEnabled && profile.recoveryCodesRemaining > 2;
  if (!profile.email && profile.emailPending) {
    if (!emailWorks) {
      if (codesHealthy) return null;
      return {
        kind: 'pending-email',
        title: 'Email codes are not available yet',
        body: 'Email verification is not set up on this server, so that email cannot be verified. Save recovery codes instead — they work without email.',
        line: 'Email codes are unavailable — save recovery codes instead',
        actionLabel: 'Save recovery codes',
        section: '2fa',
      };
    }
    return {
      kind: 'pending-email',
      title: 'Finish adding your recovery email',
      body: 'Your email is not verified yet, so it cannot reset your password. Enter the code we sent to finish — or remove it in Settings.',
      line: 'Recovery email not verified yet',
      actionLabel: 'Verify email',
      section: 'email',
    };
  }
  if (!profile.email) {
    if (!emailWorks) {
      if (codesHealthy) return null;
      return {
        kind: 'no-email',
        title: 'No way back in if you forget your password',
        body: 'Email codes are not set up on this server. Save recovery codes instead — they work without email, so a forgotten password does not lock you out for good.',
        line: 'No recovery set up — save recovery codes',
        actionLabel: 'Save recovery codes',
        section: '2fa',
      };
    }
    return {
      kind: 'no-email',
      title: 'No way back in if you forget your password',
      body: profile.totpEnabled
        ? 'This account has no recovery email. Add one (optional) so a forgotten password does not lock you out for good.'
        : 'This account has no recovery email and no two-step verification. Add an email or save recovery codes so a forgotten password does not lock you out for good.',
      line: 'No recovery email set up',
      actionLabel: 'Add recovery email',
      section: 'email',
    };
  }
  if (profile.totpEnabled && profile.recoveryCodesRemaining <= 2) {
    return {
      kind: 'low-codes',
      title: 'Recovery codes almost used up',
      body: `Only ${profile.recoveryCodesRemaining} recovery code(s) left. Generate a fresh set and save them somewhere safe.`,
      line: 'Recovery codes almost used up',
      actionLabel: 'Regenerate codes',
      section: '2fa',
    };
  }
  return null;
}
