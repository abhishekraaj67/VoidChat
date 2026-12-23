import React, { useState } from 'react';
import { getApiBaseUrl, isNativeMobileApp } from '../../services/api';
import { safeSet, safeRemove } from '../../utils/storage.ts';

const inputCls = 'w-full bg-[#242F3D] rounded-xl px-4 py-3.5 outline-none ring-1 ring-transparent focus:ring-[#3390EC] transition-shadow placeholder:text-[#8B9BAB]';

/** Username + password is the default login. Email OTP is an
 *  optional extra route for accounts that added a verified email —
 *  nobody needs an email to sign up or log in. */
export const AuthPage: React.FC<{ onAuth: (username: string, token: string) => void }> = ({ onAuth }) => {
  const [mode, setMode] = useState<'login' | 'signup' | 'otp'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [need2fa, setNeed2fa] = useState(false);
  const [useRecovery, setUseRecovery] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otp, setOtp] = useState('');

  const fail = (err: unknown) => {
    // Timeout/network failures arrive as raw browser text ("signal
    // timed out", "Failed to fetch") — never show those to the user.
    // Server errors (wrong password, lockout) keep their message.
    const name = err instanceof Error ? err.name : '';
    setError(name === 'TimeoutError' || name === 'AbortError' || err instanceof TypeError
      ? 'Connection timed out — check your connection and try again.'
      : err instanceof Error ? err.message : 'Failed');
  };

  const finishAuth = (data: { username: string; token: string }) => {
    // Cookie session is already set server-side; a storage throw
    // (private mode/quota) must not turn a good login into an error.
    safeSet('local', 'voidchat-user', data.username);
    // Web: session lives in an HttpOnly cookie, never in web storage.
    // Capacitor native shell cannot use cross-origin cookies, so it
    // keeps the Bearer token.
    if (isNativeMobileApp()) safeSet('local', 'voidchat-token', data.token);
    else safeRemove('local', 'voidchat-token');
    onAuth(data.username, data.token);
  };

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${getApiBaseUrl()}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(''); setNote('');
    try {
      const { res, data } = await post(`/api/auth/${mode}`, {
        username: username.trim(), password, code: code.trim() || undefined,
        ...(mode === 'signup' && email.trim() ? { email: email.trim() } : {}),
      });
      if (!res.ok) { if (data.need2fa) setNeed2fa(true); throw new Error(data.error || 'Failed'); }
      finishAuth(data);
    } catch (err) { fail(err); } finally { setBusy(false); }
  };

  const requestOtp = async () => {
    setBusy(true); setError(''); setNote('');
    try {
      const { res, data } = await post('/api/auth/otp/request', { email: email.trim() });
      if (!res.ok) throw new Error(data.error || 'Failed');
      setOtpSent(true);
      setNote(data.message || 'If an account uses this email, a login code is on its way.');
    } catch (err) { fail(err); } finally { setBusy(false); }
  };

  const submitOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!otpSent) { await requestOtp(); return; }
    setBusy(true); setError(''); setNote('');
    try {
      const { res, data } = await post('/api/auth/otp/verify', {
        email: email.trim(), otp: otp.trim(), code: code.trim() || undefined,
      });
      if (!res.ok) { if (data.need2fa) setNeed2fa(true); throw new Error(data.error || 'Failed'); }
      finishAuth(data);
    } catch (err) { fail(err); } finally { setBusy(false); }
  };

  const switchMode = (next: 'login' | 'signup' | 'otp') => {
    setMode(next); setNeed2fa(false); setCode(''); setError(''); setNote('');
    setUseRecovery(false); setOtpSent(false); setOtp('');
  };

  return (
    <div className="min-h-[var(--app-height,100dvh)] max-h-[var(--app-height,100dvh)] overflow-y-auto overscroll-contain flex items-center justify-center bg-[#0E1621] text-white px-4 py-4 tc-safe-top tc-safe-bottom">
      <form onSubmit={mode === 'otp' ? submitOtp : submit} className="w-full max-w-sm my-auto bg-[#17212B] rounded-3xl p-5 sm:p-7 space-y-4 shadow-2xl ring-1 ring-black/40 tc-fade-up">
        <div className="text-center space-y-1">
          <div className="w-[72px] h-[72px] mx-auto rounded-full bg-[#3390EC] flex items-center justify-center text-2xl font-bold text-white shadow-lg">VC</div>
          <h1 className="text-xl font-semibold">VoidChat</h1>
          <p className="text-sm text-[#8B9BAB]">
            {mode === 'login' ? 'Log in to continue'
              : mode === 'signup' ? 'Create your account'
              : 'Log in with an email code (optional)'}
          </p>
        </div>

        {mode === 'otp' ? (
          <>
            <input type="email" value={email} onChange={(e) => { setEmail(e.target.value); setOtpSent(false); setOtp(''); setNeed2fa(false); }}
              placeholder="Email" aria-label="Email" autoComplete="email" required className={inputCls} />
            {otpSent && <input value={otp} onChange={(e) => setOtp(e.target.value)} placeholder="6-digit code from your email"
              inputMode="numeric" autoComplete="one-time-code" aria-label="Email login code" required className={inputCls} />}
            {need2fa && <input value={code} onChange={(e) => setCode(e.target.value)}
              placeholder={useRecovery ? 'Recovery code (XXXX-XXXX-XXXX)' : '2FA code (6 digits)'}
              inputMode={useRecovery ? 'text' : 'numeric'} autoComplete={useRecovery ? 'off' : 'one-time-code'}
              autoCapitalize="characters" spellCheck={false} aria-label={useRecovery ? 'Recovery code' : 'Two-factor code'}
              className={inputCls} />}
            {need2fa && <button type="button" onClick={() => { setUseRecovery((v) => !v); setCode(''); }}
              className="w-full min-h-11 py-2 text-sm text-[#3390EC] cursor-pointer">
              {useRecovery ? 'Use authenticator code instead' : 'Lost your authenticator? Use a recovery code'}
            </button>}
            {note && <p role="status" className="rounded-xl bg-[#242F3D] px-4 py-2.5 text-sm text-[#8B9BAB]">{note}</p>}
            {error && <p role="alert" className="rounded-xl bg-rose-950/50 border border-rose-800/60 px-4 py-2.5 text-sm text-rose-200">{error}</p>}
            <button type="submit" disabled={busy} aria-busy={busy} className="w-full bg-[#3390EC] hover:brightness-95 active:scale-[0.99] font-medium rounded-xl py-3.5 cursor-pointer disabled:opacity-60 transition">
              {busy ? 'Please wait…' : otpSent ? 'Log In' : 'Send code'}
            </button>
            {otpSent && <button type="button" disabled={busy} onClick={requestOtp}
              className="w-full min-h-11 py-2 text-sm text-[#3390EC] cursor-pointer disabled:opacity-60">
              Send a new code
            </button>}
            <button type="button" onClick={() => switchMode('login')}
              className="w-full min-h-11 py-2 text-sm text-[#3390EC] cursor-pointer">
              Use username and password instead
            </button>
          </>
        ) : (
          <>
            <input value={username} onChange={(e) => { setUsername(e.target.value); if (need2fa) { setNeed2fa(false); setCode(''); } }} placeholder="Username" aria-label="Username" autoComplete="username" required
              className={inputCls} />
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={mode === 'signup' ? 'Password (min 6 characters)' : 'Password'} aria-label="Password" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} required
              className={inputCls} />
            {mode === 'signup' && <input type="email" value={email} onChange={(e) => setEmail(e.target.value)}
              placeholder="Email (optional — for OTP login)" aria-label="Email (optional)" autoComplete="email"
              className={inputCls} />}
            {need2fa && <input value={code} onChange={(e) => setCode(e.target.value)}
              placeholder={useRecovery ? 'Recovery code (XXXX-XXXX-XXXX)' : '2FA code (6 digits)'}
              inputMode={useRecovery ? 'text' : 'numeric'} autoComplete={useRecovery ? 'off' : 'one-time-code'}
              autoCapitalize="characters" spellCheck={false} aria-label={useRecovery ? 'Recovery code' : 'Two-factor code'}
              className={inputCls} />}
            {need2fa && <button type="button" onClick={() => { setUseRecovery((v) => !v); setCode(''); }}
              className="w-full min-h-11 py-2 text-sm text-[#3390EC] cursor-pointer">
              {useRecovery ? 'Use authenticator code instead' : 'Lost your authenticator? Use a recovery code'}
            </button>}
            {error && <p role="alert" className="rounded-xl bg-rose-950/50 border border-rose-800/60 px-4 py-2.5 text-sm text-rose-200">{error}</p>}
            <button type="submit" disabled={busy} aria-busy={busy} className="w-full bg-[#3390EC] hover:brightness-95 active:scale-[0.99] font-medium rounded-xl py-3.5 cursor-pointer disabled:opacity-60 transition">
              {busy ? 'Please wait…' : mode === 'login' ? 'Log In' : 'Sign Up'}
            </button>
            {mode === 'login' && <button type="button" onClick={() => switchMode('otp')}
              className="w-full min-h-11 py-2 text-sm text-[#3390EC] cursor-pointer">
              Log in with email code (optional)
            </button>}
            <button type="button" onClick={() => switchMode(mode === 'login' ? 'signup' : 'login')}
              className="w-full min-h-11 py-2 text-sm text-[#3390EC] cursor-pointer">
              {mode === 'login' ? 'No account? Sign up' : 'Already have an account? Log in'}
            </button>
          </>
        )}
      </form>
    </div>
  );
};
