/**
 * Optional email OTP login (Abhishek, 2026-12-20: "Email OTP lagao",
 * "Optional hoga otp"). Username + password stays the default login;
 * an email code is only an extra way in for accounts that chose to
 * add and verify an email. Nobody is ever forced onto OTP.
 *
 * Codes are 6 digits from the CSPRNG, stored only as a SHA-256 hash
 * (domain-separated by purpose + email), valid 10 minutes, dead after
 * 5 wrong tries, single-use. Sending goes through Resend with the
 * RESEND_API_KEY secret; without the key the caller must say so
 * plainly — never pretend a code was sent.
 */

export const OTP_TTL_MS = 10 * 60_000;
export const OTP_MAX_TRIES = 5;
export const OTP_RESEND_COOLDOWN_MS = 60_000;
export const OTP_DAILY_LIMIT = 10;

export type OtpPurpose = 'login' | 'verify';

export interface OtpEnv {
  RESEND_API_KEY?: string;
  OTP_FROM_EMAIL?: string;
  /** Test seam only; production uses the global fetch. */
  OTP_FETCH?: typeof fetch;
}

const enc = new TextEncoder();

/** Trim + lowercase; returns '' for anything that is not a plausible
 *  single mailbox address. Deliberately strict: no spaces, no display
 *  name, one @, a dot in the domain, bounded length. */
export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return '';
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email)) return '';
  return email;
}

/** 6-digit code from the CSPRNG with rejection sampling (no modulo bias). */
export function generateOtpCode(): string {
  const buf = new Uint32Array(1);
  let n = 0;
  do {
    crypto.getRandomValues(buf);
    n = buf[0];
  } while (n >= 4_294_000_000); // largest multiple of 1e6 below 2^32
  return String(n % 1_000_000).padStart(6, '0');
}

/** Only this hash is ever stored. Purpose + email in the preimage stop
 *  a verify-code hash being replayed as a login code or vice versa. */
export async function otpCodeHash(purpose: OtpPurpose, email: string, code: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`voidchat-otp:${purpose}:${email}:${code}`));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export interface OtpRecord {
  hash: string;
  expiresAt: number;
  tries: number;
  /** verify-purpose codes are bound to the account that asked. */
  username?: string;
}

export interface OtpRateRecord {
  lastSentAt: number;
  day: string; // YYYY-MM-DD (UTC)
  count: number;
}

export function otpDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** May another code go to this email right now? Cooldown + daily cap
 *  apply per email regardless of purpose, so verify + login requests
 *  cannot be combined to spam an inbox. */
export function otpSendAllowed(rate: OtpRateRecord | undefined, now = Date.now()): boolean {
  if (!rate) return true;
  if (now - rate.lastSentAt < OTP_RESEND_COOLDOWN_MS) return false;
  if (rate.day === otpDayKey(now) && rate.count >= OTP_DAILY_LIMIT) return false;
  return true;
}

export function nextOtpRate(rate: OtpRateRecord | undefined, now = Date.now()): OtpRateRecord {
  const day = otpDayKey(now);
  return {
    lastSentAt: now,
    day,
    count: rate && rate.day === day ? rate.count + 1 : 1,
  };
}

export type SendOtpResult =
  | { ok: true }
  | { ok: false; reason: 'not-configured' | 'send-failed' };

/** Send the code via Resend. No API key = honest not-configured, the
 *  caller surfaces that; a non-2xx or network error = send-failed.
 *  The code itself is never logged. */
export async function sendOtpEmail(
  env: OtpEnv | undefined,
  email: string,
  code: string,
  purpose: OtpPurpose,
): Promise<SendOtpResult> {
  const apiKey = env?.RESEND_API_KEY?.trim();
  if (!apiKey) return { ok: false, reason: 'not-configured' };
  const from = env?.OTP_FROM_EMAIL?.trim() || 'onboarding@resend.dev';
  const subject = purpose === 'login'
    ? `${code} is your VoidChat login code`
    : `${code} is your VoidChat email verification code`;
  const text = purpose === 'login'
    ? `Your VoidChat login code is ${code}. It works once and expires in 10 minutes.\n\nIf you did not ask for this, ignore this email — your password login is unchanged.`
    : `Your VoidChat email verification code is ${code}. It works once and expires in 10 minutes.\n\nIf you did not ask for this, ignore this email.`;
  try {
    const doFetch = env?.OTP_FETCH ?? fetch;
    const res = await doFetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [email], subject, text }),
    });
    return res.ok ? { ok: true } : { ok: false, reason: 'send-failed' };
  } catch {
    return { ok: false, reason: 'send-failed' };
  }
}
