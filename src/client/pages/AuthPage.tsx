import React, { useState } from 'react';

export const AuthPage: React.FC<{ onAuth: (username: string, token: string) => void; initialMode?: 'login' | 'signup' }> = ({ onAuth, initialMode = 'login' }) => {
  const [mode, setMode] = useState<'login' | 'signup'>(initialMode);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [need2fa, setNeed2fa] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password, code: code.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { if (data.need2fa) setNeed2fa(true); throw new Error(data.error || 'Failed'); }
      localStorage.setItem('teamchat-user', data.username);
      localStorage.setItem('teamchat-token', data.token);
      onAuth(data.username, data.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally { setBusy(false); }
  };

  return (
    <div className="h-[100dvh] flex items-center justify-center bg-[#0E1621] text-white px-4">
      <form onSubmit={submit} className="w-full max-w-sm bg-[#17212B] rounded-3xl p-7 space-y-4 shadow-2xl ring-1 ring-black/40 tc-fade-up">
        <div className="text-center space-y-1">
          <div className="w-[72px] h-[72px] mx-auto rounded-full bg-gradient-to-b from-[#3390EC] to-[#2B7CD3] flex items-center justify-center text-2xl font-bold shadow-lg">TC</div>
          <h1 className="text-xl font-semibold">Team Chat</h1>
          <p className="text-sm text-[#8B9BAB]">{mode === 'login' ? 'Log in to continue' : 'Create your account'}</p>
        </div>
        <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Username" aria-label="Username" autoComplete="username" required
          className="w-full bg-[#242F3D] rounded-xl px-4 py-3.5 outline-none ring-1 ring-transparent focus:ring-[#3390EC] transition-shadow placeholder:text-[#8B9BAB]" />
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password" autoComplete="current-password" required
          className="w-full bg-[#242F3D] rounded-xl px-4 py-3.5 outline-none ring-1 ring-transparent focus:ring-[#3390EC] transition-shadow placeholder:text-[#8B9BAB]" />
        {need2fa && <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="2FA code (6 digits)" inputMode="numeric"
          className="w-full bg-[#242F3D] rounded-xl px-4 py-3 outline-none placeholder:text-[#8B9BAB]" />}
        {error && <p role="alert" className="rounded-xl bg-rose-950/50 border border-rose-800/60 px-4 py-2.5 text-sm text-rose-200">{error}</p>}
        <button disabled={busy} className="w-full bg-[#3390EC] hover:bg-[#2B7CD3] active:scale-[0.99] font-medium rounded-xl py-3.5 cursor-pointer disabled:opacity-60 transition">
          {busy ? 'Please wait…' : mode === 'login' ? 'Log In' : 'Sign Up'}
        </button>
        <button type="button" onClick={() => { const next = mode === 'login' ? 'signup' : 'login'; setMode(next); window.history.replaceState(null, '', `/${next}`); }}
          className="w-full text-sm text-[#3390EC] cursor-pointer">
          {mode === 'login' ? 'No account? Sign up' : 'Already have an account? Log in'}
        </button>
      </form>
    </div>
  );
};
