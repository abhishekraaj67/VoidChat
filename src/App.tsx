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

export default function App() {
  const [view, setView] = useState<AppView>('landing');
  const [roomCode, setRoomCode] = useState<string>('');
  const [displayName, setDisplayName] = useState<string>(() => localStorage.getItem('teamchat-user') || '');
  const [authed, setAuthed] = useState<boolean>(() => Boolean(localStorage.getItem('teamchat-token')));
  const [participantId, setParticipantId] = useState<string>('');
  const [chatKind, setChatKind] = useState<'chat' | 'channel' | 'saved'>('chat');
  const [chatTitle, setChatTitle] = useState<string>('');
  const [chatSubtitle, setChatSubtitle] = useState<string>('');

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
    if (!urlRoom && pathCandidate) {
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

  if (!authed) {
    return <AuthPage onAuth={(name) => { setDisplayName(name); setAuthed(true); }} />;
  }

  return (
    <div className="min-h-screen bg-[#0E1621] text-[#FFFFFF] font-sans antialiased">
      {view === 'landing' && (
        <LandingPage
          username={displayName}
          onOpenPersonal={async (other) => { const code = await openPersonal(displayName, other); handleEnterRoom(code, displayName, 'chat', other, 'last seen recently'); }}
          onOpenGroup={async (group: ChatGroup) => { const code = await openGroup(group, displayName); handleEnterRoom(code, displayName, 'chat', group.name, `${group.members.length} members`); }}
          onOpenChannel={async (channel: ChatChannel) => { const code = await openChannel(channel, displayName); handleEnterRoom(code, displayName, 'channel', channel.name, `${channel.subscribers.length} subscribers`); }}
          onOpenSaved={async () => { const code = await openSavedMessages(displayName); handleEnterRoom(code, displayName, 'saved', 'Saved Messages', 'cloud storage'); }}
        />
      )}


      {view === 'join' && (
        <JoinRoomPage
          initialRoomCode={roomCode}
          onBack={() => setView('landing')}
          onJoinRoom={handleEnterRoom}
        />
      )}

      {view === 'chat' && roomCode && (
        <ChatRoomPage
          roomCode={roomCode}
          participantId={participantId}
          displayName={displayName || 'Anonymous'}
          onLeave={handleLeaveRoom}
          chatKind={chatKind}
          chatTitle={chatTitle || undefined}
          chatSubtitle={chatSubtitle || undefined}
        />
      )}




    </div>
  );
}
