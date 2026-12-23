import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, UserCircle2, Lock, MessageSquare, MonitorSmartphone,
  ShieldCheck, Globe, LogOut, Camera, ChevronRight, Mail, Bot,
} from 'lucide-react';
import { getProfile, updateProfile, listSessions, revokeSessions, revokeOtherSessions, setup2fa, enable2fa, disable2fa, regenerateRecoveryCodes, changePassword, requestAddEmail, confirmEmail, removeEmail, logout, listReports, resolveReport, Profile, UserReport } from '../../services/api.ts';
import { APP_VERSION } from '../../version.ts';
import { safeSet, purgeUserStorage } from '../../utils/storage.ts';
import { isProfileDirty, profileDraftOf, ProfileDraft } from '../../utils/settings-dirty.ts';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';
import { applyTheme as applyThemeShared, getTheme, onThemeChange } from '../../utils/theme.ts';
import { BotsSection } from './BotsSection.tsx';

type SettingsSection = 'menu' | 'account' | 'privacy' | 'chat' | 'sessions' | '2fa' | 'password' | 'email' | 'reports' | 'bots';

/** Telegram Desktop style Settings modal with categorized sub-screens. */
export const SettingsPanel: React.FC<{ onClose: () => void; initialSection?: SettingsSection }> = ({ onClose, initialSection }) => {
  const trapRef = useFocusTrap<HTMLDivElement>();
  const [section, setSection] = useState<SettingsSection>(initialSection || 'menu');
  const [profile, setProfile] = useState<Profile | null>(null);
  const profileRef = useRef<Profile | null>(null);
  profileRef.current = profile;
  const [sessions, setSessions] = useState<Array<{ id: string; createdAt: number; current?: boolean }>>([]);
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [blockName, setBlockName] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [reports, setReports] = useState<UserReport[] | null>(null);
  const [savedCodes, setSavedCodes] = useState(false);
  const [note, setNote] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [theme, setTheme] = useState<string>(() => getTheme());
  // Drawer Night Mode can change the theme too; stay in sync.
  useEffect(() => onThemeChange((t) => setTheme(t)), []);

  const applyTheme = (t: string, accent?: string) => {
    setTheme(t);
    applyThemeShared(t === 'light' ? 'light' : 'dark');
    if (accent) {
      document.documentElement.dataset.accent = accent; // CSS maps key -> tones
      safeSet('local', 'voidchat-accent', accent);
    }
  };

  // One security action at a time: a double-click must not let the
  // second (failing) attempt overwrite the first attempt's success
  // note, and two 2FA setups must not race for the pending secret.
  const [busyAction, setBusyAction] = useState('');
  const busyRef = useRef(false);
  const act = (name: string, fn: () => Promise<void>, failNote: string) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusyAction(name); setNote('');
    fn().catch((err) => setNote(err instanceof Error && err.message ? err.message : failNote))
      .finally(() => { busyRef.current = false; setBusyAction(''); });
  };
  const loadSeq = useRef(0);
  const dirtyRef = useRef(false);
  // Last server-confirmed profile values: dirty = current differs
  // from this (value compare), so restoring the original value by
  // hand clears the discard prompt instead of latching forever.
  const baselineRef = useRef<ProfileDraft | null>(null);
  const editProfile = (next: Profile) => {
    dirtyRef.current = isProfileDirty(baselineRef.current, next);
    setProfile(next);
  };
  const load = () => {
    const seq = ++loadSeq.current;
    getProfile().then((p) => {
      if (seq !== loadSeq.current) return;
      // Keep unsaved account edits; refresh everything else. The
      // baseline only moves when the fetched profile is adopted
      // whole (no dirty merge) — it is the server truth edits are
      // compared against.
      if (!dirtyRef.current) baselineRef.current = profileDraftOf(p);
      setProfile((prev) => (prev && dirtyRef.current
        ? { ...p, displayName: prev.displayName, bio: prev.bio, photo: prev.photo, privacy: prev.privacy }
        : p));
    }).catch(() => { if (seq === loadSeq.current) setNote('Login required'); });
    listSessions().then((s) => { if (seq === loadSeq.current) setSessions(s); })
      .catch(() => { if (seq === loadSeq.current) setNote('Sessions could not load — reopen Settings to retry.'); });
  };

  const sectionRef = useRef<SettingsSection>(initialSection || 'menu');
  sectionRef.current = section;
  const requestClose = () => {
    if (sectionRef.current !== 'menu') { setSection('menu'); setNote(''); return; }
    if (dirtyRef.current) setConfirmDiscard(true); else onClose();
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  useEffect(() => {
    load();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') requestCloseRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!profile || saving) return;
    setSaving(true); setNote('');
    try {
      await updateProfile({ displayName: profile.displayName, bio: profile.bio, photo: profile.photo, privacy: profile.privacy });
      baselineRef.current = profileDraftOf(profile);
      // Inputs stay enabled during the save: typing done while the
      // request was in flight was not sent, so recompute dirtiness
      // against the current profile instead of forcing clean (which
      // silently discarded those edits on close).
      const stillDirty = profileRef.current ? isProfileDirty(baselineRef.current, profileRef.current) : false;
      dirtyRef.current = stillDirty;
      setNote(stillDirty ? 'Saved — newer changes are not saved yet, press Save again.' : 'Saved ✓');
    } catch (err) {
      setNote(err instanceof Error ? `Not saved: ${err.message}` : 'Not saved — check your connection and try again.');
    } finally { setSaving(false); }
  };

  const photoGen = useRef(0);
  const onPhoto = (f: File) => {
    // Server only accepts PNG/JPEG/WebP/GIF data URIs up to ~400 KB.
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.type)) {
      setNote('Photo must be PNG, JPEG, WebP or GIF.');
      return;
    }
    if (f.size > 300 * 1024) {
      setNote('Photo is too large (max 300 KB).');
      return;
    }
    const gen = ++photoGen.current;
    const r = new FileReader();
    r.onload = () => {
      if (gen !== photoGen.current) return; // a newer photo superseded this read
      setProfile((p) => {
        if (!p) return p;
        const next = { ...p, photo: String(r.result) };
        dirtyRef.current = isProfileDirty(baselineRef.current, next);
        return next;
      });
      setNote('Photo ready — press Save profile to apply it.');
    };
    r.onerror = () => { if (gen === photoGen.current) setNote('Could not read that photo.'); };
    r.readAsDataURL(f);
  };

  const titles: Record<SettingsSection, string> = {
    menu: 'Settings',
    account: 'My Account',
    privacy: 'Privacy and Security',
    chat: 'Chat Settings',
    sessions: 'Active Sessions',
    '2fa': 'Two-step verification',
    password: 'Change password',
    email: 'Email OTP login',
    reports: 'Report queue (admin)',
    bots: 'Bots / API',
  };

  const menuRow = (icon: React.ReactNode, label: string, sub: string | undefined, onClick: () => void) => (
    <button type="button" onClick={onClick}
      className="w-full flex items-center gap-3.5 px-5 py-3 hover:bg-[#202B36] text-left cursor-pointer transition-colors">
      <span className="text-[#8B9BAB] shrink-0">{icon}</span>
      <span className="flex-1 min-w-0 text-[15px] text-white truncate">{label}</span>
      {sub && <span className="text-sm text-[#6AB3F3] shrink-0">{sub}</span>}
      <ChevronRight className="w-4 h-4 text-[#8B9BAB] shrink-0" />
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center tc-modal-backdrop" onClick={requestClose}>
      <div ref={trapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={titles[section]} className="tc-modal-panel bg-[#17212B] text-white rounded-2xl w-full max-w-[380px] flex flex-col overflow-hidden shadow-2xl border border-black/40" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 py-3.5 border-b border-black/30 shrink-0">
          {section !== 'menu' && (
            <button type="button" aria-label="Back" onClick={() => { setSection('menu'); setNote(''); }}
              className="w-11 h-11 shrink-0 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer">
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <h2 className="font-semibold text-[17px] flex-1">{titles[section]}</h2>
          <button type="button" onClick={requestClose} aria-label="Close" className="w-11 h-11 shrink-0 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>

        {confirmDiscard && (
          <div role="alertdialog" aria-label="Discard unsaved changes?" className="px-4 py-3 bg-rose-500/15 border-b border-black/30 flex items-center gap-2 text-sm shrink-0">
            <span className="flex-1">Discard unsaved changes?</span>
            <button type="button" className="min-h-11 px-3 py-2 rounded-full bg-[#242F3D] cursor-pointer shrink-0" onClick={() => setConfirmDiscard(false)}>Keep editing</button>
            <button type="button" className="min-h-11 px-3 py-2 rounded-full bg-rose-500 text-white cursor-pointer shrink-0" onClick={onClose}>Discard</button>
          </div>
        )}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          {!profile ? (
            <p className="p-5 text-sm text-[#8B9BAB]">{note || 'Loading…'}</p>
          ) : section === 'menu' ? (
            <div className="pb-4">
              {/* Hero Profile Header */}
              <div className="flex items-center gap-3.5 px-5 py-4 border-b border-black/30">
                <div className="relative shrink-0">
                  {profile.photo ? (
                    <img src={profile.photo} alt="" loading="lazy" className="w-14 h-14 rounded-full object-cover" />
                  ) : (
                    <div className="tc-avatar w-14 h-14 rounded-full bg-[#3390EC] flex items-center justify-center text-lg font-bold">
                      {profile.username.slice(0, 2).toUpperCase()}
                    </div>
                  )}
                  <label title="Change photo" className="absolute -bottom-2 -right-2 w-11 h-11 rounded-full bg-[#242F3D] border border-[#17212B] flex items-center justify-center cursor-pointer hover:bg-[#3390EC]">
                    <Camera className="w-3.5 h-3.5 text-white" />
                    <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPhoto(f); }} />
                  </label>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-base truncate">{profile.displayName || profile.username}</div>
                  <div className="text-sm text-[#8B9BAB] truncate">@{profile.username.toLowerCase()}</div>
                </div>
              </div>

              <div className="py-1.5">
                {menuRow(<UserCircle2 className="w-5 h-5" />, 'My Account', undefined, () => setSection('account'))}
                {menuRow(<Lock className="w-5 h-5" />, 'Privacy and Security', `${profile.blocked.length} blocked`, () => setSection('privacy'))}
                {menuRow(<MessageSquare className="w-5 h-5" />, 'Chat Settings', theme === 'dark' ? 'Dark' : 'Light', () => setSection('chat'))}
                {menuRow(<MonitorSmartphone className="w-5 h-5" />, 'Active Sessions', String(sessions.length), () => setSection('sessions'))}
                {menuRow(<ShieldCheck className="w-5 h-5" />, 'Two-step verification', profile.totpEnabled ? 'On' : 'Off', () => setSection('2fa'))}
                {menuRow(<Lock className="w-5 h-5" />, 'Change password', undefined, () => setSection('password'))}
                {menuRow(<Mail className="w-5 h-5" />, 'Email OTP login', profile.email ? 'On' : 'Optional', () => setSection('email'))}
                {menuRow(<Bot className="w-5 h-5" />, 'Bots / API', undefined, () => setSection('bots'))}
                {profile.isAdmin && menuRow(<ShieldCheck className="w-5 h-5" />, 'Report queue', reports ? String(reports.filter((r) => r.status === 'open').length) : undefined, () => {
                  setSection('reports');
                  listReports().then(setReports).catch(() => setNote('Report queue could not load.'));
                })}
                <div className="w-full flex items-center gap-3.5 px-5 py-3 text-[15px] text-white">
                  <span className="text-[#8B9BAB]"><Globe className="w-5 h-5" /></span>
                  <span className="flex-1">Language</span>
                  <span className="text-sm text-[#8B9BAB]">English (only option)</span>
                </div>
              </div>

              {note && <p role="status" className="px-5 pb-2 text-sm text-[#6AB3F3]">{note}</p>}
              <div className="px-5 pt-3 border-t border-black/30 space-y-2.5">
                <button type="button"
                  className="w-full py-2.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 text-sm font-medium flex items-center justify-center gap-2 cursor-pointer"
                  onClick={() => { void logout().finally(() => window.location.reload()); }}>
                  <LogOut className="w-4 h-4" /> Log Out
                </button>
                <div className="text-center text-xs text-[#8B9BAB]">VoidChat v{APP_VERSION}</div>
              </div>
            </div>
          ) : section === 'bots' ? (
            <BotsSection />
          ) : section === 'account' ? (
            <div className="p-5 space-y-4">
              <div className="flex items-center gap-3">
                {profile.photo ? <img src={profile.photo} alt="" loading="lazy" className="w-16 h-16 rounded-full object-cover" />
                  : <div className="tc-avatar w-16 h-16 rounded-full bg-[#3390EC] flex items-center justify-center text-xl font-bold">{profile.username.slice(0, 2).toUpperCase()}</div>}
                <label className="text-sm text-[#6AB3F3] cursor-pointer hover:underline">Change photo
                  <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPhoto(f); }} /></label>
              </div>
              <label className="block text-xs text-[#8B9BAB]">Display name
                <input value={profile.displayName} maxLength={60} onChange={(e) => editProfile({ ...profile, displayName: e.target.value })} className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white text-sm outline-none" /></label>
              <label className="block text-xs text-[#8B9BAB]">Bio
                <input value={profile.bio} maxLength={160} onChange={(e) => editProfile({ ...profile, bio: e.target.value })} placeholder="About you (160 characters max)" className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white text-sm outline-none" /></label>
              <button type="button" onClick={save} disabled={saving} className="w-full bg-[#3390EC] hover:brightness-95 rounded-xl py-2.5 text-sm font-medium cursor-pointer disabled:opacity-60">{saving ? 'Saving…' : 'Save profile'}</button>
              {note && <p className="text-sm text-[#6AB3F3]">{note}</p>}
            </div>
          ) : section === 'privacy' ? (
            <div className="p-5 space-y-4">
              <div className="grid grid-cols-2 gap-2 text-xs text-[#8B9BAB]">
                <label>Last seen
                  <select value={profile.privacy.lastSeen} onChange={(e) => editProfile({ ...profile, privacy: { ...profile.privacy, lastSeen: e.target.value } })} className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white outline-none">
                    <option value="everyone">Everyone</option><option value="contacts">Contacts</option><option value="nobody">Nobody</option>
                  </select>
                </label>
                <label>Profile photo
                  <select value={profile.privacy.photo} onChange={(e) => editProfile({ ...profile, privacy: { ...profile.privacy, photo: e.target.value } })} className="mt-1 w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-white outline-none">
                    <option value="everyone">Everyone</option><option value="contacts">Contacts</option><option value="nobody">Nobody</option>
                  </select>
                </label>
              </div>
              <label className="flex items-start justify-between gap-3 cursor-pointer">
                <span>
                  <span className="block text-sm text-white">Read receipts</span>
                  <span className="block text-xs text-[#8B9BAB] mt-0.5">Blue ticks when you read a message. Turn off and you also stop seeing blue ticks on your own messages (WhatsApp rule). Delivered ticks still work.</span>
                </span>
                <input
                  type="checkbox"
                  checked={profile.privacy.readReceipts}
                  onChange={(e) => editProfile({ ...profile, privacy: { ...profile.privacy, readReceipts: e.target.checked } })}
                  className="mt-1 w-5 h-5 accent-[#3390EC] cursor-pointer shrink-0"
                  aria-label="Read receipts"
                />
              </label>
              <p className="text-xs text-[#8B9BAB]">Last seen / profile photo above are saved preferences — not enforced yet. People in a chat with you can still see when you are online in that chat. Your photo and bio are currently visible only to you.</p>
              <button type="button" onClick={save} disabled={saving} className="w-full bg-[#3390EC] hover:brightness-95 rounded-xl py-2.5 text-sm font-medium cursor-pointer disabled:opacity-60">{saving ? 'Saving…' : 'Save privacy'}</button>
              <div className="pt-2 border-t border-black/30">
                <h3 className="text-sm font-medium mb-1">Blocked users</h3>
                {profile.blocked.map((u) => (
                  <div key={u} className="flex items-center py-1 text-sm"><span>{u}</span>
                    <button type="button" disabled={!!busyAction} className="ml-auto text-[#6AB3F3] cursor-pointer disabled:opacity-50" onClick={() => act('unblock', async () => { await updateProfile({ unblock: u }); load(); }, 'Could not unblock — try again.')}>Unblock</button></div>
                ))}
                <div className="flex gap-2 mt-2">
                  <input value={blockName} onChange={(e) => setBlockName(e.target.value)} placeholder="Username to block" aria-label="Username to block" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
                  <button type="button" disabled={!!busyAction} className="bg-[#242F3D] hover:bg-[#202B36] rounded-xl px-3 text-sm cursor-pointer disabled:opacity-50" onClick={() => { const name = blockName.trim(); if (name) act('block', async () => { await updateProfile({ block: name }); setBlockName(''); load(); }, 'Could not block — check the username.'); }}>Block</button>
                </div>
              </div>
              {note && <p className="text-sm text-[#6AB3F3]">{note}</p>}
            </div>
          ) : section === 'chat' ? (
            <div className="p-5 space-y-4">
              <div>
                <h3 className="text-sm font-medium mb-2">Color Theme</h3>
                <div className="flex gap-2 items-center">
                  <button type="button" onClick={() => applyTheme('dark')} className={`px-3.5 py-1.5 rounded-full text-sm cursor-pointer ${theme === 'dark' ? 'bg-[#3390EC]' : 'bg-[#242F3D]'}`}>Dark</button>
                  <button type="button" onClick={() => applyTheme('light')} className={`px-3.5 py-1.5 rounded-full text-sm cursor-pointer ${theme === 'light' ? 'bg-[#3390EC]' : 'bg-[#242F3D]'}`}>Light</button>
                </div>
              </div>
              <div>
                <h3 className="text-sm font-medium mb-2">Accent Color</h3>
                <div className="flex gap-2.5">
                  {/* [stored key, filled tone shown] — CSS maps key to text/solid tones */}
                  {([['#3390EC', '#1877C9', 'Blue'], ['#7c5cff', '#6D4BD8', 'Violet'], ['#00b894', '#00806A', 'Green'], ['#e17055', '#BE4E27', 'Orange'], ['#e84393', '#C22E74', 'Pink']] as const).map(([c, solid, name]) => (
                    <button key={c} type="button" aria-label={`Accent ${name}`} onClick={() => applyTheme(theme, c)}
                      className="w-8 h-8 rounded-full cursor-pointer ring-2 ring-white/20 hover:scale-110 transition-transform" style={{ background: solid }} />
                  ))}
                </div>
              </div>
            </div>
          ) : section === 'sessions' ? (
            <div className="p-5 space-y-3">
              <h3 className="text-sm font-medium">Active sessions ({sessions.length})</h3>
              {sessions.map((s) => (
                <div key={s.id} className="p-2.5 rounded-xl bg-[#242F3D] text-xs text-[#8B9BAB]">
                  <div className="text-white font-medium">Session {s.id}{s.current ? ' · this device' : ''}</div>
                  <div className="mt-0.5">{new Date(s.createdAt).toLocaleString()}</div>
                </div>
              ))}
              <p className="text-xs text-[#8B9BAB]">Signs out every device except this one. Your password is required so a stolen session cannot lock you out of your own devices.</p>
              <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Your password (required)" autoComplete="current-password" aria-label="Your password" className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
              <button type="button" disabled={!!busyAction || !pw || sessions.filter((s) => !s.current).length === 0} className="w-full py-2.5 rounded-xl bg-[#242F3D] hover:bg-[#2B5278]/50 text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={() => act('revoke-others', async () => { const r = await revokeOtherSessions(pw); setPw(''); setNote(r.revoked ? `${r.revoked} other session(s) signed out ✓` : 'No other sessions.'); load(); }, 'Could not terminate other sessions')}>
                Terminate all other sessions
              </button>
              <button type="button" disabled={!!busyAction} className="w-full py-2.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-sm text-rose-400 cursor-pointer disabled:opacity-50"
                onClick={() => act('revoke-all', async () => { await revokeSessions(); purgeUserStorage(); window.location.reload(); }, 'Could not terminate sessions — try again.')}>
                Terminate all sessions
              </button>
              {note && <p className="text-sm text-[#6AB3F3]">{note}</p>}
            </div>
          ) : section === 'password' ? (
            <div className="p-5 space-y-3">
              <p className="text-xs text-[#8B9BAB]">Changing your password signs out every other session. This device stays signed in.</p>
              <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Current password" autoComplete="current-password" aria-label="Current password" className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
              <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="New password (min 6 characters)" autoComplete="new-password" aria-label="New password" className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
              <input type="password" value={newPw2} onChange={(e) => setNewPw2(e.target.value)} placeholder="Repeat new password" autoComplete="new-password" aria-label="Repeat new password" className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
              <button type="button" disabled={!!busyAction || !pw || newPw.length < 6 || newPw !== newPw2} className="w-full py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={() => act('change-password', async () => { const r = await changePassword(pw, newPw); setPw(''); setNewPw(''); setNewPw2(''); setNote(`Password changed ✓${r.revoked ? ` ${r.revoked} other session(s) signed out.` : ''}`); load(); }, 'Could not change password')}>
                Change password
              </button>
              {newPw && newPw2 && newPw !== newPw2 && <p className="text-xs text-rose-400">New passwords do not match.</p>}
              {note && <p className="text-sm text-[#6AB3F3]">{note}</p>}
            </div>
          ) : section === 'reports' ? (
            <div className="p-5 space-y-3">
              <p className="text-xs text-[#8B9BAB]">Open reports first. Resolving or dismissing never notifies the reporter or the reported user.</p>
              {reports === null && <p className="text-sm text-[#8B9BAB]">Loading…</p>}
              {reports !== null && reports.length === 0 && <p className="text-sm text-[#8B9BAB]">No reports. Queue is clear.</p>}
              {(reports || []).map((r) => (
                <div key={r.id} className="rounded-xl bg-[#242F3D] p-3 text-sm space-y-1">
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <b>@{r.target}</b>
                    <span className="text-xs px-1.5 py-0.5 rounded bg-[#17212B] text-[#6AB3F3]">{r.reason}</span>
                    <span className={`text-xs ${r.status === 'open' ? 'text-amber-300' : 'text-[#8B9BAB]'}`}>{r.status}</span>
                  </div>
                  <p className="text-xs text-[#8B9BAB]">by @{r.reporter} · {new Date(r.createdAt).toLocaleString()}{r.roomCode ? ` · chat ${r.roomCode}` : ''}{r.messageId ? ` · message ${r.messageId}` : ''}</p>
                  {r.detail && <p className="text-sm">{r.detail}</p>}
                  {r.status === 'open' && (
                    <div className="flex gap-2 pt-1">
                      <button type="button" className="px-3 py-1 rounded-full bg-[#3390EC] text-xs font-medium cursor-pointer"
                        onClick={() => resolveReport(r.id, 'resolved').then(() => listReports().then(setReports)).catch(() => setNote('Could not resolve — try again.'))}>Resolve</button>
                      <button type="button" className="px-3 py-1 rounded-full bg-[#17212B] text-xs cursor-pointer"
                        onClick={() => resolveReport(r.id, 'dismissed').then(() => listReports().then(setReports)).catch(() => setNote('Could not dismiss — try again.'))}>Dismiss</button>
                    </div>
                  )}
                </div>
              ))}
              {note && <p className="text-sm text-[#6AB3F3]">{note}</p>}
            </div>
          ) : section === 'email' ? (
            <div className="p-5 space-y-3">
              <p className="text-xs text-[#8B9BAB]">Optional extra way to log in: add an email and you can also log in with a 6-digit code sent to it. Your username and password keep working either way — an email is never required.</p>
              {profile.email ? (
                <>
                  <p className="text-sm">Verified email: <b>{profile.email}</b></p>
                  <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Your password (required to remove)" autoComplete="current-password" aria-label="Your password" className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
                  <button type="button" disabled={!!busyAction || !pw} className="w-full py-2.5 rounded-xl bg-rose-500/15 text-sm text-rose-400 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    onClick={() => act('remove-email', async () => { await removeEmail(pw); setPw(''); setNote('Email removed — OTP login is off. Password login is unchanged.'); load(); }, 'Could not remove email')}>
                    Remove email
                  </button>
                </>
              ) : profile.emailServiceConfigured === false ? (
                <>
                  <p className="text-sm text-amber-300">Email codes are not set up on this server yet, so an email cannot be verified right now. Username and password login works as before.</p>
                  <p className="text-xs text-[#8B9BAB]">For a way back in that works today, save recovery codes under two-step verification.</p>
                  <button type="button" className="w-full py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer" onClick={() => { setSection('2fa'); setNote(''); }}>
                    Save recovery codes instead
                  </button>
                </>
              ) : (
                <>
                  {profile.emailPending && <p className="text-sm">Waiting to verify: <b>{profile.emailPending}</b></p>}
                  <input type="email" value={emailInput} onChange={(e) => setEmailInput(e.target.value)} placeholder="Email address" autoComplete="email" aria-label="Email address" className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
                  <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Your password (required)" autoComplete="current-password" aria-label="Your password" className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
                  <button type="button" disabled={!!busyAction || !emailInput.trim() || !pw} className="w-full py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    onClick={() => act('add-email', async () => { await requestAddEmail(emailInput.trim(), pw); setPw(''); setNote('Code sent — enter it below to verify this email.'); load(); }, 'Could not send the code')}>
                    Send verification code
                  </button>
                  <div className="flex gap-2">
                    <input value={emailCode} onChange={(e) => setEmailCode(e.target.value)} placeholder="6-digit code" inputMode="numeric" autoComplete="one-time-code" aria-label="Email verification code" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm outline-none" />
                    <button type="button" disabled={!!busyAction || emailCode.trim().length !== 6} className="bg-[#3390EC] rounded-xl px-4 text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      onClick={() => act('confirm-email', async () => { await confirmEmail(emailCode.trim()); setEmailCode(''); setEmailInput(''); setNote('Email verified ✓ You can now also log in with an email code.'); load(); }, 'Invalid or expired code')}>
                      Verify
                    </button>
                  </div>
                </>
              )}
              {note && <p className="text-sm text-[#6AB3F3]">{note}</p>}
            </div>
          ) : (
            <div className="p-5 space-y-3">
              <h3 className="text-sm font-medium">Two-step verification {profile.totpEnabled ? '✓ On' : ''}</h3>
              <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Your password (required)" autoComplete="current-password" aria-label="Your password" className="w-full bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
              {profile.totpEnabled ? (
                <div className="space-y-2.5">
                  <p className="text-xs text-[#8B9BAB]">Enter the current 6-digit authenticator code — or a recovery code — to turn two-step verification off or regenerate recovery codes.</p>
                  <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="6-digit or recovery code" autoComplete="off" autoCapitalize="characters" spellCheck={false} aria-label="Authenticator or recovery code"
                    className="w-full bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
                  <p className={`text-xs ${profile.recoveryCodesRemaining === 0 ? 'text-rose-400' : profile.recoveryCodesRemaining <= 2 ? 'text-amber-400' : 'text-[#8B9BAB]'}`}>
                    Recovery codes remaining: {profile.recoveryCodesRemaining}{profile.recoveryCodesRemaining === 0 ? ' — regenerate now, or losing your authenticator locks you out.' : ''}
                  </p>
                  <button type="button" disabled={!!busyAction || !code.trim() || !pw} className="w-full py-2.5 rounded-xl bg-[#242F3D] text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed" onClick={() => act('regen-codes', async () => { const r = await regenerateRecoveryCodes(code.trim(), pw); setCode(''); setRecoveryCodes(r.recoveryCodes); setSavedCodes(false); setNote('New recovery codes generated — old ones no longer work.'); load(); }, 'Wrong password or code')}>Regenerate recovery codes</button>
                  <button type="button" disabled={!!busyAction || !code.trim() || !pw} className="w-full py-2.5 rounded-xl bg-rose-500/15 text-sm text-rose-400 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed" onClick={() => act('disable-2fa', async () => { await disable2fa(code.trim(), pw); setCode(''); setPw(''); setNote('2FA disabled'); load(); }, 'Wrong password or code')}>Disable 2FA</button>
                </div>
              ) : (
                <>
                  {!secret && <button type="button" disabled={!!busyAction || !pw} className="w-full py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed" onClick={() => act('setup-2fa', async () => { const d = await setup2fa(pw); setSecret(d.secret); }, 'Wrong password — could not start 2FA setup.')}>Set up 2FA</button>}
                  {secret && (
                    <div className="space-y-2.5">
                      <p className="text-xs text-[#8B9BAB] break-all">Add secret to authenticator app: <b className="text-white">{secret}</b></p>
                      <div className="flex gap-2">
                        <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="6-digit code" inputMode="numeric" autoComplete="one-time-code" aria-label="Authenticator code" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
                        <button type="button" disabled={!!busyAction} className="bg-[#3390EC] rounded-xl px-4 text-sm cursor-pointer disabled:opacity-50" onClick={() => act('enable-2fa', async () => { const r = await enable2fa(code.trim(), pw); setSecret(''); setCode(''); setPw(''); setRecoveryCodes(r.recoveryCodes); setSavedCodes(false); setNote('2FA enabled ✓'); load(); }, 'Wrong password or code')}>Enable</button>
                      </div>
                    </div>
                  )}
                </>
              )}
              {recoveryCodes.length > 0 && (
                <div className="space-y-2.5 rounded-xl bg-[#242F3D] p-3">
                  <p className="text-xs text-amber-400">Save these recovery codes now — they are shown only once. Each works once, instead of your authenticator code (password still required).</p>
                  <pre className="text-sm leading-6 select-all">{recoveryCodes.join('\n')}</pre>
                  <div className="flex gap-2">
                    <button type="button" className="flex-1 py-2 rounded-xl bg-[#3390EC] text-sm cursor-pointer" onClick={() => { if (!navigator.clipboard) { setNote('Copy not available here — use Download'); return; } navigator.clipboard.writeText(recoveryCodes.join('\n')).then(() => setNote('Recovery codes copied')).catch(() => setNote('Copy failed — use Download')); }}>Copy all</button>
                    <button type="button" className="flex-1 py-2 rounded-xl bg-[#17212B] text-sm cursor-pointer" onClick={() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([recoveryCodes.join('\n')], { type: 'text/plain' })); a.download = 'voidchat-recovery-codes.txt'; a.click(); URL.revokeObjectURL(a.href); }}>Download .txt</button>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-[#8B9BAB] cursor-pointer">
                    <input type="checkbox" checked={savedCodes} onChange={(e) => setSavedCodes(e.target.checked)} /> I saved these codes somewhere safe
                  </label>
                  <button type="button" disabled={!savedCodes} className="w-full py-2 rounded-xl bg-[#17212B] text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed" onClick={() => setRecoveryCodes([])}>Done</button>
                </div>
              )}
              {note && <p className="text-sm text-[#6AB3F3]">{note}</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
