import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search, Users, Megaphone, Bookmark, Archive, Pin, PinOff, Volume2, VolumeX,
  Menu, ChevronDown, MessageSquare, User, Radio, Contact,
  Pencil, Settings, Moon, CircleUserRound, CheckCheck, X, Plus, Camera, MoreHorizontal, Info, Mail, UserPlus, Check, Folder as FolderIcon, Trash2,
} from 'lucide-react';
import {
  listUsers, listGroups, createGroup, ChatGroup,
  listChannels, createChannel, ChatChannel, listStories, getStory, postStory, Story, getProfile, updateProfile, Profile, logout, manageGroup, getInboxPreviews, removePersonalChat,
} from '../../services/api.ts';
import { SettingsPanel } from '../components/SettingsPanel.tsx';
import { recoveryPrompt, recoverySnoozeKey, recoveryDismissKey, RECOVERY_SNOOZE_MS } from '../../utils/recovery-prompt.ts';
import { InfoPanel, InfoSection } from '../components/InfoPanel.tsx';
import { APP_VERSION } from '../../version.ts';
import { useBackClose } from '../../hooks/useBackClose.ts';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';
import { useLongPress } from '../../hooks/useLongPress.ts';
import { safeGet, safeSet, type ListState } from '../../utils/storage.ts';
import { loadListState, setListFlag, hasListFlag } from '../../utils/list-state.ts';
import { loadInboxPreviews, clearInboxPreview, INBOX_PREVIEW_EVENT, INBOX_CLEAR_EVENT, InboxPreviewMap, withServerInboxPreviews, previewTextFor, type ServerPreviewSeed } from '../../utils/inbox-preview.ts';
import { ConfirmationModal } from '../components/ConfirmationModal.tsx';
import { MUTE_CHANGED_EVENT } from '../../utils/mute.ts';
import { getChatInitials } from '../../utils/format.ts';
import { applyTheme, getTheme, onThemeChange } from '../../utils/theme.ts';
import { folderMatches, folderEmptyState, isFolder, searchMatches, loadCustomFolders, saveCustomFolders, moveToFolder, sanitizeFolderName, loadHiddenChats, setChatHidden, type Folder, type CustomFolders } from '../../utils/chat-folders.ts';

interface LandingPageProps {
  username: string;
  embedded?: boolean;
  activeRoomCode?: string;
  /** Entry key of the open chat (personal:<user>/saved/...): personal
   *  and Saved rows have no roomCode, so roomCode alone never
   *  highlighted them (v1.2.45). */
  activeKey?: string;
  openingKey?: string;
  onOpenPersonal: (other: string) => void;
  onOpenGroup: (group: ChatGroup) => void;
  onOpenChannel: (channel: ChatChannel) => void;
  onOpenSaved: () => void;
}

type Kind = 'saved' | 'personal' | 'group' | 'channel';
interface Entry { key: string; kind: Kind; name: string; preview: string; roomCode?: string; time?: number; unread: number; unreadCapped?: boolean; joined?: boolean; open: () => void }

// Avatar fills: white initials on every color pass WCAG AA (>=4.5:1).
const COLORS = ['#1877C9', '#A65E08', '#3E7C1F', '#7B61C9', '#C93A44', '#2574A8', '#C93D7C', '#1F7A7E'];
const colorFor = (name: string) => COLORS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const initials = getChatInitials;
const fmtTime = (ts?: number) => {
  if (!ts) return '';
  const d = new Date(ts); const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (now.getTime() - ts < 7 * 86400000) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
};

