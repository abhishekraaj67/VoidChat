import React, { useEffect, useState } from 'react';
import { getProfile, updateProfile, listSessions, revokeSessions, setup2fa, enable2fa, disable2fa, createBot, Profile } from '../../services/api.ts';
import { APP_VERSION } from '../../version.ts';

/** Phase 4 settings: profile, privacy, blocked, sessions, 2FA. */
export const SettingsPanel: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [sessions, setSessions] = useState<Array<{ id: string; createdAt: number }>>([]);
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [blockName, setBlockName] = useState('');
  const [note, setNote] = useState('');
  const [botName, setBotName] = useState('');
  const [theme, setTheme] = useState(localStorage.getItem('teamchat-theme') || 'dark');
  const applyTheme = (t: string, accent?: string) => {
    setTheme(t); localStorage.setItem('teamchat-theme', t);
    document.documentElement.dataset.theme = t;
    if (accent) { document.documentElement.dataset.accent = accent; document.documentElement.style.setProperty('--accent', accent); localStorage.setItem('teamchat-accent', accent); }
  };
  const load = () => { getProfile().then(setProfile).catch(() => setNote('Login required')); listSessions().then(setSessions).catch(() => undefined); };
  useEffect(() => {
    load();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const save = async () => { if (!profile) return; await updateProfile({ displayName: profile.displayName, bio: profile.bio, photo: profile.photo, privacy: profile.privacy }).catch(() => undefined); setNote('Saved ✓'); };
  const onPhoto = (f: File) => { const r = new FileReader(); r.onload = () => setProfile((p) => (p ? { ...p, photo: String(r.result) } : p)); r.readAsDataURL(f); };
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-[#17212B] text-white rounded-2xl w-full max-w-md max-h-[88vh] overflow-auto p-5 pb-6 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center"><h2 className="font-semibold text-lg">Settings</h2>
          <button type="button" onClick={onClose} className="ml-auto cursor-pointer">✕</button></div>
        {!profile ? <p className="text-sm text-[#8B9BAB]">{note || 'Loading…'}</p> : (<>
          <div className="flex items-center gap-3">
            {profile.photo ? <img src={profile.photo} alt="" className="w-16 h-16 rounded-full object-cover" />
              : <div className="w-16 h-16 rounded-full bg-[#3390EC] flex items-center justify-center text-xl font-bold">{profile.username.slice(0, 2).toUpperCase()}</div>}
            <label className="text-sm text-[#3390EC] cursor-pointer">Change photo
              <input type="file" accept="image/*" className="hidden" onChange={(e) => e.target.files?.[0] && onPhoto(e.target.files[0])} /></label>
          </div>
          <label className="block text-xs text-[#8B9BAB]">Display name
            <input value={profile.displayName} onChange={(e) => setProfile({ ...profile, displayName: e.target.value })} className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white outline-none" /></label>
          <label className="block text-xs text-[#8B9BAB]">Bio
            <input value={profile.bio} onChange={(e) => setProfile({ ...profile, bio: e.target.value })} placeholder="About you" className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white outline-none" /></label>
          <div className="grid grid-cols-2 gap-2 text-xs text-[#8B9BAB]">
            <label>Last seen
              <select value={profile.privacy.lastSeen} onChange={(e) => setProfile({ ...profile, privacy: { ...profile.privacy, lastSeen: e.target.value } })} className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white outline-none">
                <option value="everyone">Everyone</option><option value="contacts">Contacts</option><option value="nobody">Nobody</option></select></label>
            <label>Profile photo
              <select value={profile.privacy.photo} onChange={(e) => setProfile({ ...profile, privacy: { ...profile.privacy, photo: e.target.value } })} className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white outline-none">
                <option value="everyone">Everyone</option><option value="contacts">Contacts</option><option value="nobody">Nobody</option></select></label>
          </div>
          <button type="button" onClick={save} className="w-full bg-[#3390EC] rounded-xl py-2.5 font-medium cursor-pointer">Save profile</button>
          <div>
            <h3 className="font-medium mb-1">Blocked users</h3>
            {profile.blocked.map((u) => (
              <div key={u} className="flex items-center py-1 text-sm"><span>{u}</span>
                <button type="button" className="ml-auto text-[#3390EC] cursor-pointer" onClick={() => updateProfile({ unblock: u }).then(load)}>Unblock</button></div>))}
            <div className="flex gap-2 mt-1">
              <input value={blockName} onChange={(e) => setBlockName(e.target.value)} placeholder="Username to block" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
              <button type="button" className="bg-[#242F3D] rounded-xl px-3 cursor-pointer" onClick={() => { if (blockName.trim()) updateProfile({ block: blockName.trim() }).then(() => { setBlockName(''); load(); }); }}>Block</button>
            </div>
          </div>
          <div>
            <h3 className="font-medium mb-1">Sessions ({sessions.length})</h3>
            {sessions.map((s) => <div key={s.id} className="text-sm text-[#8B9BAB] py-0.5">Session {s.id} · {new Date(s.createdAt).toLocaleString()}</div>)}
            <button type="button" className="mt-1 text-sm text-red-400 cursor-pointer" onClick={() => revokeSessions().then(() => { localStorage.removeItem('teamchat-token'); setNote('All sessions revoked — log in again'); load(); })}>Terminate all sessions</button>
          </div>
          <div>
            <h3 className="font-medium mb-1">Two-step verification {profile.totpEnabled ? '✓ on' : ''}</h3>
            {profile.totpEnabled
              ? <button type="button" className="text-sm text-red-400 cursor-pointer" onClick={() => disable2fa().then(load)}>Disable 2FA</button>
              : (<>
                {!secret && <button type="button" className="text-sm text-[#3390EC] cursor-pointer" onClick={() => setup2fa().then((d) => setSecret(d.secret)).catch(() => undefined)}>Set up 2FA</button>}
                {secret && <div className="space-y-2">
                  <p className="text-xs text-[#8B9BAB] break-all">Secret (authenticator app me add karo): <b className="text-white">{secret}</b></p>
                  <div className="flex gap-2">
                    <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="6-digit code" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
                    <button type="button" className="bg-[#3390EC] rounded-xl px-3 cursor-pointer" onClick={() => enable2fa(code.trim()).then(() => { setSecret(''); setNote('2FA on ✓'); load(); }).catch(() => setNote('Wrong code'))}>Enable</button>
                  </div></div>}
              </>)}
          </div>
          <div>
            <h3 className="font-medium mb-1">Theme</h3>
            <div className="flex gap-2">
              <button type="button" onClick={() => applyTheme('dark')} className={`px-3 py-1.5 rounded-full text-sm cursor-pointer ${theme === 'dark' ? 'bg-[#3390EC]' : 'bg-[#242F3D]'}`}>Dark</button>
              <button type="button" onClick={() => applyTheme('light')} className={`px-3 py-1.5 rounded-full text-sm cursor-pointer ${theme === 'light' ? 'bg-[#3390EC]' : 'bg-[#242F3D]'}`}>Light</button>
              {['#3390EC', '#7c5cff', '#00b894', '#e17055', '#e84393'].map((c) => (
                <button key={c} type="button" aria-label={`Accent ${c}`} onClick={() => applyTheme(theme, c)}
                  className="w-7 h-7 rounded-full cursor-pointer" style={{ background: c }} />))}
            </div>
          </div>
          <div>
            <h3 className="font-medium mb-1">Create bot</h3>
            <div className="flex gap-2">
              <input value={botName} onChange={(e) => setBotName(e.target.value)} placeholder="Bot name" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
              <button type="button" className="bg-[#3390EC] rounded-xl px-3 cursor-pointer"
                onClick={() => { if (botName.trim()) createBot(botName.trim()).then((u) => { setNote(`Bot created: ${u} — PEOPLE list se chat karo, /help bhejo`); setBotName(''); }).catch((e) => setNote(e instanceof Error ? e.message : 'Failed')); }}>Create</button>
            </div>
          </div>
          {note && <p className="text-sm text-[#8B9BAB]">{note}</p>}
          <div className="pt-2 border-t border-black/30 space-y-2">
            <button type="button" className="w-full py-2.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 text-sm font-medium cursor-pointer"
              onClick={() => { localStorage.removeItem('teamchat-token'); localStorage.removeItem('teamchat-user'); window.location.reload(); }}>
              Log Out
            </button>
            <div className="text-center text-xs text-[#5D7285]">VoidChat v{APP_VERSION}</div>
          </div>
        </>)}
      </div>
    </div>
  );
};
