/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { LandingPage } from './client/pages/LandingPage.tsx';
import { JoinRoomPage } from './client/pages/JoinRoomPage.tsx';
import { ChatRoomPage } from './client/pages/ChatRoomPage.tsx';
import { AuthPage } from './client/pages/AuthPage.tsx';
import { normalizeRoomCode, isValidRoomCode } from './utils/room-code.ts';
import { openPersonal, openGroup, ChatGroup, openChannel, ChatChannel, openSavedMessages, groupByInvite } from './services/api.ts';

type AppView = 'landing' | 'join' | 'chat';

// Reserved path slugs that are app routes, never chat room codes.
const RESERVED_ROUTES = new Set(['login', 'signup']);
const routeFromPath = (): 'login' | 'signup' | null => {
  const slug = window.location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  return slug === 'login' || slug === 'signup' ? slug : null;
};

export default function App() {
  const [view, setView] = useState<AppView>('landing');
  const [roomCode, setRoomCode] = useState<string>('');
  const [displayName, setDisplayName] = useState<string>(() => localStorage.getItem('teamchat-user') || '');
  const [authed, setAuthed] = useState<boolean>(() => Boolean(localStorage.getItem('teamchat-token')));
  const [participantId, setParticipantId] = useState<string>('');
  const [chatKind, setChatKind] = useState<'chat' | 'channel' | 'saved'>('chat');
  const [chatTitle, setChatTitle] = useState<string>('');
  const [chatSubtitle, setChatSubtitle] = useState<string>('');
  const [authRoute, setAuthRoute] = useState<'login' | 'signup' | null>(() => routeFromPath());

  useEffect(() => {
    document.documentElement.dataset.theme = localStorage.getItem('teamchat-theme') || 'dark';
    const accent = localStorage.getItem('teamchat-accent');
    if (accent) { document.documentElement.dataset.accent = accent; document.documentElement.style.setProperty('--accent', accent); }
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
    if (!urlRoom && pathCandidate && !RESERVED_ROUTES.has(pathCandidate.toLowerCase())) {
      urlRoom = pathCandidate;
    }

    const invite = searchParams.get('invite');
    if (invite && localStorage.getItem('teamchat-token')) {
      groupByInvite(invite).then(async (g) => {
        const name = localStorage.getItem('teamchat-user') || '';
        const code = await openGroup(g, name);
        setRoomCode(code); setChatKind('chat'); setChatTitle(g.name); setChatSubtitle(`${g.members.length} members`); setView('chat');
      }).catch(() => undefined);
    }
    if (urlRoom) {
      const normalized = normalizeRoomCode(urlRoom);
      if (isValidRoomCode(normalized)) {
        setRoomCode(normalized);
        setView('join');
      }
    }
  }, []);

  const handleEnterRoom = (code: string, name: string, kind: 'chat' | 'channel' | 'saved' = 'chat', title = '', subtitle = '') => {
    setRoomCode(code);
    setDisplayName(name);
    setChatKind(kind);
    setChatTitle(title);
    setChatSubtitle(subtitle);
    setView('chat');
  };

  const handleLeaveRoom = () => {
    setView('landing');
    setRoomCode('');
    // Clear room from URL hash/query
    if (window.location.search || window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  };

  useEffect(() => {
    // /login and /signup are auth routes, not room slugs. Signed-in users
    // landing on them go straight to the chat list.
    if (authRoute && authed) {
      window.history.replaceState(null, '', '/');
      setAuthRoute(null);
    }
  }, [authRoute, authed]);

  if (!authed) {
    return <AuthPage initialMode={authRoute || 'login'} onAuth={(name) => {
      setDisplayName(name); setAuthed(true); setAuthRoute(null);
      window.history.replaceState(null, '', '/');
    }} />;
  }

  return (
    <div className="h-[100dvh] w-full flex overflow-hidden bg-[#0E1621] text-[#FFFFFF] font-sans antialiased">
      {/* Persistent Telegram Desktop Left Sidebar (Folder Rail + Chat List) */}
      <div className={`${view === 'landing' ? 'flex w-full' : 'hidden'} md:flex md:w-[400px] lg:w-[440px] shrink-0 h-full border-r border-black/50`}>
        <LandingPage
          username={displayName}
          embedded
          activeRoomCode={roomCode}
          onOpenPersonal={async (other) => { const code = await openPersonal(displayName, other); handleEnterRoom(code, displayName, 'chat', other, 'last seen recently'); }}
          onOpenGroup={async (group: ChatGroup) => { const code = await openGroup(group, displayName); handleEnterRoom(code, displayName, 'chat', group.name, `${group.members.length} members`); }}
          onOpenChannel={async (channel: ChatChannel) => { const code = await openChannel(channel, displayName); handleEnterRoom(code, displayName, 'channel', channel.name, `${channel.subscribers.length} subscribers`); }}
          onOpenSaved={async () => { const code = await openSavedMessages(displayName); handleEnterRoom(code, displayName, 'saved', 'Saved Messages', 'cloud storage'); }}
        />
      </div>

      {/* Right Active Chat Pane / Empty State */}
      <div className={`${view === 'landing' ? 'hidden md:flex' : 'flex'} flex-1 min-w-0 h-full relative tg-wallpaper flex-col`}>
        {view === 'join' && (
          <JoinRoomPage
            initialRoomCode={roomCode}
            onBack={() => setView('landing')}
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
          />
        )}

        {view === 'landing' && (
          <div className="hidden md:flex flex-1 items-center justify-center p-6 select-none">
            <div className="px-4 py-1.5 rounded-full bg-[#17212B]/85 border border-black/30 text-sm text-[#8B9BAB] shadow-lg backdrop-blur-sm">
              Select a chat to start messaging
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
