import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search, Users, Megaphone, Bookmark, Archive, Pin, PinOff, Volume2, VolumeX,
  Menu, ChevronDown, MessageSquare, Bot, CircleDot, User, Radio, Contact,
  Pencil, Settings, Moon, Phone, CircleUserRound, Check, CheckCheck, X,
  ArrowLeft, PhoneIncoming, PhoneOutgoing,
} from 'lucide-react';
import {
  listUsers, listGroups, createGroup, ChatGroup,
  listChannels, createChannel, ChatChannel, listStories, postStory, Story,
} from '../../services/api.ts';
import { SettingsPanel } from '../components/SettingsPanel.tsx';

interface LandingPageProps {
  username: string;
  embedded?: boolean;
  activeRoomCode?: string;
  onOpenPersonal: (other: string) => void;
  onOpenGroup: (group: ChatGroup) => void;
  onOpenChannel: (channel: ChatChannel) => void;
  onOpenSaved: () => void;
}

type Folder = 'all' | 'bots' | 'unread' | 'personal' | 'channels' | 'groups' | 'contacts';
type Kind = 'saved' | 'personal' | 'group' | 'channel' | 'bot';
interface Entry { key: string; kind: Kind; name: string; preview: string; roomCode?: string; time?: number; unread: number; open: () => void }
interface ListState { pinned: string[]; archived: string[]; muted: string[] }

const COLORS = ['#3390EC', '#E5A76B', '#7BC862', '#A695E7', '#E17076', '#65AADD', '#EE7AAE', '#6EC9CB'];
const colorFor = (name: string) => COLORS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const initials = (name: string) => name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
const fmtTime = (ts?: number) => {
  if (!ts) return '';
  const d = new Date(ts); const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (now.getTime() - ts < 7 * 86400000) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
};

