/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import { LandingPage } from './client/pages/LandingPage.tsx';
import { JoinRoomPage } from './client/pages/JoinRoomPage.tsx';
import { ChatRoomPage } from './client/pages/ChatRoomPage.tsx';
import { AuthPage } from './client/pages/AuthPage.tsx';
import { normalizeRoomCode, isValidRoomCode } from './utils/room-code.ts';
import { openPersonal, openGroup, ChatGroup, openChannel, ChatChannel, openSavedMessages, groupByInvite, getProfile, ApiError } from './services/api.ts';
import { ToastProvider } from './client/components/Toast.tsx';
import { consumeLayerPop, goBackOverLayers } from './hooks/useBackClose.ts';
import { safeGet, safeRemove, safeSet, purgeUserStorage } from './utils/storage.ts';

type AppView = 'landing' | 'join' | 'chat';

export default function App() {
  const [view, setView] = useState<AppView>('landing');
  const [roomCode, setRoomCode] = useState<string>('');
  const [displayName, setDisplayName] = useState<string>(() => safeGet('local', 'voidchat-user') || '');
  const [authed, setAuthed] = useState<boolean>(() => Boolean(safeGet('local', 'voidchat-user')));
  const [participantId, setParticipantId] = useState<string>('');
  const newParticipantId = () => {
    // Fresh per account: the previous account's id in the same tab made
    // its messages/reactions look like the new account's own.
    const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    setParticipantId(id);
  };
  const [chatKind, setChatKind] = useState<'chat' | 'channel' | 'saved'>('chat');
  const [chatTitle, setChatTitle] = useState<string>('');
  const [chatSubtitle, setChatSubtitle] = useState<string>('');
  // Chat-list entry key (personal:<user>/group:<id>/channel:<id>/saved)
  // so the opened chat can record its device-local inbox preview.
  const [previewKey, setPreviewKey] = useState('');
  const [storedChat, setStoredChat] = useState<boolean>(false);
  const [openError, setOpenError] = useState<string>('');
  const [switchingTitle, setSwitchingTitle] = useState<string>('');
  const [openingKey, setOpeningKey] = useState<string>('');
  // Browser-back support: opening a chat pushes one history entry (same
  // URL, state only — room code never leaks into the address bar), so
  // mobile back returns to the chat list instead of leaving the app.
  const viewRef = useRef<AppView>('landing');
  const pushedRef = useRef(false);
  const openSeqRef = useRef(0);
  const setViewBoth = (v: AppView) => { viewRef.current = v; setView(v); };
  const pushChatEntry = () => {
    if (pushedRef.current) return;
    try { window.history.pushState({ voidchat: 'chat' }, '', window.location.href); pushedRef.current = true; } catch { /* history unavailable */ }
  };

  // Opening a chat hits the server (personal/group/channel/saved init);
  // a 503/network failure must surface, never die as a silent click.
  // Monotonic sequence prevents slower earlier openings from overriding
  // a newer chat selection or leaving stale "Connecting..." content.
  const tryOpen = async (label: string, key: string, open: (isCurrent: () => boolean) => Promise<void>) => {
    const seq = ++openSeqRef.current;
    const isCurrent = () => seq === openSeqRef.current;
    setOpenError('');
    setOpeningKey(key);
    setSwitchingTitle(label);
    const clearedExisting = viewRef.current === 'chat';
    if (clearedExisting) {
      setRoomCode('');
    }
    try {
      await open(isCurrent);
    } catch (err) {
      if (!isCurrent()) return;
      const detail = err instanceof ApiError && err.message ? ` (${err.message})` : '';
      setOpenError(`Could not open ${label}. Please try again.${detail}`);
      setSwitchingTitle('');
      setOpeningKey('');
      if (clearedExisting) { setPreviewKey(''); setViewBoth('landing'); }
    } finally {
      if (isCurrent()) {
        setSwitchingTitle('');
        setOpeningKey('');
      }
    }
  };

  // Keyboard-safe app height: visualViewport shrinks when the mobile
  // software keyboard opens (100dvh does not on iOS), so the composer
  // rides above the keyboard instead of hiding behind it.
  useEffect(() => {
    const apply = () => {
      const height = window.visualViewport?.height || window.innerHeight;
      if (height > 0) document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
    };
    apply();
    window.visualViewport?.addEventListener('resize', apply);
    window.visualViewport?.addEventListener('scroll', apply);
    window.addEventListener('resize', apply);
    window.addEventListener('orientationchange', apply);
    return () => {
      window.visualViewport?.removeEventListener('resize', apply);
      window.visualViewport?.removeEventListener('scroll', apply);
      window.removeEventListener('resize', apply);
      window.removeEventListener('orientationchange', apply);
    };
  }, []);

  useEffect(() => {
    if (safeGet('local', 'voidchat-user')) {
      getProfile().catch((err) => {
        // Only a real 401 means the session is gone; a network blip or
        // server error must not log the user out.
        if (err instanceof ApiError && err.status === 401) {
          // Session expiry is an exit path too: purge drafts/scheduled/
          // mute/invite so nothing leaks to the next account here.
          purgeUserStorage();
          newParticipantId();
          setAuthed(false);
        }
      });
    }
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = safeGet('local', 'voidchat-theme') || 'dark';
    const accent = safeGet('local', 'voidchat-accent');
    // Stored accent is a choice key; index.css maps it to --accent/--accent-solid.
    if (accent) document.documentElement.dataset.accent = accent;
  }, []);

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      // Modal layers own their pops; only a back past every layer
      // means leave the chat.
      if (consumeLayerPop(e)) return;
      pushedRef.current = false;
      if (viewRef.current !== 'landing') {
        // Back from a chat/join screen = back to the chat list. The
        // ChatRoomPage unmount cleanup closes its socket.
        openSeqRef.current += 1;
        setSwitchingTitle('');
        setOpeningKey('');
        setRoomCode('');
        setPreviewKey('');
        setViewBoth('landing');
        if (window.location.search || window.location.hash) {
          window.history.replaceState(null, '', window.location.pathname);
        }
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Generate ephemeral participant ID for this browser tab
  useEffect(() => {
    let id = '';
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      id = crypto.randomUUID();
    } else {
      const arr = new Uint8Array(16);
      crypto.getRandomValues(arr);
      id = Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    setParticipantId(id);

    // Check URL parameters for direct room code joining (e.g., /?room=K7M4PX, #join=K7M4PX, #K7M4PX, or /K7M4PX)
    const searchParams = new URLSearchParams(window.location.search);
    const pathParts = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/');
    const pathCandidate = pathParts.length === 1 && pathParts[0] ? pathParts[0] : (pathParts[0] === 'room' ? pathParts[1] : '');

    let urlRoom = searchParams.get('room') || searchParams.get('join') || '';
    const hash = window.location.hash.replace(/^#/, '');
    if (!urlRoom && hash) {
      if (hash.includes('=')) {
        const hashParams = new URLSearchParams(hash);
        urlRoom = hashParams.get('join') || hashParams.get('room') || '';
      } else {
        urlRoom = hash;
      }
    }
    if (!urlRoom && pathCandidate) {
      urlRoom = pathCandidate;
    }

    const invite = searchParams.get('invite') || safeGet('session', 'voidchat-pending-invite') || '';
    if (invite) {
      // Keep the invite across the login screen; resolve it once authed.
      safeSet('session', 'voidchat-pending-invite', invite);
      if (safeGet('local', 'voidchat-user')) {
        groupByInvite(invite).then(async (g) => {
          const name = safeGet('local', 'voidchat-user') || '';
          const code = await openGroup(g, name);
          safeRemove('session', 'voidchat-pending-invite');
          setRoomCode(code); setChatKind('chat'); setStoredChat(true); setChatTitle(g.name); setChatSubtitle(`${g.memberCount ?? g.members.length} member${(g.memberCount ?? g.members.length) === 1 ? '' : 's'}`); setPreviewKey(`group:${g.id}`); pushChatEntry(); setViewBoth('chat');
        }).catch(() => setOpenError('Could not open the invited group. Please try again.'));
      }
      return; // invite wins over a room code in the same URL
    }
    if (urlRoom) {
      const normalized = normalizeRoomCode(urlRoom);
      if (isValidRoomCode(normalized)) {
        setRoomCode(normalized);
        pushChatEntry();
        setViewBoth('join');
      }
    }
  }, []);

  const handleEnterRoom = (code: string, name: string, kind: 'chat' | 'channel' | 'saved' = 'chat', title = '', subtitle = '', stored = false, entryKey = '') => {
    setStoredChat(stored);
    setRoomCode(code);
    setDisplayName(name);
    setChatKind(kind);
    setChatTitle(title);
    setChatSubtitle(subtitle);
    setPreviewKey(entryKey);
    // One entry per chat session: switching chats on desktop (sidebar
    // stays visible) must not stack duplicate back entries.
    pushChatEntry();
    setViewBoth('chat');
  };

  const handleLeaveRoom = () => {
    openSeqRef.current += 1;
    setSwitchingTitle('');
    setOpeningKey('');
    setViewBoth('landing');
    setRoomCode('');
    setPreviewKey('');
    // Clear room from URL hash/query
    if (window.location.search || window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname);
    }
    // Consume the entry we pushed (plus any open modal layer entries)
    // so the next back press is not a dead no-op and this consume
    // cannot exit the app.
    const extra = pushedRef.current ? 1 : 0;
    pushedRef.current = false;
    goBackOverLayers(extra);
  };

  if (!authed) {
    return (
      <ToastProvider>
        <AuthPage onAuth={(name) => {
          // OAuth consent (v1.2.84): login was a detour from
          // /oauth/authorize — go straight back to approve/deny.
          // Only same-origin authorize paths are honoured.
          const oauthReturn = new URLSearchParams(window.location.search).get('oauth_return') || '';
          if (oauthReturn.startsWith('/oauth/authorize?')) {
            window.location.assign(oauthReturn);
            return;
          }
          newParticipantId();
          setDisplayName(name); setAuthed(true);
          const invite = safeGet('session', 'voidchat-pending-invite');
          if (invite) {
            groupByInvite(invite).then(async (g) => {
              const code = await openGroup(g, name);
              safeRemove('session', 'voidchat-pending-invite');
              setRoomCode(code); setChatKind('chat'); setStoredChat(true); setChatTitle(g.name); setChatSubtitle(`${g.memberCount ?? g.members.length} member${(g.memberCount ?? g.members.length) === 1 ? '' : 's'}`); pushChatEntry(); setViewBoth('chat');
            }).catch(() => setOpenError('Could not open the invited group. Please try again.'));
          }
        }} />
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
    <div className="h-[var(--app-height,100dvh)] w-full max-w-full flex overflow-hidden bg-[#0E1621] text-[#FFFFFF] font-sans antialiased">
      {openError && (
        <div role="alert" className="fixed top-3 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-3 px-4 py-2 rounded-lg bg-[#3B1D1D]/95 border border-red-500/40 shadow-xl text-sm text-[#FFFFFF] max-w-[92vw]">
          <span>{openError}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setOpenError('')} className="shrink-0 text-[#E8A0A0] hover:text-white"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>
      )}
      {/* Persistent Telegram Desktop Left Sidebar (Folder Rail + Chat List) */}
      <div className={`${view === 'landing' ? 'flex w-full' : 'hidden'} lg:flex lg:w-[380px] xl:w-[420px] shrink-0 h-full border-r border-black/50`}>
        <LandingPage
          username={displayName}
          embedded
          activeRoomCode={roomCode}
          activeKey={previewKey}
          openingKey={openingKey}
          onOpenPersonal={(other) => tryOpen(other, `personal:${other.toLowerCase()}`, async (isCurrent) => { const code = await openPersonal(displayName, other); if (isCurrent()) handleEnterRoom(code, displayName, 'chat', other, '', true, `personal:${other.toLowerCase()}`); })}
          onOpenGroup={(group: ChatGroup) => tryOpen(group.name, `group:${group.id}`, async (isCurrent) => { const code = await openGroup(group, displayName); if (isCurrent()) handleEnterRoom(code, displayName, 'chat', group.name, `${group.memberCount ?? group.members.length} member${(group.memberCount ?? group.members.length) === 1 ? '' : 's'}`, true, `group:${group.id}`); })}
          onOpenChannel={(channel: ChatChannel) => tryOpen(channel.name, `channel:${channel.id}`, async (isCurrent) => { const code = await openChannel(channel, displayName); if (isCurrent()) handleEnterRoom(code, displayName, 'channel', channel.name, `${channel.subscriberCount ?? channel.subscribers.length} subscriber${(channel.subscriberCount ?? channel.subscribers.length) === 1 ? '' : 's'}`, true, `channel:${channel.id}`); })}
          onOpenSaved={() => tryOpen('Saved Messages', 'saved', async (isCurrent) => { const code = await openSavedMessages(displayName); if (isCurrent()) handleEnterRoom(code, displayName, 'saved', 'Saved Messages', 'cloud storage', true, 'saved'); })}
        />
      </div>

      {/* Right Active Chat Pane / Empty State */}
      <div className={`${view === 'landing' && !switchingTitle ? 'hidden lg:flex' : 'flex'} flex-1 min-w-0 h-full relative tg-wallpaper flex-col`}>
        {view === 'join' && (
          <JoinRoomPage
            initialRoomCode={roomCode}
            onBack={handleLeaveRoom}
            onJoinRoom={handleEnterRoom}
          />
        )}

        {view === 'chat' && roomCode && (
          <ChatRoomPage
            key={roomCode}
            roomCode={roomCode}
            participantId={participantId}
            displayName={displayName || 'Anonymous'}
            onLeave={handleLeaveRoom}
            embedded
            chatKind={chatKind}
            chatTitle={chatTitle || undefined}
            chatSubtitle={chatSubtitle || undefined}
            storedChat={storedChat}
            previewKey={previewKey || undefined}
          />
        )}

        {switchingTitle && !roomCode && (
          <div className="flex-1 flex items-center justify-center p-6 select-none" role="status" aria-live="polite">
            <div className="px-4 py-2 rounded-full bg-[#17212B]/90 border border-black/30 text-sm text-[#8B9BAB] shadow-lg backdrop-blur-sm">
              Opening {switchingTitle}…
            </div>
          </div>
        )}

        {view === 'landing' && !switchingTitle && (
          <div className="hidden lg:flex flex-1 items-center justify-center p-6 select-none">
            <div className="px-4 py-1.5 rounded-full bg-[#17212B]/85 border border-black/30 text-sm text-[#8B9BAB] shadow-lg backdrop-blur-sm">
              Select a chat to start messaging
            </div>
          </div>
        )}
      </div>
    </div>
    </ToastProvider>
  );
}