export const LandingPage: React.FC<LandingPageProps> = ({
  username, embedded = false, activeRoomCode, activeKey = '', openingKey = '', onOpenPersonal, onOpenGroup, onOpenChannel, onOpenSaved,
}) => {
  const [query, setQuery] = useState('');
  const folderKey = `voidchat-folder-${username.toLowerCase()}`;
  const [folder, setFolder] = useState<string>(() => {
    const saved = safeGet('local', folderKey);
    return isFolder(saved) || saved?.startsWith('custom:') ? saved : 'all';
  });
  // Picking a folder leaves search: while searching, folder clicks used
  // to look dead because search ignored the folder filter entirely.
  const chooseFolder = (f: string) => { setFolder(f); safeSet('local', folderKey, f); setQuery(''); };
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<'email' | '2fa' | undefined>(undefined);
  const [recoveryProfile, setRecoveryProfile] = useState<Profile | null>(null);
  const [recoverySnoozedUntil, setRecoverySnoozedUntil] = useState(0);
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const [infoSection, setInfoSection] = useState<InfoSection | null>(null);
  const modalOpenRef = useRef(false);
  modalOpenRef.current = Boolean(settingsOpen || infoSection);
  const [profileOpen, setProfileOpen] = useState(false);
  const [myProfile, setMyProfile] = useState<Profile | null>(null);
  const [night, setNight] = useState(() => getTheme() === 'dark');
  // Settings can change the theme while this page stays mounted; keep
  // the drawer switch honest instead of showing mount-time state.
  useEffect(() => onThemeChange((t) => setNight(t === 'dark')), []);
  // Emoji status syncs via the profile API (own devices); localStorage
  // is only a per-user cache so another account on this browser never
  // inherits it. Server value wins on load.
  const emojiCacheKey = `voidchat-emoji-status-${username.toLowerCase()}`;
  const [blockedUsers, setBlockedUsers] = useState<string[]>([]);
  const openedKey = `voidchat-opened-personal-${username.toLowerCase()}`;
  const [openedPersonal, setOpenedPersonal] = useState<string[]>(() => {
    try { const v = JSON.parse(safeGet('local', openedKey) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; }
  });
  const openPersonalTracked = (u: string) => {
    setOpenedPersonal((cur) => {
      if (cur.some((x) => x.toLowerCase() === u.toLowerCase())) return cur;
      const next = [u, ...cur].slice(0, 200);
      safeSet('local', openedKey, JSON.stringify(next));
      return next;
    });
    onOpenPersonal(u);
  };
  const [emojiStatus, setEmojiStatus] = useState(() => { try { return localStorage.getItem(emojiCacheKey) || ''; } catch { return ''; } });
  useEffect(() => {
    let alive = true;
    getProfile().then((p) => {
      if (!alive) return;
      setEmojiStatus(p.emojiStatus); setBlockedUsers(p.blocked || []);
      setRecoveryProfile(p);
      setRecoverySnoozedUntil(Number(safeGet('local', recoverySnoozeKey(username)) || 0) || 0);
      setRecoveryDismissed(safeGet('local', recoveryDismissKey(username)) === '1');
      try { if (p.emojiStatus) localStorage.setItem(emojiCacheKey, p.emojiStatus); else localStorage.removeItem(emojiCacheKey); } catch { /* cache only */ }
    }).catch(() => { if (alive) setError('Profile could not load — your blocked list may be out of date.'); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username]);
  const applyEmojiStatus = (em: string) => {
    const prev = emojiStatus;
    setEmojiStatus(em);
    try { if (em) localStorage.setItem(emojiCacheKey, em); else localStorage.removeItem(emojiCacheKey); } catch { /* cache only */ }
    updateProfile({ emojiStatus: em }).catch(() => {
      setEmojiStatus(prev);
      try { if (prev) localStorage.setItem(emojiCacheKey, prev); else localStorage.removeItem(emojiCacheKey); } catch { /* cache only */ }
      setError('Emoji status could not sync — try again.');
    });
  };
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [, setDraftTick] = useState(0);
  useEffect(() => {
    const onDraft = () => setDraftTick((n) => n + 1);
    window.addEventListener('voidchat-draft-change', onDraft);
    return () => window.removeEventListener('voidchat-draft-change', onDraft);
  }, []);
  const [users, setUsers] = useState<string[]>([]);
  const [stories, setStories] = useState<Story[]>([]);
  const [storyView, setStoryView] = useState<Story | null>(null);
  const storyViewIdRef = useRef<string | null>(null);
  useEffect(() => { storyViewIdRef.current = storyView?.id ?? null; }, [storyView]);
  const [storyPhotoError, setStoryPhotoError] = useState(false);
  const [storyComposeOpen, setStoryComposeOpen] = useState(false);
  const [storyText, setStoryText] = useState('');
  const [storyError, setStoryError] = useState('');
  const [storyBusy, setStoryBusy] = useState(false);
  const [groups, setGroups] = useState<ChatGroup[]>([]);
  const [channels, setChannels] = useState<ChatChannel[]>([]);
  const [creating, setCreating] = useState<'group' | 'channel' | null>(null);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [personQuery, setPersonQuery] = useState('');
  const [personResults, setPersonResults] = useState<string[]>([]);
  const [personSearchError, setPersonSearchError] = useState(false);
  const [memberSearchError, setMemberSearchError] = useState(false);
  const [usersSearchError, setUsersSearchError] = useState(false);
  const [memberQuery, setMemberQuery] = useState('');
  const [memberResults, setMemberResults] = useState<string[]>([]);
  const [pickedMembers, setPickedMembers] = useState<string[]>([]);
  const [newPrivate, setNewPrivate] = useState(true);
  const [createBusy, setCreateBusy] = useState(false);
  // Clear transient row selection whenever returning to landing without an open/opening chat.
  useEffect(() => {
    if (!activeRoomCode && !activeKey && !openingKey) setSelected('');
  }, [activeRoomCode, activeKey, openingKey]);
  // Back closes the top overlay instead of leaving the app.
  useBackClose(drawerOpen, () => setDrawerOpen(false));
  const drawerTrapRef = useFocusTrap<HTMLDivElement>(drawerOpen);
  const storyTrapRef = useFocusTrap<HTMLDivElement>(!!storyView);
  const storyComposeTrapRef = useFocusTrap<HTMLDivElement>(storyComposeOpen);
  const profileTrapRef = useFocusTrap<HTMLDivElement>(profileOpen);
  const newChatTrapRef = useFocusTrap<HTMLDivElement>(newChatOpen);
  useBackClose(!!storyView, () => setStoryView(null));
  useBackClose(storyComposeOpen, () => setStoryComposeOpen(false));
  useBackClose(profileOpen, () => setProfileOpen(false));
  useBackClose(newChatOpen, () => setNewChatOpen(false));
  useBackClose(settingsOpen, () => setSettingsOpen(false));
  useBackClose(infoSection !== null, () => setInfoSection(null));
  // Stable per submit-intent: a retry after a timeout reuses the id, so
  // the server returns the same group/channel instead of a duplicate.
  const createRequestRef = useRef('');
  const [newName, setNewName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const [customFolders, setCustomFolders] = useState<CustomFolders>(() => loadCustomFolders(username));
  const [hiddenChats, setHiddenChats] = useState<string[]>(() => loadHiddenChats(username));
  const [moveMenu, setMoveMenu] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<Entry | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  // Pin/archive/mute flags: one storage key per flag per chat
  // (utils/list-state.ts) so tabs cannot overwrite each other's flags;
  // legacy whole-map state is merged in on load.
  const [listState, setListState] = useState<ListState>(() => loadListState(username));
  // Device-local last-message previews (see utils/inbox-preview.ts):
  // refreshed when an opened chat records one, on cross-tab storage
  // writes, and when the tab regains focus.
  const [inboxPreviews, setInboxPreviews] = useState<InboxPreviewMap>(() => loadInboxPreviews(username));
  // Server inbox summary (v1.2.29, registry+read markers v1.2.30):
  // last-message seeds for every joined cloud chat, so previews,
  // personal rows and unread badges are fresh on any device.
  const [serverSeeds, setServerSeeds] = useState<Record<string, ServerPreviewSeed>>({});
  // Server personal registry (v1.2.30): personal rows exist on every
  // device, not only where the chat was first opened.
  const [serverPersonal, setServerPersonal] = useState<string[]>([]);
  const inboxFetchAtRef = useRef(0);
  const openedPersonalRef = useRef(openedPersonal);
  openedPersonalRef.current = openedPersonal;
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      // Focus can fire in bursts; one summary read per 3s is plenty.
      // (Was 15s — unread badges felt stuck long after opening a chat,
      // Abhishek 2026-12-19.)
      if (Date.now() - inboxFetchAtRef.current < 3000) return;
      inboxFetchAtRef.current = Date.now();
      getInboxPreviews(openedPersonalRef.current).then(({ previews, personalPeers }) => {
        if (!alive) return;
        setServerPersonal(personalPeers);
        const seeds: Record<string, ServerPreviewSeed> = {};
        for (const [key, pv] of Object.entries(previews)) {
          const showSender = key.startsWith('group:') || key.startsWith('channel:');
          const text = previewTextFor(
            { id: pv.messageId, senderId: '', senderName: pv.senderName, text: pv.text, timestamp: pv.timestamp, isVoiceNote: pv.isVoiceNote, voiceDurationSec: pv.voiceDurationSec, attachment: pv.attachment ?? null, forwardedFrom: pv.forwardedFrom ?? null },
            { id: '', name: username }, showSender);
          if (text || pv.unread) seeds[key] = { text: text || 'New message', time: pv.timestamp, lastId: pv.messageId, unread: pv.unread, unreadCapped: pv.unreadCapped };
        }
        setServerSeeds(seeds);
      }).catch(() => { /* local previews stay; list must not break */ });
    };
    refresh();
    window.addEventListener('focus', refresh);
    // Returning to the list (chat closed / tab visible again) must
    // re-read the summary at once so cleared unread badges and fresh
    // previews show immediately, not on the next window focus.
    const onVisible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener(INBOX_PREVIEW_EVENT, refresh);
    return () => {
      alive = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener(INBOX_PREVIEW_EVENT, refresh);
    };
  }, [username]);
  useEffect(() => {
    const reload = () => {
      setInboxPreviews(loadInboxPreviews(username)); setListState(loadListState(username));
      // A personal chat deleted in the chat pane (or another tab) must
      // leave this list too, not wait for a full reload.
      try { const v = JSON.parse(safeGet('local', openedKey) || '[]'); if (Array.isArray(v)) setOpenedPersonal(v.filter((x) => typeof x === 'string')); } catch { /* keep current */ }
    };
    const onClear = (e: Event) => {
      // A cleared chat's stale server seed must not resurrect its
      // preview; the next summary fetch re-seeds from real history.
      const key = (e as CustomEvent).detail;
      if (typeof key === 'string') setServerSeeds((cur) => {
        if (!(key in cur)) return cur;
        const next = { ...cur }; delete next[key]; return next;
      });
      reload();
    };
    reload();
    window.addEventListener(INBOX_PREVIEW_EVENT, reload);
    window.addEventListener(INBOX_CLEAR_EVENT, onClear);
    const onPersonalRemoved = (e: Event) => {
      const peer = (e as CustomEvent).detail;
      if (typeof peer === 'string') {
        setServerPersonal((cur) => cur.filter((u) => u.toLowerCase() !== peer));
        setOpenedPersonal((cur) => cur.filter((u) => u.toLowerCase() !== peer));
      }
    };
    window.addEventListener('voidchat-personal-removed', onPersonalRemoved);
    window.addEventListener(MUTE_CHANGED_EVENT, reload);
    window.addEventListener('storage', reload);
    window.addEventListener('focus', reload);
    return () => {
      window.removeEventListener(INBOX_PREVIEW_EVENT, reload);
      window.removeEventListener(INBOX_CLEAR_EVENT, onClear);
      window.removeEventListener('voidchat-personal-removed', onPersonalRemoved);
      window.removeEventListener(MUTE_CHANGED_EVENT, reload);
      window.removeEventListener('storage', reload);
      window.removeEventListener('focus', reload);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username]);
  const toggleIn = (field: keyof ListState, key: string, roomCode?: string) => {
    // Decide from fresh storage, not this tab's possibly stale state,
    // and write only this chat's flag key (cross-tab lost-update fix).
    const next = !hasListFlag(username, field, key);
    setListFlag(username, field, key, next);
    setListState(loadListState(username));
    if (field === 'muted') {
      // Legacy roomCode key kept in sync for Header/notification
      // fallback reads; foldLegacyMute clears it once folded.
      if (roomCode) safeSet('local', `voidchat-muted-${roomCode}`, next ? '1' : '0');
      try { window.dispatchEvent(new Event(MUTE_CHANGED_EVENT)); } catch { /* non-browser */ }
    }
    setRowMenu(null);
  };
  // Pin/mute/archive menu: long-press on touch (right-click was the
  // only path), Back closes it instead of leaving the app.
  const rowLongPress = useLongPress({ onLongPress: (key) => setRowMenu(key) });
  useBackClose(rowMenu !== null, () => setRowMenu(null));

  useEffect(() => { listStories().then(setStories).catch(() => setError('Stories could not load — reopen the app to retry.')); }, []);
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
      // Ctrl+K has one owner: with a chat open (desktop split view mounts
      // both panes) it toggles in-chat search; the list stands down.
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { if (activeRoomCode) return; e.preventDefault(); searchRef.current?.focus(); searchRef.current?.select(); }
      else if (e.key === 'Escape') {
        if (e.defaultPrevented || modalOpenRef.current) return;
        setRowMenu(null);
        setDrawerOpen(false); setStoryView(null); setProfileOpen(false);
        setStoryComposeOpen(false); setEmojiPickerOpen(false);
        if (!activeRoomCode) setQuery('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeRoomCode]);
  useEffect(() => {
    let alive = true;
    const trimmed = query.trim();
    if (!trimmed) { setUsers([]); setUsersSearchError(false); return; }
    const t = setTimeout(() => {
      listUsers(trimmed)
        .then((u) => { if (alive) { setUsers(u.filter((x) => x.toLowerCase() !== username.toLowerCase())); setUsersSearchError(false); } })
        .catch(() => { if (alive) { setUsers([]); setUsersSearchError(true); } });
    }, 200);
    return () => { alive = false; clearTimeout(t); };
  }, [query, username]);

  // New Chat / Add person: username search, exact match first.
  useEffect(() => {
    let alive = true;
    const trimmed = personQuery.trim();
    if (!newChatOpen || !trimmed) { setPersonResults([]); setPersonSearchError(false); return; }
    const t = setTimeout(() => {
      listUsers(trimmed)
        .then((u) => { if (alive) { setPersonResults(u.filter((x) => x.toLowerCase() !== username.toLowerCase() && !x.endsWith('_bot'))); setPersonSearchError(false); } })
        .catch(() => { if (alive) { setPersonResults([]); setPersonSearchError(true); } });
    }, 200);
    return () => { alive = false; clearTimeout(t); };
  }, [personQuery, newChatOpen, username]);
  // New Group member picker: same search, multi-tick.
  useEffect(() => {
    let alive = true;
    const trimmed = memberQuery.trim();
    if (creating !== 'group' || !trimmed) { setMemberResults([]); setMemberSearchError(false); return; }
    const t = setTimeout(() => {
      listUsers(trimmed)
        .then((u) => { if (alive) { setMemberResults(u.filter((x) => x.toLowerCase() !== username.toLowerCase() && !x.endsWith('_bot'))); setMemberSearchError(false); } })
        .catch(() => { if (alive) { setMemberResults([]); setMemberSearchError(true); } });
    }, 200);
    return () => { alive = false; clearTimeout(t); };
  }, [memberQuery, creating, username]);
  const startChat = (u: string) => {
    if (blockedUsers.some((b) => b.toLowerCase() === u.toLowerCase())) {
      setError(`${u} is blocked. Unblock them in Settings to chat.`); return;
    }
    setNewChatOpen(false); setPersonQuery('');
    openPersonalTracked(u);
  };
  const togglePicked = (u: string) => setPickedMembers((cur) =>
    cur.some((x) => x.toLowerCase() === u.toLowerCase())
      ? cur.filter((x) => x.toLowerCase() !== u.toLowerCase())
      : [...cur, u].slice(0, 50));

  const q = query.trim().toLowerCase();
  const searching = q.length > 0;
  const entries = useMemo<Entry[]>(() => {
    const me = username.toLowerCase();
    const blocked = new Set(blockedUsers.map((u) => u.toLowerCase()));
    const all: Entry[] = [
      { key: 'saved', kind: 'saved', name: 'Saved Messages', preview: 'Your saved messages', unread: 0, joined: true, open: onOpenSaved },
      ...channels.map((c): Entry => {
        const joined = Boolean(c.roomCode) || c.subscribers.some((u) => u.toLowerCase() === me);
        return {
          key: `channel:${c.id}`, kind: 'channel', name: c.name, joined,
          preview: joined ? `${c.subscriberCount ?? c.subscribers.length} subscriber${(c.subscriberCount ?? c.subscribers.length) === 1 ? '' : 's'}` : `Discover · ${c.subscriberCount ?? c.subscribers.length} subscriber${(c.subscriberCount ?? c.subscribers.length) === 1 ? '' : 's'}`, roomCode: c.roomCode,
          time: (c as { createdAt?: number }).createdAt, unread: 0, open: () => onOpenChannel(c),
        };
      }),
      ...groups.map((g): Entry => {
        const joined = Boolean(g.roomCode) || g.members.some((u) => u.toLowerCase() === me);
        return {
          key: `group:${g.id}`, kind: 'group', name: g.name, joined,
          preview: `${g.visibility === 'private' ? '🔒 ' : ''}${joined ? '' : 'Discover · '}${(g.memberCount ?? g.members.length) ? `${g.memberCount ?? g.members.length} member${(g.memberCount ?? g.members.length) === 1 ? '' : 's'}` : 'Select to open'}`, roomCode: g.roomCode,
          time: (g as { createdAt?: number }).createdAt, unread: 0, open: () => onOpenGroup(g),
        };
      }),
      ...(!searching ? [...new Map([...serverPersonal, ...openedPersonal]
        .filter((u) => u.toLowerCase() !== me)
        .map((u) => [u.toLowerCase(), u] as const)).values()].map((u): Entry => ({
        key: `personal:${u.toLowerCase()}`, kind: 'personal', name: u, joined: true,
        preview: blocked.has(u.toLowerCase()) ? 'Blocked' : 'Select to chat', unread: 0,
        open: () => { if (blocked.has(u.toLowerCase())) { setError(`${u} is blocked. Unblock them in Settings to chat.`); return; } openPersonalTracked(u); },
      })) : []),
      // People appear only as search results — a fresh account must not
      // see every user (or every public chat) as if it were its chats.
      ...(searching ? users.filter((u) => !u.endsWith('_bot'))
        .sort((a, b) => Number(b.toLowerCase() === q) - Number(a.toLowerCase() === q) || a.localeCompare(b))
        .map((u): Entry => ({
          key: `personal:${u.toLowerCase()}`, kind: 'personal', name: u, joined: true,
          preview: blocked.has(u.toLowerCase()) ? 'Blocked' : 'Select to chat', unread: 0,
          open: () => { if (blocked.has(u.toLowerCase())) { setError(`${u} is blocked. Unblock them in Settings to chat.`); return; } openPersonalTracked(u); },
        })) : []),
    ];
    // Joined chats show their real last message/time/unread instead
    // of member counts / "Tap to chat" — device-local record merged
    // with the server inbox summary (newer wins).
    const previews = withServerInboxPreviews(inboxPreviews, serverSeeds);
    const withPreview = all.map((e) => {
      const pv = e.joined ? previews[e.key] : undefined;
      if (!pv) return e;
      // A blocked personal chat keeps its Blocked label; the preview
      // text must not override it (time still sorts the row).
      if (e.kind === 'personal' && blocked.has(e.name.toLowerCase())) {
        return { ...e, time: pv.time, unread: 0 };
      }
      return { ...e, preview: pv.text, time: pv.time, unread: pv.unread, unreadCapped: pv.unreadCapped };
    });
    return withPreview.filter((e) => !searching || searchMatches(e.name, e.preview, q));
  }, [channels, groups, users, onOpenSaved, onOpenChannel, onOpenGroup, onOpenPersonal, searching, q, username, blockedUsers, openedPersonal, serverPersonal, inboxPreviews, serverSeeds]);

  const inFolder = (e: Entry) => searching
    || (folder.startsWith('custom:')
      ? customFolders.assign[e.key] === folder.slice('custom:'.length)
      : folderMatches(folder as Folder, e.kind, e.unread));
  const byPinned = (a: Entry, b: Entry) =>
    Number(listState.pinned.includes(b.key)) - Number(listState.pinned.includes(a.key)) || (b.time || 0) - (a.time || 0);
  // Search spans archived joined chats too (Telegram behaviour) —
  // before, an archived chat could not be found by searching its name.
  const visible = entries.filter((e) => e.joined && inFolder(e) && (searching || (!listState.archived.includes(e.key) && !hiddenChats.includes(e.key)))).sort(byPinned);
  const discover = searching ? entries.filter((e) => !e.joined && !listState.archived.includes(e.key)).sort(byPinned) : [];
  // Only joined chats belong in Archived; an archived Discover row is
  // not a chat of yours and must not pose as one.
  const archived = entries.filter((e) => e.joined && listState.archived.includes(e.key) && !hiddenChats.includes(e.key)).sort(byPinned);
  const archivedUnread = archived.reduce((a, e) => a + e.unread, 0);
  const countFor = (f: string) => entries.filter((e) => e.joined && !listState.archived.includes(e.key) &&
    !hiddenChats.includes(e.key) &&
    (f.startsWith('custom:')
      ? customFolders.assign[e.key] === f.slice('custom:'.length)
      : folderMatches(f as Folder, e.kind, e.unread))).reduce((a, e) => a + e.unread, 0);

  const applyMove = (entryKey: string, name: string | null) => {
    const next = moveToFolder(loadCustomFolders(username), entryKey, name);
    saveCustomFolders(username, next);
    setCustomFolders(next);
    setMoveMenu(null); setRowMenu(null); setNewFolderName('');
  };
  // Row-menu Delete: only MY list loses the chat. Personal chats drop
  // the server registry row (peer untouched, history not wiped);
  // group/channel/saved rows hide on this device, search reopens.
  const runDeleteChat = (entry: Entry) => {
    setRowMenu(null);
    const unassign = moveToFolder(loadCustomFolders(username), entry.key, null);
    saveCustomFolders(username, unassign); setCustomFolders(unassign);
    if (entry.kind === 'personal') {
      clearInboxPreview(username, entry.key);
      void removePersonalChat(username, entry.name)
        .catch(() => setError(`Could not delete ${entry.name} from your list — try again.`));
    } else {
      setHiddenChats(setChatHidden(username, entry.key, true));
      clearInboxPreview(username, entry.key);
    }
  };

  const make = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !creating || createBusy) return; // double-submit guard
    if (!createRequestRef.current) {
      createRequestRef.current = (globalThis.crypto?.randomUUID?.() || `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    }
    setCreateBusy(true);
    try {
      if (creating === 'group') {
        const g = await createGroup(newName.trim(), username, { visibility: newPrivate ? 'private' : 'public', requestId: createRequestRef.current });
        const failed: string[] = [];
        for (const m of pickedMembers) {
          try { await manageGroup(g.id, 'add', m); } catch { failed.push(m); }
        }
        setNewName(''); setNewPrivate(true); setCreating(null); setPickedMembers([]); setMemberQuery(''); createRequestRef.current = '';
        if (failed.length) setError(`Group created, but could not add: ${failed.join(', ')}. Add them from Group info.`);
        onOpenGroup(g);
      }
      else { const c = await createChannel(newName.trim(), username, { requestId: createRequestRef.current }); setNewName(''); setCreating(null); createRequestRef.current = ''; onOpenChannel(c); }
    } catch (err) { setError(err instanceof Error ? err.message : 'Failed'); }
    finally { setCreateBusy(false); }
  };
  const addStory = () => {
    setError('');
    setStoryError('');
    setStoryText('');
    setStoryComposeOpen(true);
  };
  const submitStory = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = storyText.trim().slice(0, 200);
    if (!clean || storyBusy) return;
    setStoryBusy(true);
    postStory(clean)
      .then(() => listStories().then(setStories))
      .then(() => { setStoryText(''); setStoryComposeOpen(false); })
      .catch(() => setStoryError('Could not post story — try again.'))
      .finally(() => setStoryBusy(false));
  };
  const toggleNight = () => {
    // Read fresh and broadcast: SettingsPanel may have changed the
    // theme while this page stayed mounted.
    const next = getTheme() !== 'dark';
    setNight(next);
    applyTheme(next ? 'dark' : 'light');
  };

  const FOLDERS: Array<{ id: Folder; label: string; icon: React.ReactNode }> = [
    { id: 'all', label: 'All chats', icon: <MessageSquare className="w-6 h-6" /> },
    { id: 'unread', label: 'Unread', icon: <Mail className="w-6 h-6" /> },
    { id: 'personal', label: 'Personal', icon: <User className="w-6 h-6" /> },
    { id: 'channels', label: 'Channels', icon: <Radio className="w-6 h-6" /> },
    { id: 'groups', label: 'Groups', icon: <Users className="w-6 h-6" /> },
    { id: 'contacts', label: 'Contacts', icon: <Contact className="w-6 h-6" /> },
  ];

  const row = (entry: Entry) => {
    const pinned = listState.pinned.includes(entry.key);
    const muted = listState.muted.includes(entry.key);
    const isArchived = listState.archived.includes(entry.key);
    const isSel = openingKey
      ? openingKey === entry.key
      : activeKey
      ? activeKey === entry.key
      : activeRoomCode
      ? entry.roomCode === activeRoomCode
      : selected === entry.key;
    let draft = '';
    try { draft = sessionStorage.getItem(`voidchat-draft:key:${entry.key}`) || (entry.roomCode ? sessionStorage.getItem(`voidchat-draft:${entry.roomCode}`) || '' : ''); } catch { draft = ''; }
    return (
      <div key={entry.key} className="relative group tc-longpress"
        {...rowLongPress.bind(entry.key, '[data-row-menu],[data-row-actions]')}
        onContextMenu={(e) => { e.preventDefault(); rowLongPress.bind(entry.key).onContextMenu(); setRowMenu(entry.key); }} data-contextmenu="chat-row">
        <button type="button" onClick={() => { if (hiddenChats.includes(entry.key)) setHiddenChats(setChatHidden(username, entry.key, false)); setSelected(entry.key); entry.open(); }}
          data-selected-row={isSel ? 'true' : undefined}
          className={`w-full flex items-center gap-2.5 px-2.5 py-[7px] text-left cursor-pointer transition-[colors,padding] group-hover:pr-11 ${isSel ? 'bg-[#2B5278]' : 'hover:bg-[#202B36]'}`}>
          <span className="tc-avatar w-[46px] h-[46px] rounded-full shrink-0 flex items-center justify-center font-semibold text-[15px] text-white"
            style={{ background: entry.kind === 'saved' ? '#1877C9' : colorFor(entry.name) }}>
            {entry.kind === 'saved' ? <Bookmark className="w-5 h-5" /> : initials(entry.name)}
          </span>
          <span className="flex-1 min-w-0">
            <span className="flex items-center gap-1">
              {entry.kind === 'channel' && <Megaphone className={`w-3.5 h-3.5 shrink-0 ${isSel ? 'text-white' : 'text-[#8B9BAB]'}`} />}
              {entry.kind === 'group' && <Users className={`w-3.5 h-3.5 shrink-0 ${isSel ? 'text-white' : 'text-[#8B9BAB]'}`} />}
              <b className="truncate text-[15px] font-semibold leading-5 text-white">{entry.name}</b>
              {muted && <VolumeX className="w-3.5 h-3.5 text-[#8B9BAB] shrink-0" aria-label="Muted" />}
              <span className="ml-auto flex items-center gap-0.5 shrink-0 pl-2">
                {entry.kind === 'saved' && <CheckCheck className="w-4 h-4 text-[#6AB3F3]" />}
                <span className={`text-xs ${entry.unread > 0 && !isSel ? 'text-[#6AB3F3] font-semibold' : isSel ? 'text-white/85' : 'text-[#8B9BAB]'}`}>{fmtTime(entry.time)}</span>
              </span>
            </span>
            <span className="flex items-center gap-1 mt-0.5">
              <span className={`flex-1 truncate text-sm leading-5 ${entry.unread > 0 && !draft ? 'text-white font-medium' : isSel ? 'text-white/85' : 'text-[#8B9BAB]'}`}>
                {draft ? <><span className={isSel ? 'text-rose-200' : 'text-rose-400'}>Draft: </span>{draft}</> : entry.preview}
              </span>
              {entry.unread > 0 && (
                <span data-unread-badge="true" aria-label={`${entry.unread} unread message${entry.unread === 1 ? '' : 's'}`} className={`shrink-0 min-w-[22px] h-[22px] px-1.5 rounded-full text-xs font-semibold flex items-center justify-center ${muted ? 'bg-[#3E546A] text-white' : 'bg-[#3390EC] text-white'}`}>{entry.unread > 99 ? '99+' : entry.unreadCapped ? `${entry.unread}+` : entry.unread}</span>
              )}
              {pinned && entry.unread === 0 && <Pin className={`w-4 h-4 shrink-0 rotate-45 ${isSel ? 'text-white/85' : 'text-[#8B9BAB]'}`} aria-label="Pinned" />}
            </span>
          </span>
        </button>
        {/* Keyboard/hover "..." trigger — sibling of the row button
            (button-in-button is invalid). Invisible + pointer-events
            -none until hover/focus: no blind tap target on touch,
            long-press is the touch path. */}
        <button type="button" aria-label={`Chat options for ${entry.name}`} title="Chat options"
          aria-haspopup="menu" aria-expanded={rowMenu === entry.key} data-row-actions={entry.key}
          onClick={(e) => { e.stopPropagation(); setRowMenu((cur) => (cur === entry.key ? null : entry.key)); }}
          className="absolute right-1 top-1/2 -translate-y-1/2 z-20 w-8 h-8 rounded-full bg-[#17212B] text-[#8B9BAB] hover:text-white flex items-center justify-center cursor-pointer opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto transition-opacity">
          <MoreHorizontal className="w-4 h-4" />
        </button>
        {rowMenu === entry.key && (
          <div role="menu" aria-label={`Chat options for ${entry.name}`} data-row-menu="true" onClick={(e) => e.stopPropagation()}
            className="fixed inset-x-3 bottom-3 z-[70] max-h-[calc(var(--app-height,100dvh)-24px)] overflow-y-auto overscroll-contain rounded-2xl bg-[#17212B] border border-black/60 shadow-2xl p-2 pb-[max(8px,env(safe-area-inset-bottom,0px))] text-[15px] sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-3 sm:top-full sm:w-64 sm:rounded-lg sm:p-1.5 sm:text-sm">
            <button type="button" role="menuitem" onClick={() => toggleIn('pinned', entry.key)} className="w-full min-h-12 flex items-center gap-3 text-left px-3 py-3 rounded-xl hover:bg-[#202B36] cursor-pointer">
              {pinned ? <PinOff className="w-4 h-4 text-[#8B9BAB]" /> : <Pin className="w-4 h-4 text-[#8B9BAB]" />} {pinned ? 'Unpin' : 'Pin'}
            </button>
            <button type="button" role="menuitem" onClick={() => toggleIn('muted', entry.key, entry.roomCode)} className="w-full min-h-12 flex items-center gap-3 text-left px-3 py-3 rounded-xl hover:bg-[#202B36] cursor-pointer">
              {muted ? <Volume2 className="w-4 h-4 text-[#8B9BAB]" /> : <VolumeX className="w-4 h-4 text-[#8B9BAB]" />} {muted ? 'Unmute' : 'Mute'}
            </button>
            <button type="button" role="menuitem" onClick={() => toggleIn('archived', entry.key)} className="w-full min-h-12 flex items-center gap-3 text-left px-3 py-3 rounded-xl hover:bg-[#202B36] cursor-pointer">
              <Archive className="w-4 h-4 text-[#8B9BAB]" /> {isArchived ? 'Unarchive' : 'Archive'}
            </button>
            <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={moveMenu === entry.key}
              onClick={() => setMoveMenu((cur) => (cur === entry.key ? null : entry.key))}
              className="w-full min-h-12 flex items-center gap-3 text-left px-3 py-3 rounded-xl hover:bg-[#202B36] cursor-pointer">
              <FolderIcon className="w-4 h-4 text-[#8B9BAB]" /> Move to folder
            </button>
            {moveMenu === entry.key && (
              <div role="menu" aria-label={`Move ${entry.name} to folder`} className="ml-4 border-l border-[#242F3D] pl-1.5 py-0.5">
                {customFolders.names.map((name) => (
                  <button key={name} type="button" role="menuitem" onClick={() => applyMove(entry.key, name)}
                    className="w-full min-h-11 flex items-center gap-2 text-left px-3 py-2 rounded-lg hover:bg-[#202B36] cursor-pointer">
                    <span className="flex-1 truncate">{name}</span>
                    {customFolders.assign[entry.key] === name && <Check className="w-4 h-4 text-[#6AB3F3]" />}
                  </button>
                ))}
                {customFolders.assign[entry.key] && (
                  <button type="button" role="menuitem" onClick={() => applyMove(entry.key, null)}
                    className="w-full min-h-11 text-left px-3 py-2 rounded-lg hover:bg-[#202B36] cursor-pointer text-[#8B9BAB]">
                    Remove from folder
                  </button>
                )}
                <form className="flex items-center gap-1.5 px-1.5 py-1.5" onSubmit={(e) => {
                  e.preventDefault();
                  if (sanitizeFolderName(newFolderName)) applyMove(entry.key, newFolderName);
                }}>
                  <input value={newFolderName} onChange={(e) => setNewFolderName(e.target.value)}
                    placeholder="New folder" aria-label="New folder name" maxLength={24}
                    className="flex-1 min-w-0 bg-[#242F3D] rounded-md px-2 py-1.5 text-sm outline-none placeholder:text-[#8B9BAB]" />
                  <button type="submit" disabled={!sanitizeFolderName(newFolderName)}
                    className="shrink-0 rounded-md bg-[#3390EC] px-2.5 py-1.5 text-sm font-medium text-white cursor-pointer disabled:opacity-40">
                    Add
                  </button>
                </form>
              </div>
            )}
            <button type="button" role="menuitem" onClick={() => setDeleteTarget(entry)}
              className="mt-2 border-t border-[#242F3D] w-full min-h-12 flex items-center gap-3 text-left px-3 py-3 rounded-xl hover:bg-rose-950/40 cursor-pointer text-rose-400">
              <Trash2 className="w-4 h-4" /> Delete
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
    <div id="landing-page" className={`${embedded ? 'h-full w-full' : 'h-[var(--app-height,100dvh)]'} flex max-w-full overflow-hidden bg-[#0E1621] text-white select-none`} onClick={() => rowMenu && setRowMenu(null)}>
      {/* Folder rail */}
      <nav aria-label="Chat folders" className="hidden md:flex w-[72px] shrink-0 flex-col items-stretch bg-[#0E1621] border-r border-black/50 pt-2 overflow-y-auto">
        <button id="landing-menu-btn" type="button" aria-label="Menu" onClick={() => setDrawerOpen(true)}
          className="mx-auto mb-1 w-11 h-11 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#17212B] hover:text-white cursor-pointer shrink-0">
          <Menu className="w-5 h-5" />
        </button>
        {FOLDERS.map((f) => {
          const count = countFor(f.id);
          const active = folder === f.id && !searching;
          return (
            <button key={f.id} type="button" onClick={() => chooseFolder(f.id)} aria-pressed={active}
              className={`relative flex flex-col items-center gap-1 py-2.5 cursor-pointer ${active ? 'text-[#6AB3F3] bg-[#17212B]' : 'text-[#8B9BAB] hover:text-white hover:bg-[#17212B]/60'}`}>
              {active && <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded bg-[#3390EC]" />}
              <span className="relative">{f.icon}
                {count > 0 && <span className="absolute -top-1.5 -right-3 min-w-[18px] h-[18px] px-1 rounded-full bg-[#3E546A] text-white text-[11px] font-semibold flex items-center justify-center">{count}</span>}
              </span>
              <span className="text-[11px] leading-3">{f.label}</span>
            </button>
          );
        })}
        {customFolders.names.map((name) => {
          const id = `custom:${name}`;
          const count = countFor(id);
          const active = folder === id && !searching;
          return (
            <button key={id} type="button" onClick={() => chooseFolder(id)} aria-pressed={active}
              className={`relative flex flex-col items-center gap-1 py-2.5 cursor-pointer ${active ? 'text-[#6AB3F3] bg-[#17212B]' : 'text-[#8B9BAB] hover:text-white hover:bg-[#17212B]/60'}`}>
              {active && <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded bg-[#3390EC]" />}
              <span className="relative"><FolderIcon className="w-6 h-6" />
                {count > 0 && <span className="absolute -top-1.5 -right-3 min-w-[18px] h-[18px] px-1 rounded-full bg-[#3E546A] text-white text-[11px] font-semibold flex items-center justify-center">{count}</span>}
              </span>
              <span className="text-[11px] leading-3 max-w-[68px] truncate">{name}</span>
            </button>
          );
        })}
        <button type="button" onClick={() => setSettingsOpen(true)}
          className="flex flex-col items-center gap-1 py-2.5 text-[#8B9BAB] hover:text-white hover:bg-[#17212B]/60 cursor-pointer">
          <Settings className="w-6 h-6" /><span className="text-[11px] leading-3">Settings</span>
        </button>
      </nav>

      {/* Chat list */}
      <aside className={`${embedded ? 'flex-1 min-w-0' : 'w-full sm:w-[340px] lg:w-[380px] shrink-0 sm:border-r border-black/50'} flex flex-col bg-[#17212B] relative`}>
        <header className="flex items-center gap-2 px-3 pb-2 tc-safe-top" style={{ paddingTop: 'max(10px, env(safe-area-inset-top, 0px))', paddingLeft: 'max(12px, env(safe-area-inset-left, 0px))', paddingRight: 'max(12px, env(safe-area-inset-right, 0px))' }}>
          <button type="button" aria-label="Menu" onClick={() => setDrawerOpen(true)}
            className="md:hidden w-11 h-11 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer shrink-0">
            <Menu className="w-5 h-5" />
          </button>
          <label className="flex-1 flex items-center gap-2.5 bg-[#242F3D] rounded-full pl-4 pr-1 min-h-11 ring-1 ring-transparent focus-within:ring-[#3390EC] transition-shadow">
            <Search className="w-4 h-4 text-[#8B9BAB] shrink-0" />
            <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search"
              aria-label="Search users, groups and channels"
              className="bg-transparent outline-none text-base sm:text-sm w-full placeholder:text-[#8B9BAB]" />
            {query && <button type="button" aria-label="Clear search" onClick={() => setQuery('')} className="w-11 h-11 grid place-items-center rounded-full text-[#8B9BAB] hover:text-white cursor-pointer shrink-0"><X className="w-4 h-4" /></button>}
          </label>
          <button type="button" aria-label="Add story" title="Add story" onClick={addStory}
            className="w-11 h-11 rounded-full bg-[#242F3D] hover:bg-[#2B5278]/60 flex items-center justify-center text-[#8B9BAB] hover:text-white cursor-pointer shrink-0">
            <Plus className="w-4 h-4" />
          </button>
        </header>

        {(() => {
          const prompt = recoveryPrompt(recoveryProfile, recoverySnoozedUntil, Date.now(), recoveryDismissed);
          if (!prompt) return null;
          return (
            <div role="alert" title={prompt.body} className="mx-3 mb-1.5 flex flex-wrap items-center gap-1.5 rounded-lg bg-amber-950/50 border border-amber-800/60 pl-2.5 pr-1 py-1 text-xs text-amber-100">
              <Mail className="w-3.5 h-3.5 shrink-0 text-amber-300" aria-hidden="true" />
              <span className="flex-1 min-w-0 truncate">{prompt.line}</span>
              <button type="button"
                onClick={() => { setSettingsSection(prompt.section); setSettingsOpen(true); }}
                className="min-h-11 shrink-0 rounded-full bg-[#3390EC] px-3 py-2 font-medium text-white cursor-pointer">
                {prompt.actionLabel}
              </button>
              <button type="button" title="Remind me in a week" aria-label="Remind me in a week"
                onClick={() => {
                  const until = Date.now() + RECOVERY_SNOOZE_MS;
                  safeSet('local', recoverySnoozeKey(username), String(until));
                  setRecoverySnoozedUntil(until);
                }}
                className="min-h-11 shrink-0 rounded-full px-3 py-2 text-amber-200 hover:bg-white/10 cursor-pointer">
                Later
              </button>
              <button type="button" title="Dismiss permanently" aria-label="Dismiss recovery reminder permanently"
                onClick={() => {
                  safeSet('local', recoveryDismissKey(username), '1');
                  setRecoveryDismissed(true);
                }}
                className="shrink-0 w-11 h-11 rounded-full flex items-center justify-center text-amber-200 hover:bg-white/10 cursor-pointer">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })()}

        {/* Mobile folder tabs */}
        <div className="flex md:hidden gap-4 px-3 border-b border-black/30 overflow-x-auto no-scrollbar" role="tablist" aria-label="Chat folders">
          {FOLDERS.map((f) => {
            const active = folder === f.id && !searching;
            return (
              <button key={f.id} type="button" role="tab" aria-selected={active}
                onClick={() => chooseFolder(f.id)}
                className={`min-h-11 shrink-0 px-2 py-2 text-sm font-medium whitespace-nowrap cursor-pointer border-b-2 transition-colors ${active ? 'border-[#3390EC] text-[#6AB3F3]' : 'border-transparent text-[#8B9BAB] hover:text-white'}`}>
                {f.label}
                {countFor(f.id) > 0 && <span aria-label={`${countFor(f.id)} unread`} className="ml-1.5 inline-flex min-w-[18px] h-[18px] px-1 rounded-full bg-[#3E546A] text-white text-[11px] font-semibold items-center justify-center align-middle">{countFor(f.id) > 99 ? '99+' : countFor(f.id)}</span>}
              </button>
            );
          })}
          {customFolders.names.map((name) => {
            const id = `custom:${name}`;
            const active = folder === id && !searching;
            return (
              <button key={id} type="button" role="tab" aria-selected={active}
                onClick={() => chooseFolder(id)}
                className={`min-h-11 shrink-0 px-2 py-2 text-sm font-medium whitespace-nowrap cursor-pointer border-b-2 transition-colors ${active ? 'border-[#3390EC] text-[#6AB3F3]' : 'border-transparent text-[#8B9BAB] hover:text-white'}`}>
                {name}
                {countFor(id) > 0 && <span aria-label={`${countFor(id)} unread`} className="ml-1.5 inline-flex min-w-[18px] h-[18px] px-1 rounded-full bg-[#3E546A] text-white text-[11px] font-semibold items-center justify-center align-middle">{countFor(id) > 99 ? '99+' : countFor(id)}</span>}
              </button>
            );
          })}
        </div>

        <nav className="flex-1 overflow-y-auto overscroll-contain pb-20" aria-label="Chats">
          {!searching && folder === 'contacts' && (
            <button type="button" onClick={() => setNewChatOpen(true)}
              className="w-full flex items-center gap-2.5 px-2.5 py-[7px] hover:bg-[#202B36] cursor-pointer text-left">
              <span className="w-[46px] h-[46px] rounded-full shrink-0 flex items-center justify-center bg-[#3390EC] text-white">
                <UserPlus className="w-5 h-5" />
              </span>
              <span className="flex-1 min-w-0">
                <b className="block text-[15px] font-semibold leading-5">Add person</b>
                <span className="block truncate text-sm leading-5 text-[#8B9BAB]">Find someone by username and start a chat</span>
              </span>
            </button>
          )}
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
                {archivedUnread > 0 && (
                  <span aria-label={`${archivedUnread} unread in archived chats`} className="shrink-0 min-w-[22px] h-[22px] px-1.5 rounded-full text-xs font-semibold flex items-center justify-center bg-[#3E546A] text-white">{archivedUnread > 99 ? '99+' : archivedUnread}</span>
                )}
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
          {!loading && discover.length > 0 && (<><p className="px-4 pt-4 pb-1 text-xs font-semibold uppercase tracking-wide text-[#8B9BAB]">Discover</p>{discover.map(row)}</>)}
          {!loading && visible.length === 0 && discover.length === 0 && (
            <div className="px-6 py-10 text-center">
              <p className="text-[15px] font-medium">{searching ? 'No results found' : folder.startsWith('custom:') ? 'This folder is empty' : folderEmptyState(folder as Folder).title}</p>
              <p className="mt-1 text-sm text-[#8B9BAB]">{usersSearchError ? 'People search failed — check your connection and try again.' : searching ? 'Try another name.' : folder.startsWith('custom:') ? 'Long-press a chat and choose Move to folder.' : folderEmptyState(folder as Folder).hint}</p>
              {!searching && folderEmptyState(folder as Folder).action === 'group' && <button type="button" onClick={() => setCreating('group')} className="mt-4 rounded-full bg-[#3390EC] hover:brightness-95 px-5 py-2.5 text-sm font-medium text-white cursor-pointer">New group</button>}
              {!searching && folderEmptyState(folder as Folder).action === 'channel' && <button type="button" onClick={() => setCreating('channel')} className="mt-4 rounded-full bg-[#3390EC] hover:brightness-95 px-5 py-2.5 text-sm font-medium text-white cursor-pointer">New channel</button>}
              {!searching && folderEmptyState(folder as Folder).action === 'person' && <button type="button" onClick={() => setNewChatOpen(true)} className="mt-4 rounded-full bg-[#3390EC] hover:brightness-95 px-5 py-2.5 text-sm font-medium text-white cursor-pointer">Add person</button>}
            </div>
          )}
        </nav>
        {error && <p className="px-4 text-sm text-red-400">{error}</p>}
        {creating && (
          <form onSubmit={make} className="p-3 border-t border-black/40">
            <div className="flex gap-2">
              <input autoFocus value={newName} maxLength={60} onChange={(e) => { setNewName(e.target.value); createRequestRef.current = ''; }}
                placeholder={creating === 'group' ? 'Group name' : 'Channel name'} aria-label={creating === 'group' ? 'Group name' : 'Channel name'}
                className="flex-1 min-w-0 bg-[#242F3D] rounded-full px-4 py-2.5 outline-none text-sm placeholder:text-[#8B9BAB]" />
              <button type="submit" disabled={createBusy} className="shrink-0 whitespace-nowrap bg-[#3390EC] hover:brightness-95 disabled:opacity-50 text-white font-medium text-sm rounded-full px-4 cursor-pointer">Create</button>
              <button type="button" onClick={() => { setCreating(null); setNewName(''); setNewPrivate(true); setPickedMembers([]); setMemberQuery(''); createRequestRef.current = ''; }} className="shrink-0 whitespace-nowrap text-[#8B9BAB] text-sm px-2 cursor-pointer">Cancel</button>
            </div>
            {creating === 'group' && (
              <div className="mt-2 px-1">
                <div className="flex items-center justify-between text-sm text-[#8B9BAB]">
                  <span>Add members (optional)</span>
                  {pickedMembers.length > 0 && <span>{pickedMembers.length} selected</span>}
                </div>
                {pickedMembers.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-1.5">
                    {pickedMembers.map((m) => (
                      <button key={m} type="button" onClick={() => togglePicked(m)} aria-label={`Remove ${m}`}
                        className="flex items-center gap-1 rounded-full bg-[#2B5278] px-2.5 py-1 text-xs text-white cursor-pointer">
                        {m} <X className="w-3 h-3" />
                      </button>
                    ))}
                  </div>
                )}
                <input value={memberQuery} onChange={(e) => setMemberQuery(e.target.value)}
                  placeholder="Search username to add" aria-label="Search username to add as member"
                  className="mt-1.5 w-full bg-[#242F3D] rounded-full px-4 py-2 outline-none text-sm placeholder:text-[#8B9BAB]" />
                {memberSearchError && <p role="alert" className="text-xs text-red-400 mt-1.5">Search failed — check your connection and try again.</p>}
                {memberResults.length > 0 && (
                  <div className="mt-1.5 max-h-40 overflow-y-auto rounded-xl bg-[#0E1621]/60 p-1">
                    {memberResults.map((u) => {
                      const picked = pickedMembers.some((x) => x.toLowerCase() === u.toLowerCase());
                      return (
                        <button key={u} type="button" onClick={() => togglePicked(u)} aria-pressed={picked}
                          className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-[#202B36] cursor-pointer text-left">
                          <span className="tc-avatar w-8 h-8 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold text-white" style={{ background: colorFor(u) }}>{initials(u)}</span>
                          <span className="flex-1 truncate text-sm">{u}</span>
                          {picked && <Check className="w-4 h-4 text-[#6AB3F3] shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            {creating === 'group' && (
              <label className="flex items-center gap-2 text-sm text-[#8B9BAB] mt-2 px-1 cursor-pointer">
                <input type="checkbox" checked={newPrivate} onChange={(e) => setNewPrivate(e.target.checked)} />
                Private group — invite link only, hidden from others
              </label>
            )}
          </form>
        )}
        {!creating && (
          <button type="button" aria-label="New chat" title="New chat" onClick={() => setNewChatOpen(true)}
            style={{ bottom: 'max(16px, env(safe-area-inset-bottom, 0px))', right: 'max(16px, env(safe-area-inset-right, 0px))' }}
            className="absolute z-20 w-14 h-14 rounded-full bg-[#3390EC] hover:brightness-95 text-white flex items-center justify-center shadow-lg cursor-pointer">
            <Pencil className="w-5 h-5" />
          </button>
        )}
      </aside>
      {rowMenu && (
        <button type="button" aria-label="Close chat options" onClick={() => setRowMenu(null)}
          className="fixed inset-0 z-[60] bg-black/45 sm:hidden cursor-pointer" />
      )}

      {/* Hamburger drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex">
          <div ref={drawerTrapRef} tabIndex={-1} data-autofocus role="dialog" aria-modal="true" aria-label="Menu"
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setDrawerOpen(false); setEmojiPickerOpen(false); } }}
            className="w-[300px] max-w-[88vw] h-[var(--app-height,100dvh)] bg-[#17212B] flex flex-col shadow-2xl overflow-y-auto overscroll-contain tc-safe-bottom" style={{ paddingLeft: 'env(safe-area-inset-left, 0px)' }}>
            <div className="px-5 pb-4" style={{ paddingTop: 'max(24px, env(safe-area-inset-top, 0px))' }}>
              <button type="button" onClick={addStory} title="My story" className="cursor-pointer">
                <span className="tc-avatar w-[54px] h-[54px] rounded-full flex items-center justify-center font-semibold text-lg text-white"
                  style={{ background: colorFor(username) }}>
                  {initials(username)}
                </span>
              </button>
              <div className="mt-3 flex items-center gap-2">
                <span className="text-[16px] font-semibold truncate">{username}</span>
                {emojiStatus && <span>{emojiStatus}</span>}
              </div>
              <button type="button" className="text-sm text-[#6AB3F3] hover:underline cursor-pointer mt-0.5"
                onClick={() => setEmojiPickerOpen((v) => !v)}>
                Set Emoji Status
              </button>
              {emojiPickerOpen && (
                <div className="mt-2 p-2 rounded-xl bg-[#242F3D] flex flex-wrap gap-1.5 items-center">
                  {['😀', '🔥', '💻', '🎮', '🎧', '✈️', '☕', '💤', '🚀'].map((em) => (
                    <button key={em} type="button" aria-label={`Set emoji status ${em}`} onClick={() => { applyEmojiStatus(em); setEmojiPickerOpen(false); }}
                      className="w-11 h-11 rounded-lg hover:bg-white/10 flex items-center justify-center cursor-pointer text-lg">{em}</button>
                  ))}
                  {emojiStatus && (
                    <button type="button" onClick={() => { applyEmojiStatus(''); setEmojiPickerOpen(false); }}
                      className="min-h-11 text-sm text-rose-400 px-3 py-2 rounded-full hover:bg-white/10 cursor-pointer ml-auto">Clear</button>
                  )}
                </div>
              )}
              {stories.length > 0 && (
                <div className="flex gap-2 mt-3 overflow-x-auto">
                  {stories.map((st) => (
                    <button key={st.id} type="button" onClick={() => {
                        setStoryView(st); setStoryPhotoError(false);
                        if (st.hasPhoto && !st.photo) {
                          getStory(st.id).then((full) => {
                            if (full) setStoryView((cur) => (cur && cur.id === full.id ? full : cur));
                            else if (storyViewIdRef.current === st.id) setStoryPhotoError(true);
                          }).catch(() => { if (storyViewIdRef.current === st.id) setStoryPhotoError(true); });
                        }
                      }} className="shrink-0 text-center cursor-pointer" title={st.username}>
                      <span className="tc-avatar w-11 h-11 rounded-full border-2 border-[#3390EC] bg-[#242F3D] text-white flex items-center justify-center text-xs font-bold overflow-hidden">
                        {initials(st.username)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="py-1.5">
              {drawerItem(<CircleUserRound className="w-[22px] h-[22px]" />, 'My Profile', () => { setDrawerOpen(false); setProfileOpen(true); getProfile().then(setMyProfile).catch(() => setError('Profile could not load — try again.')); })}
              {drawerItem(<Pencil className="w-[22px] h-[22px]" />, 'New Chat', () => { setDrawerOpen(false); setNewChatOpen(true); })}
              {drawerItem(<Users className="w-[22px] h-[22px]" />, 'New Group', () => { setCreating('group'); setDrawerOpen(false); })}
              {drawerItem(<Megaphone className="w-[22px] h-[22px]" />, 'New Channel', () => { setCreating('channel'); setDrawerOpen(false); })}
              {drawerItem(<Contact className="w-[22px] h-[22px]" />, 'Contacts', () => { chooseFolder('contacts'); setDrawerOpen(false); })}
              {drawerItem(<Bookmark className="w-[22px] h-[22px]" />, 'Saved Messages', () => { setDrawerOpen(false); onOpenSaved(); })}
              {drawerItem(<Settings className="w-[22px] h-[22px]" />, 'Settings', () => { setSettingsOpen(true); setDrawerOpen(false); })}
              {drawerItem(<Info className="w-[22px] h-[22px]" />, 'Help & About', () => { setInfoSection('menu'); setDrawerOpen(false); })}
              <button
                type="button"
                role="switch"
                aria-checked={night}
                onClick={toggleNight}
                className="w-full flex items-center gap-4 px-5 py-2.5 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left"
              >
                <span className="text-[#8B9BAB]"><Moon className="w-[22px] h-[22px]" /></span>
                <span className="flex-1">Dark Mode</span>
                <span className={`w-10 h-[22px] rounded-full p-[3px] transition-colors ${night ? 'bg-[#3390EC]' : 'bg-[#3E546A]'}`}>
                  <span className={`block w-4 h-4 rounded-full bg-white transition-transform ${night ? 'translate-x-[18px]' : ''}`} />
                </span>
              </button>
            </div>
            <div className="mt-auto px-5 py-4 flex items-center justify-between text-[13px] text-[#8B9BAB] border-t border-black/30">
              <div className="leading-tight">
                <div className="font-semibold text-[#8B9BAB]">VoidChat</div>
                <button type="button" onClick={() => { setInfoSection('updates'); setDrawerOpen(false); }}
                  className="min-h-11 text-xs text-[#8B9BAB] hover:underline cursor-pointer text-left">Version {APP_VERSION} – About</button>
              </div>
              <button type="button" onClick={() => { void logout().finally(() => window.location.reload()); }}
                className="min-h-11 px-2 text-rose-400 hover:underline cursor-pointer text-sm">Log Out</button>
            </div>
          </div>
          <button type="button" aria-label="Close menu" className="flex-1 bg-black/50 cursor-pointer" onClick={() => setDrawerOpen(false)} />
        </div>
      )}

      {storyView && (
        <div className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center tc-modal-backdrop" onClick={() => setStoryView(null)}>
          <div ref={storyTrapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`Story by ${storyView.username}`} className="tc-modal-panel w-full max-w-sm aspect-[9/16] bg-[#17212B] rounded-2xl p-5 flex flex-col text-white overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="text-sm font-semibold">{storyView.username} <span className="text-[#8B9BAB] font-normal">{new Date(storyView.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span></div>
            {storyView.photo
              ? <img src={storyView.photo} alt="" loading="lazy" className="mt-4 rounded-xl object-cover flex-1 min-h-0" />
              : storyView.hasPhoto && <p role={storyPhotoError ? 'alert' : undefined} className="mt-4 text-sm text-[#8B9BAB]">{storyPhotoError ? 'Photo could not load — close and try again.' : 'Loading photo…'}</p>}
            <p className="m-auto text-2xl text-center whitespace-pre-wrap">{storyView.text}</p>
            <button type="button" onClick={() => setStoryView(null)} className="bg-[#3390EC] rounded-full py-2 cursor-pointer">Close</button>
          </div>
        </div>
      )}
      {profileOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center tc-modal-backdrop" onClick={() => setProfileOpen(false)}>
          <div ref={profileTrapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="My profile" className="tc-modal-panel bg-[#17212B] text-white rounded-2xl w-full max-w-sm overflow-y-auto overscroll-contain shadow-2xl border border-black/40" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 pt-4 pb-2">
              <h2 className="font-semibold text-base">Info</h2>
              <button type="button" aria-label="Close profile" onClick={() => setProfileOpen(false)} className="w-11 h-11 grid place-items-center rounded-full text-[#8B9BAB] hover:text-white hover:bg-[#202B36] cursor-pointer shrink-0"><svg width="18" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
            </div>
            <div className="px-5 pb-5 flex flex-col items-center text-center">
              {myProfile?.photo ? (
                <img src={myProfile.photo} alt="" loading="lazy" className="w-20 h-20 rounded-full object-cover" />
              ) : (
                <div className="tc-avatar w-20 h-20 rounded-full flex items-center justify-center text-2xl font-bold text-white"
                  style={{ background: colorFor(username) }}>
                  {initials(username)}
                </div>
              )}
              <div className="mt-3 text-lg font-semibold">{myProfile?.displayName || username}</div>
              <div className="text-xs text-[#6AB3F3]">@{username.toLowerCase()}</div>
              <div className="grid grid-cols-3 gap-2 w-full mt-4">
                <button type="button" onClick={() => { setProfileOpen(false); setSettingsOpen(true); }}
                  className="bg-[#242F3D] hover:bg-[#202B36] rounded-xl py-2.5 flex flex-col items-center gap-1 text-xs cursor-pointer">
                  <Camera className="w-4 h-4 text-[#8B9BAB]" /><span>Set Photo</span>
                </button>
                <button type="button" onClick={() => { setProfileOpen(false); addStory(); }}
                  className="bg-[#242F3D] hover:bg-[#202B36] rounded-xl py-2.5 flex flex-col items-center gap-1 text-xs cursor-pointer">
                  <Plus className="w-4 h-4 text-[#8B9BAB]" /><span>Add Story</span>
                </button>
                <button type="button" onClick={() => { setProfileOpen(false); setSettingsOpen(true); }}
                  className="bg-[#242F3D] hover:bg-[#202B36] rounded-xl py-2.5 flex flex-col items-center gap-1 text-xs cursor-pointer">
                  <Pencil className="w-4 h-4 text-[#8B9BAB]" /><span>Edit Info</span>
                </button>
              </div>
              <div className="w-full text-left mt-4 pt-3 border-t border-black/30 space-y-3 text-sm">
                <div>
                  <div className="text-[#6AB3F3]">@{username.toLowerCase()}</div>
                  <div className="text-xs text-[#8B9BAB]">Username</div>
                </div>
                <div>
                  <div className="text-white">{myProfile?.bio || 'No bio yet'}</div>
                  <div className="text-xs text-[#8B9BAB]">Bio</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      {storyComposeOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center tc-modal-backdrop" onClick={() => setStoryComposeOpen(false)}>
          <div ref={storyComposeTrapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="New story"
            className="tc-modal-panel bg-[#17212B] text-white rounded-2xl w-full max-w-sm p-5 overflow-y-auto overscroll-contain shadow-2xl border border-black/40" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-base">Add Story</h2>
              <button type="button" aria-label="Close add story" onClick={() => setStoryComposeOpen(false)} className="w-11 h-11 grid place-items-center rounded-full text-[#8B9BAB] hover:text-white hover:bg-[#202B36] cursor-pointer shrink-0"><svg width="18" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
            </div>
            <form onSubmit={submitStory} className="space-y-3">
              {storyError && <p role="alert" className="text-sm text-red-400">{storyError}</p>}
              <textarea
                autoFocus
                rows={4}
                maxLength={200}
                value={storyText}
                onChange={(e) => setStoryText(e.target.value)}
                placeholder="Share a 24h text update (max 200 characters)..."
                aria-label="Story text"
                className="w-full bg-[#242F3D] rounded-xl px-3 py-2.5 text-sm text-white placeholder-[#8B9BAB] outline-none resize-none"
              />
              <div className="flex items-center justify-between text-xs text-[#8B9BAB]">
                <span>Visible for 24 hours</span>
                <span>{storyText.trim().length}/200</span>
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setStoryComposeOpen(false)} className="px-4 py-2 rounded-xl bg-[#242F3D] hover:bg-[#202B36] text-sm cursor-pointer">Cancel</button>
                <button type="submit" disabled={!storyText.trim() || storyBusy} className="px-4 py-2 rounded-xl bg-[#3390EC] hover:brightness-95 disabled:opacity-50 text-sm font-medium text-white cursor-pointer">
                  {storyBusy ? 'Posting…' : 'Post story'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {newChatOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center tc-modal-backdrop" onClick={() => setNewChatOpen(false)}>
          <div ref={newChatTrapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="New chat"
            className="tc-modal-panel bg-[#17212B] text-white rounded-2xl w-full max-w-sm p-5 overflow-y-auto overscroll-contain shadow-2xl border border-black/40" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-base">New Chat</h2>
              <button type="button" aria-label="Close new chat" onClick={() => setNewChatOpen(false)} className="w-11 h-11 grid place-items-center rounded-full text-[#8B9BAB] hover:text-white hover:bg-[#202B36] cursor-pointer shrink-0"><svg width="18" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
            </div>
            <label className="flex items-center gap-2.5 bg-[#242F3D] rounded-full px-4 min-h-11 ring-1 ring-transparent focus-within:ring-[#3390EC]">
              <Search className="w-4 h-4 text-[#8B9BAB] shrink-0" />
              <input autoFocus value={personQuery} onChange={(e) => setPersonQuery(e.target.value)}
                placeholder="Search by username" aria-label="Search by username"
                className="bg-transparent outline-none text-sm w-full placeholder:text-[#8B9BAB]" />
            </label>
            <div className="mt-2 max-h-64 overflow-y-auto">
              {personResults.map((u) => {
                const isBlocked = blockedUsers.some((b) => b.toLowerCase() === u.toLowerCase());
                return (
                  <button key={u} type="button" onClick={() => startChat(u)}
                    className="w-full flex items-center gap-2.5 px-2 py-2 rounded-xl hover:bg-[#202B36] cursor-pointer text-left">
                    <span className="tc-avatar w-10 h-10 rounded-full shrink-0 flex items-center justify-center text-sm font-semibold text-white" style={{ background: colorFor(u) }}>{initials(u)}</span>
                    <span className="flex-1 min-w-0">
                      <b className="block truncate text-[15px] font-semibold leading-5">{u}</b>
                      <span className="block truncate text-sm leading-5 text-[#8B9BAB]">{isBlocked ? 'Blocked' : 'Select to chat'}</span>
                    </span>
                  </button>
                );
              })}
              {personSearchError ? (
                <p role="alert" className="px-2 py-3 text-sm text-red-400">Search failed — check your connection and try again.</p>
              ) : personQuery.trim() && personResults.length === 0 && (
                <p className="px-2 py-3 text-sm text-[#8B9BAB]">No person found with that username.</p>
              )}
              {!personQuery.trim() && (
                <p className="px-2 py-3 text-sm text-[#8B9BAB]">Type a username to find a person.</p>
              )}
            </div>
          </div>
        </div>
      )}
      <ConfirmationModal
        isOpen={deleteTarget !== null}
        title={deleteTarget ? `Delete ${deleteTarget.name}?` : 'Delete chat?'}
        description={deleteTarget?.kind === 'personal'
          ? 'This removes the chat from your list on all your devices. The other person keeps their copy and the history is not wiped — searching them again brings the chat back.'
          : 'This removes the chat from your list on this device only. Nobody else loses anything, and search can find and reopen it.'}
        confirmLabel="Delete"
        onConfirm={() => { if (deleteTarget) runDeleteChat(deleteTarget); }}
        onClose={() => setDeleteTarget(null)}
      />
      {settingsOpen && <SettingsPanel initialSection={settingsSection} onClose={() => { setSettingsOpen(false); setSettingsSection(undefined); getProfile().then(setRecoveryProfile).catch(() => {}); }} />}
      {infoSection && <InfoPanel section={infoSection} onSection={setInfoSection} onClose={() => setInfoSection(null)} />}
      {!embedded && (
        <main className="hidden sm:flex flex-1 items-center justify-center bg-[#0E1621]">
          <p className="bg-[#182533] text-white text-sm px-4 py-1.5 rounded-full">Select a chat to start messaging</p>
        </main>
      )}
    </div>
  );
};