export const LandingPage: React.FC<LandingPageProps> = ({
  username, embedded = false, activeRoomCode, onOpenPersonal, onOpenGroup, onOpenChannel, onOpenSaved,
}) => {
  const [query, setQuery] = useState('');
  const [folder, setFolder] = useState<Folder>('all');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [night, setNight] = useState(() => (localStorage.getItem('teamchat-theme') || 'dark') === 'dark');
  const [emojiStatus, setEmojiStatus] = useState(() => localStorage.getItem('teamchat-emoji-status') || '');
  const [selected, setSelected] = useState('');
  const [users, setUsers] = useState<string[]>([]);
  const [stories, setStories] = useState<Story[]>([]);
  const [storyView, setStoryView] = useState<Story | null>(null);
  const [groups, setGroups] = useState<ChatGroup[]>([]);
  const [channels, setChannels] = useState<ChatChannel[]>([]);
  const [creating, setCreating] = useState<'group' | 'channel' | null>(null);
  const [sidebarView, setSidebarView] = useState<'chats' | 'calls'>('chats');
  const [callHistory, setCallHistory] = useState<Array<{ name: string; at: number; direction: 'incoming' | 'outgoing' }>>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(`voidchat-call-history-${username.toLowerCase()}`) || '[]') as unknown;
      return Array.isArray(raw) ? raw.filter((c): c is { name: string; at: number; direction: 'incoming' | 'outgoing' } =>
        !!c && typeof c === 'object' && typeof (c as { name?: unknown }).name === 'string' && typeof (c as { at?: unknown }).at === 'number') : [];
    } catch { return []; }
  });
  const [newName, setNewName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const storageKey = `teamchat-list-${username.toLowerCase()}`;
  const [listState, setListState] = useState<ListState>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey) || '{}') as Partial<ListState>;
      return { pinned: raw.pinned || [], archived: raw.archived || [], muted: raw.muted || [] };
    } catch { return { pinned: [], archived: [], muted: [] }; }
  });
  const saveListState = (next: ListState) => {
    setListState(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* ignore */ }
  };
  const toggleIn = (field: keyof ListState, key: string) => {
    const has = listState[field].includes(key);
    saveListState({ ...listState, [field]: has ? listState[field].filter((k) => k !== key) : [...listState[field], key] });
    setRowMenu(null);
  };

  useEffect(() => {
    let alive = true;
    listStories().then((s) => { if (alive) setStories(s); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError(false);
    Promise.all([listGroups(), listChannels()])
      .then(([g, c]) => { if (alive) { setGroups(g); setChannels(c); } })
      .catch(() => { if (alive) setLoadError(true); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [reloadKey]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); searchRef.current?.focus(); searchRef.current?.select(); }
      else if (e.key === 'Escape') { setQuery(''); setRowMenu(null); setDrawerOpen(false); setCreating(null); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      listUsers(query.trim())
        .then((u) => { if (alive) setUsers(u.filter((x) => x.toLowerCase() !== username.toLowerCase())); })
        .catch(() => undefined);
    }, 200);
    return () => { alive = false; clearTimeout(t); };
  }, [query, username]);
  // Refresh call history each time the Calls view opens (calls are logged
  // from the chat pane into localStorage).
  useEffect(() => {
    if (sidebarView !== 'calls') return;
    try {
      const raw = JSON.parse(localStorage.getItem(`voidchat-call-history-${username.toLowerCase()}`) || '[]') as unknown;
      if (Array.isArray(raw)) setCallHistory(raw as Array<{ name: string; at: number; direction: 'incoming' | 'outgoing' }>);
    } catch { /* ignore */ }
  }, [sidebarView, username]);

  const q = query.trim().toLowerCase();
  const searching = q.length > 0;
  const entries = useMemo<Entry[]>(() => {
    const all: Entry[] = [
      { key: 'saved', kind: 'saved', name: 'Saved Messages', preview: 'cloud storage', unread: 0, open: onOpenSaved },
      ...channels.map((c): Entry => ({
        key: `channel:${c.id}`, kind: 'channel', name: c.name,
        preview: `${c.subscribers.length} subscribers`, roomCode: c.roomCode,
        time: (c as { createdAt?: number }).createdAt, unread: 0, open: () => onOpenChannel(c),
      })),
      ...groups.map((g): Entry => ({
        key: `group:${g.id}`, kind: 'group', name: g.name,
        preview: g.members.length ? `${g.members.length} members` : 'Tap to open', roomCode: g.roomCode,
        time: (g as { createdAt?: number }).createdAt, unread: 0, open: () => onOpenGroup(g),
      })),
      ...users.map((u): Entry => ({
        key: `personal:${u.toLowerCase()}`, kind: u.endsWith('_bot') ? 'bot' : 'personal', name: u,
        preview: u.endsWith('_bot') ? 'bot' : 'last seen recently', unread: 0, open: () => onOpenPersonal(u),
      })),
    ];
    return all.filter((e) => !searching || e.name.toLowerCase().includes(q));
  }, [channels, groups, users, onOpenSaved, onOpenChannel, onOpenGroup, onOpenPersonal, searching, q]);

  const inFolder = (e: Entry) => searching || folder === 'all' ||
    (folder === 'bots' && e.kind === 'bot') ||
    (folder === 'unread' && e.unread > 0) ||
    (folder === 'personal' && (e.kind === 'personal' || e.kind === 'saved')) ||
    (folder === 'channels' && e.kind === 'channel') ||
    (folder === 'groups' && e.kind === 'group') ||
    (folder === 'contacts' && (e.kind === 'personal' || e.kind === 'bot'));
  const byPinned = (a: Entry, b: Entry) =>
    Number(listState.pinned.includes(b.key)) - Number(listState.pinned.includes(a.key)) || (b.time || 0) - (a.time || 0);
  const visible = entries.filter((e) => inFolder(e) && !listState.archived.includes(e.key)).sort(byPinned);
  const archived = entries.filter((e) => listState.archived.includes(e.key)).sort(byPinned);
  const countFor = (f: Folder) => entries.filter((e) => !listState.archived.includes(e.key) &&
    (f === 'all' || (f === 'bots' && e.kind === 'bot') || (f === 'unread' && e.unread > 0) ||
     (f === 'personal' && (e.kind === 'personal' || e.kind === 'saved')) ||
     (f === 'channels' && e.kind === 'channel') || (f === 'groups' && e.kind === 'group') ||
     (f === 'contacts' && (e.kind === 'personal' || e.kind === 'bot')))).reduce((a, e) => a + e.unread, 0);

  const make = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !creating) return;
    try {
      if (creating === 'group') { const g = await createGroup(newName.trim(), username); setNewName(''); setCreating(null); onOpenGroup(g); }
      else { const c = await createChannel(newName.trim(), username); setNewName(''); setCreating(null); onOpenChannel(c); }
    } catch (err) { setError(err instanceof Error ? err.message : 'Failed'); }
  };
  const addStory = () => {
    const text = window.prompt('Story text (24h)');
    if (text?.trim()) postStory(text.trim()).then(() => listStories().then(setStories)).catch(() => undefined);
  };
  const toggleNight = () => {
    const next = !night; setNight(next);
    const theme = next ? 'dark' : 'light';
    localStorage.setItem('teamchat-theme', theme);
    document.documentElement.dataset.theme = theme;
  };

  const FOLDERS: Array<{ id: Folder; label: string; icon: React.ReactNode }> = [
    { id: 'all', label: 'All chats', icon: <MessageSquare className="w-6 h-6" /> },
    { id: 'bots', label: 'Bots', icon: <Bot className="w-6 h-6" /> },
    { id: 'unread', label: 'Unread', icon: <CircleDot className="w-6 h-6" /> },
    { id: 'personal', label: 'Personal', icon: <User className="w-6 h-6" /> },
    { id: 'channels', label: 'Channels', icon: <Radio className="w-6 h-6" /> },
    { id: 'groups', label: 'Groups', icon: <Users className="w-6 h-6" /> },
    { id: 'contacts', label: 'Contacts', icon: <Contact className="w-6 h-6" /> },
  ];

  const row = (entry: Entry) => {
    const pinned = listState.pinned.includes(entry.key);
    const muted = listState.muted.includes(entry.key);
    const isArchived = listState.archived.includes(entry.key);
    const isSel = Boolean((activeRoomCode && entry.roomCode === activeRoomCode) || selected === entry.key);
    let draft = '';
    try { draft = entry.roomCode ? localStorage.getItem(`teamchat-draft:${entry.roomCode}`) || '' : ''; } catch { draft = ''; }
    return (
      <div key={entry.key} className="relative" onContextMenu={(e) => { e.preventDefault(); setRowMenu(entry.key); }} data-contextmenu="chat-row">
        <button type="button" onClick={() => { setSelected(entry.key); entry.open(); }}
          className={`w-full flex items-center gap-2.5 px-2.5 py-[7px] text-left cursor-pointer transition-colors ${isSel ? 'bg-[#2B5278]' : 'hover:bg-[#202B36]'}`}>
          <span className="w-[46px] h-[46px] rounded-full shrink-0 flex items-center justify-center font-semibold text-[15px] text-white"
            style={{ background: entry.kind === 'saved' ? '#3390EC' : `linear-gradient(180deg, ${colorFor(entry.name)}, ${colorFor(entry.name)}bb)` }}>
            {entry.kind === 'saved' ? <Bookmark className="w-5 h-5" /> : initials(entry.name)}
          </span>
          <span className="flex-1 min-w-0">
            <span className="flex items-center gap-1">
              {entry.kind === 'channel' && <Megaphone className={`w-3.5 h-3.5 shrink-0 ${isSel ? 'text-white' : 'text-[#8B9BAB]'}`} />}
              {entry.kind === 'group' && <Users className={`w-3.5 h-3.5 shrink-0 ${isSel ? 'text-white' : 'text-[#8B9BAB]'}`} />}
              {entry.kind === 'bot' && <Bot className={`w-3.5 h-3.5 shrink-0 ${isSel ? 'text-white' : 'text-[#8B9BAB]'}`} />}
              <b className="truncate text-[15px] font-semibold leading-5 text-white">{entry.name}</b>
              {muted && <VolumeX className="w-3.5 h-3.5 text-[#8B9BAB] shrink-0" aria-label="Muted" />}
              <span className="ml-auto flex items-center gap-0.5 shrink-0 pl-2">
                {entry.kind === 'saved' && <CheckCheck className="w-4 h-4 text-[#6AB3F3]" />}
                <span className={`text-xs ${isSel ? 'text-white/85' : 'text-[#8B9BAB]'}`}>{fmtTime(entry.time)}</span>
              </span>
            </span>
            <span className="flex items-center gap-1 mt-0.5">
              <span className={`flex-1 truncate text-sm leading-5 ${isSel ? 'text-white/85' : 'text-[#8B9BAB]'}`}>
                {draft ? <><span className="text-rose-400">Draft: </span>{draft}</> : entry.preview}
              </span>
              {entry.unread > 0 && (
                <span className={`shrink-0 min-w-[22px] h-[22px] px-1.5 rounded-full text-xs font-semibold flex items-center justify-center ${muted ? 'bg-[#3E546A] text-white' : 'bg-[#3390EC] text-white'}`}>{entry.unread}</span>
              )}
              {pinned && entry.unread === 0 && <Pin className={`w-4 h-4 shrink-0 rotate-45 ${isSel ? 'text-white/85' : 'text-[#5D7285]'}`} aria-label="Pinned" />}
            </span>
          </span>
        </button>
        {rowMenu === entry.key && (
          <div className="absolute right-3 top-full z-30 w-44 rounded-lg bg-[#17212B] border border-black/60 shadow-2xl p-1.5 text-sm">
            <button onClick={() => toggleIn('pinned', entry.key)} className="w-full flex items-center gap-2.5 text-left px-3 py-2 rounded-md hover:bg-[#202B36] cursor-pointer">
              {pinned ? <PinOff className="w-4 h-4 text-[#8B9BAB]" /> : <Pin className="w-4 h-4 text-[#8B9BAB]" />} {pinned ? 'Unpin' : 'Pin'}
            </button>
            <button onClick={() => toggleIn('muted', entry.key)} className="w-full flex items-center gap-2.5 text-left px-3 py-2 rounded-md hover:bg-[#202B36] cursor-pointer">
              {muted ? <Volume2 className="w-4 h-4 text-[#8B9BAB]" /> : <VolumeX className="w-4 h-4 text-[#8B9BAB]" />} {muted ? 'Unmute' : 'Mute'}
            </button>
            <button onClick={() => toggleIn('archived', entry.key)} className="w-full flex items-center gap-2.5 text-left px-3 py-2 rounded-md hover:bg-[#202B36] cursor-pointer">
              <Archive className="w-4 h-4 text-[#8B9BAB]" /> {isArchived ? 'Unarchive' : 'Archive'}
            </button>
          </div>
        )}
      </div>
    );
  };

  const drawerItem = (icon: React.ReactNode, label: string, onClick: () => void, extra?: React.ReactNode) => (
    <button type="button" onClick={onClick} className="w-full flex items-center gap-4 px-5 py-2.5 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left">
      <span className="text-[#8B9BAB]">{icon}</span><span className="flex-1">{label}</span>{extra}
    </button>
  );

  return (
    <div id="landing-page" className={`${embedded ? 'h-full w-full' : 'h-[100dvh]'} flex bg-[#0E1621] text-white select-none`} onClick={() => rowMenu && setRowMenu(null)}>
      {/* Folder rail */}
      <nav aria-label="Chat folders" className="hidden md:flex w-[72px] shrink-0 flex-col items-stretch bg-[#0E1621] border-r border-black/50 pt-2 overflow-y-auto">
        {FOLDERS.map((f) => {
          const count = countFor(f.id);
          const active = folder === f.id && !searching;
          return (
            <button key={f.id} type="button" onClick={() => setFolder(f.id)} aria-pressed={active}
              className={`relative flex flex-col items-center gap-1 py-2.5 cursor-pointer ${active ? 'text-[#6AB3F3] bg-[#17212B]' : 'text-[#8B9BAB] hover:text-white hover:bg-[#17212B]/60'}`}>
              {active && <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded bg-[#3390EC]" />}
              <span className="relative">{f.icon}
                {count > 0 && <span className="absolute -top-1.5 -right-3 min-w-[18px] h-[18px] px-1 rounded-full bg-[#3E546A] text-white text-[11px] font-semibold flex items-center justify-center">{count}</span>}
              </span>
              <span className="text-[11px] leading-3">{f.label}</span>
            </button>
          );
        })}
        <button type="button" onClick={() => setSettingsOpen(true)}
          className="flex flex-col items-center gap-1 py-2.5 text-[#8B9BAB] hover:text-white hover:bg-[#17212B]/60 cursor-pointer">
          <Pencil className="w-6 h-6" /><span className="text-[11px] leading-3">Edit</span>
        </button>
      </nav>

      {/* Chat list */}
      <aside className={`${embedded ? 'flex-1 min-w-0' : 'w-full sm:w-[340px] lg:w-[380px] shrink-0 sm:border-r border-black/50'} flex flex-col bg-[#17212B] relative`}>
        <header className="flex items-center gap-2 px-3 pt-2.5 pb-2">
          {sidebarView === 'calls' ? (<>
            <button type="button" aria-label="Back to chats" onClick={() => setSidebarView('chats')}
              className="w-10 h-10 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer shrink-0">
              <ArrowLeft className="w-5 h-5" />
            </button>
            <h2 className="text-[17px] font-semibold">Calls</h2>
          </>) : (<>
          <button id="landing-menu-btn" type="button" aria-label="Menu" onClick={() => setDrawerOpen(true)}
            className="w-10 h-10 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer shrink-0">
            <Menu className="w-5 h-5" />
          </button>
          <label className="flex-1 flex items-center gap-2.5 bg-[#242F3D] rounded-full px-4 h-10 ring-1 ring-transparent focus-within:ring-[#3390EC] transition-shadow">
            <Search className="w-4 h-4 text-[#8B9BAB] shrink-0" />
            <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search"
              aria-label="Search users, groups and channels"
              className="bg-transparent outline-none text-[15px] w-full placeholder:text-[#8B9BAB]" />
            {query && <button type="button" aria-label="Clear search" onClick={() => setQuery('')} className="text-[#8B9BAB] hover:text-white cursor-pointer shrink-0"><X className="w-4 h-4" /></button>}
          </label>
          </>)}
        </header>

        {/* Mobile folder chips */}
        <div className={`${sidebarView === 'calls' ? 'hidden' : 'flex'} md:hidden gap-1 px-3 pb-2 overflow-x-auto`} role="tablist" aria-label="Chat folders">
          {FOLDERS.map((f) => (
            <button key={f.id} type="button" role="tab" aria-selected={folder === f.id}
              onClick={() => setFolder(f.id)}
              className={`px-3 py-1.5 rounded-full text-sm whitespace-nowrap cursor-pointer ${folder === f.id && !searching ? 'bg-[#2B5278] text-white' : 'bg-[#242F3D] text-[#8B9BAB]'}`}>
              {f.label}
            </button>
          ))}
        </div>

        <nav className="flex-1 overflow-y-auto" aria-label={sidebarView === 'calls' ? 'Calls' : 'Chats'}>
          {sidebarView === 'calls' && (
            <div>
              {callHistory.length === 0 && (
                <div className="px-6 py-10 text-center">
                  <Phone className="w-10 h-10 mx-auto text-[#5D7285]" />
                  <p className="mt-3 text-[15px] font-medium">No calls yet</p>
                  <p className="mt-1 text-sm text-[#8B9BAB]">Your call history will appear here. Open a chat below to start a voice call.</p>
                </div>
              )}
              {callHistory.map((c, i) => (
                <button key={`${c.at}-${i}`} type="button" onClick={() => onOpenPersonal(c.name)}
                  className="w-full flex items-center gap-2.5 px-2.5 py-[7px] text-left hover:bg-[#202B36] cursor-pointer">
                  <span className="w-[46px] h-[46px] rounded-full shrink-0 flex items-center justify-center font-semibold text-[15px] text-white"
                    style={{ background: `linear-gradient(180deg, ${colorFor(c.name)}, ${colorFor(c.name)}bb)` }}>{initials(c.name)}</span>
                  <span className="flex-1 min-w-0">
                    <b className="block truncate text-[15px] font-semibold leading-5">{c.name}</b>
                    <span className="flex items-center gap-1 text-sm leading-5 text-[#8B9BAB]">
                      {c.direction === 'incoming' ? <PhoneIncoming className="w-3.5 h-3.5 text-[#7BC862]" /> : <PhoneOutgoing className="w-3.5 h-3.5 text-[#6AB3F3]" />}
                      {c.direction === 'incoming' ? 'Incoming' : 'Outgoing'} · {fmtTime(c.at)}
                    </span>
                  </span>
                  <Phone className="w-5 h-5 text-[#8B9BAB] shrink-0" />
                </button>
              ))}
              {users.length > 0 && <p className="px-4 pt-4 pb-1 text-[13px] font-medium text-[#6AB3F3]">Contacts</p>}
              {users.filter((u) => !u.endsWith('_bot')).map((u) => (
                <button key={u} type="button" onClick={() => onOpenPersonal(u)}
                  className="w-full flex items-center gap-2.5 px-2.5 py-[7px] text-left hover:bg-[#202B36] cursor-pointer">
                  <span className="w-[46px] h-[46px] rounded-full shrink-0 flex items-center justify-center font-semibold text-[15px] text-white"
                    style={{ background: `linear-gradient(180deg, ${colorFor(u)}, ${colorFor(u)}bb)` }}>{initials(u)}</span>
                  <span className="flex-1 min-w-0">
                    <b className="block truncate text-[15px] font-semibold leading-5">{u}</b>
                    <span className="block truncate text-sm leading-5 text-[#8B9BAB]">last seen recently</span>
                  </span>
                  <Phone className="w-5 h-5 text-[#8B9BAB] shrink-0" />
                </button>
              ))}
            </div>
          )}
          {sidebarView === 'chats' && (<>
          {!searching && folder === 'all' && (
            <>
              <button type="button" onClick={() => setShowArchived((v) => !v)}
                className="w-full flex items-center gap-2.5 px-2.5 py-[7px] hover:bg-[#202B36] cursor-pointer text-left">
                <span className="w-[46px] h-[46px] rounded-full shrink-0 flex items-center justify-center bg-[#242F3D] text-[#8B9BAB]">
                  <Archive className="w-5 h-5" />
                </span>
                <span className="flex-1 min-w-0">
                  <b className="block text-[15px] font-semibold leading-5">Archived chats</b>
                  <span className="block truncate text-sm leading-5 text-[#8B9BAB]">
                    {archived.length ? archived.map((a) => a.name).join(', ') : 'No archived chats'}
                  </span>
                </span>
                <ChevronDown className={`w-4 h-4 text-[#8B9BAB] transition-transform ${showArchived ? 'rotate-180' : ''}`} />
              </button>
              {showArchived && archived.map(row)}
            </>
          )}
          {loadError && (
            <div role="alert" className="mx-3 my-2 flex items-center gap-3 rounded-xl bg-rose-950/50 border border-rose-800/60 px-4 py-3 text-sm text-rose-200">
              <span className="flex-1">Could not load chats. Check your connection.</span>
              <button type="button" onClick={() => setReloadKey((k) => k + 1)} className="shrink-0 rounded-full bg-[#3390EC] px-3.5 py-1.5 font-medium text-white cursor-pointer">Retry</button>
            </div>
          )}
          {loading && !loadError && (
            <div aria-label="Loading chats" className="px-3 py-1 space-y-1">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="flex items-center gap-3 py-2">
                  <span className="tc-skeleton w-[46px] h-[46px] !rounded-full shrink-0" />
                  <span className="flex-1 space-y-2"><span className="tc-skeleton block h-4 w-2/5" /><span className="tc-skeleton block h-3.5 w-3/5" /></span>
                </div>
              ))}
            </div>
          )}
          {!loading && visible.map(row)}
          {!loading && visible.length === 0 && (
            <div className="px-6 py-10 text-center">
              <p className="text-[15px] font-medium">{searching ? 'No results found' : 'No chats here yet'}</p>
              <p className="mt-1 text-sm text-[#8B9BAB]">{searching ? 'Try another name.' : 'Start a group or search for a person above.'}</p>
              {!searching && <button type="button" onClick={() => setCreating('group')} className="mt-4 rounded-full bg-[#3390EC] hover:bg-[#2B7CD3] px-5 py-2.5 text-sm font-medium text-white cursor-pointer">New group</button>}
            </div>
          )}
          </>)}
        </nav>
        {error && <p className="px-4 text-sm text-red-400">{error}</p>}
        {creating && (
          <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" role="dialog" aria-modal="true"
            aria-label={creating === 'group' ? 'New Group' : 'New Channel'} onClick={() => setCreating(null)}>
            <form onSubmit={make} className="w-full max-w-sm bg-[#17212B] rounded-2xl p-6 shadow-2xl border border-black/40 tc-fade-up"
              onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center gap-3">
                <span className="w-11 h-11 rounded-full bg-[#3390EC] flex items-center justify-center text-white shrink-0">
                  {creating === 'group' ? <Users className="w-5 h-5" /> : <Megaphone className="w-5 h-5" />}
                </span>
                <div>
                  <h2 className="text-[17px] font-semibold leading-5">{creating === 'group' ? 'New Group' : 'New Channel'}</h2>
                  <p className="text-sm text-[#8B9BAB]">{creating === 'group' ? 'Create a group chat with your contacts' : 'Broadcast messages to subscribers'}</p>
                </div>
                <button type="button" aria-label="Close" onClick={() => setCreating(null)}
                  className="ml-auto w-9 h-9 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer shrink-0">
                  <X className="w-5 h-5" />
                </button>
              </div>
              <label className="block mt-5 text-[13px] font-medium text-[#6AB3F3]">
                {creating === 'group' ? 'Group name' : 'Channel name'}
                <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)}
                  placeholder={creating === 'group' ? 'e.g. Weekend Plans' : 'e.g. Daily Updates'}
                  className="mt-1.5 w-full bg-[#242F3D] rounded-xl px-4 py-3 outline-none text-[15px] text-white ring-1 ring-transparent focus:ring-[#3390EC] transition-shadow placeholder:text-[#8B9BAB]" />
              </label>
              {error && <p role="alert" className="mt-3 rounded-xl bg-rose-950/50 border border-rose-800/60 px-4 py-2.5 text-sm text-rose-200">{error}</p>}
              <div className="mt-6 flex justify-end gap-2">
                <button type="button" onClick={() => setCreating(null)}
                  className="rounded-full px-5 py-2.5 text-sm font-medium text-[#6AB3F3] hover:bg-[#202B36] cursor-pointer">Cancel</button>
                <button disabled={!newName.trim()}
                  className="bg-[#3390EC] hover:bg-[#2B7CD3] disabled:opacity-50 text-white font-medium text-sm rounded-full px-6 py-2.5 cursor-pointer">
                  Create {creating === 'group' ? 'Group' : 'Channel'}
                </button>
              </div>
            </form>
          </div>
        )}
        <div className="hidden">
          <button id="landing-create-group-btn" onClick={() => setCreating('group')}>New group</button>
          <button id="landing-create-channel-btn" onClick={() => setCreating('channel')}>New channel</button>
        </div>
      </aside>

      {/* Hamburger drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex" role="dialog" aria-label="Menu">
          <div className="w-[290px] max-w-[85vw] bg-[#17212B] flex flex-col shadow-2xl overflow-y-auto">
            <div className="px-5 pt-6 pb-4">
              <button type="button" onClick={addStory} title="My story" className="cursor-pointer">
                <span className="w-[54px] h-[54px] rounded-full flex items-center justify-center font-semibold text-lg text-white"
                  style={{ background: `linear-gradient(180deg, ${colorFor(username)}, ${colorFor(username)}bb)` }}>
                  {initials(username)}
                </span>
              </button>
              <div className="mt-3 flex items-center gap-2">
                <span className="text-[16px] font-semibold truncate">{username}</span>
                {emojiStatus && <span>{emojiStatus}</span>}
              </div>
              <button type="button" className="text-sm text-[#6AB3F3] hover:underline cursor-pointer mt-0.5"
                onClick={() => {
                  const v = window.prompt('Set Emoji Status', emojiStatus);
                  if (v !== null) { setEmojiStatus(v.trim().slice(0, 4)); localStorage.setItem('teamchat-emoji-status', v.trim().slice(0, 4)); }
                }}>
                Set Emoji Status
              </button>
              {stories.length > 0 && (
                <div className="flex gap-2 mt-3 overflow-x-auto">
                  {stories.map((st) => (
                    <button key={st.id} type="button" onClick={() => setStoryView(st)} className="shrink-0 text-center cursor-pointer" title={st.username}>
                      <span className="w-11 h-11 rounded-full border-2 border-[#3390EC] bg-[#242F3D] flex items-center justify-center text-xs font-bold overflow-hidden">
                        {st.photo ? <img src={st.photo} alt="" className="w-full h-full object-cover" /> : initials(st.username)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="py-1.5">
              {drawerItem(<CircleUserRound className="w-[22px] h-[22px]" />, 'My Profile', () => { setSettingsOpen(true); setDrawerOpen(false); })}
              {drawerItem(<Users className="w-[22px] h-[22px]" />, 'New Group', () => { setCreating('group'); setDrawerOpen(false); })}
              {drawerItem(<Megaphone className="w-[22px] h-[22px]" />, 'New Channel', () => { setCreating('channel'); setDrawerOpen(false); })}
              {drawerItem(<Contact className="w-[22px] h-[22px]" />, 'Contacts', () => { setSidebarView('chats'); setFolder('contacts'); setDrawerOpen(false); })}
              {drawerItem(<Phone className="w-[22px] h-[22px]" />, 'Calls', () => { setSidebarView('calls'); setDrawerOpen(false); })}
              {drawerItem(<Bookmark className="w-[22px] h-[22px]" />, 'Saved Messages', () => { setDrawerOpen(false); onOpenSaved(); })}
              {drawerItem(<Settings className="w-[22px] h-[22px]" />, 'Settings', () => { setSettingsOpen(true); setDrawerOpen(false); })}
              {drawerItem(<Moon className="w-[22px] h-[22px]" />, 'Night Mode', toggleNight,
                <span className={`w-10 h-[22px] rounded-full p-[3px] transition-colors ${night ? 'bg-[#3390EC]' : 'bg-[#3E546A]'}`}>
                  <span className={`block w-4 h-4 rounded-full bg-white transition-transform ${night ? 'translate-x-[18px]' : ''}`} />
                </span>)}
            </div>
            <div className="mt-auto px-5 py-4 text-[13px] text-[#5D7285]">Team Chat</div>
          </div>
          <button type="button" aria-label="Close menu" className="flex-1 bg-black/50 cursor-pointer" onClick={() => setDrawerOpen(false)} />
        </div>
      )}

      {storyView && (
        <div className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4" onClick={() => setStoryView(null)}>
          <div className="w-full max-w-sm aspect-[9/16] max-h-[85vh] bg-[#17212B] rounded-2xl p-5 flex flex-col text-white" onClick={(e) => e.stopPropagation()}>
            <div className="text-sm font-semibold">{storyView.username} <span className="text-[#8B9BAB] font-normal">{new Date(storyView.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span></div>
            {storyView.photo && <img src={storyView.photo} alt="" className="mt-4 rounded-xl object-cover flex-1 min-h-0" />}
            <p className="m-auto text-2xl text-center whitespace-pre-wrap">{storyView.text}</p>
            <button type="button" onClick={() => setStoryView(null)} className="bg-[#3390EC] rounded-full py-2 cursor-pointer">Close</button>
          </div>
        </div>
      )}
      {settingsOpen && <SettingsPanel onClose={() => setSettingsOpen(false)} />}
      <main className="hidden sm:flex flex-1 items-center justify-center bg-[#0E1621]">
        <p className="bg-[#182533] text-white text-sm px-4 py-1.5 rounded-full">Select a chat to start messaging</p>
      </main>
    </div>
  );
};
