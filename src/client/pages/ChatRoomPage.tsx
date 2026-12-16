
import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { Header } from '../components/Header.tsx';
import { ChatArea } from '../components/ChatArea.tsx';
import { GroupInfoPanel } from '../components/GroupInfoPanel.tsx';
import { MessageInput } from '../components/MessageInput.tsx';
import { SearchBar } from '../components/SearchBar.tsx';
import { PinnedBar } from '../components/PinnedBar.tsx';
import { ViewOnceModal } from '../components/ViewOnceModal.tsx';
import { VoiceCallModal } from '../components/VoiceCallModal.tsx';
import { ToastProvider } from '../components/Toast.tsx';
import { ConfirmationModal } from '../components/ConfirmationModal.tsx';
import { useRoomSocket } from '../../hooks/useRoomSocket.ts';
import { useTabNotifications } from '../../hooks/useTabNotifications.ts';
import { ChatMessage, ReplyReference } from '../../types/protocol.ts';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { createPoll, listGroups, listChannels, listUsers, openPersonal, postStoredMessage } from '../../services/api.ts';

interface ChatRoomPageProps {
  roomCode: string;
  participantId: string;
  displayName: string;
  onLeave: () => void;
  /** Phase 2: channel / Saved Messages use stored posts. */
  chatKind?: 'chat' | 'channel' | 'saved';
  chatTitle?: string;
  chatSubtitle?: string;
  embedded?: boolean;
}

export const ChatRoomPage: React.FC<ChatRoomPageProps> = ({
  roomCode,
  participantId,
  displayName,
  onLeave,
  chatKind = 'chat',
  chatTitle,
  chatSubtitle,
  embedded = false,
}) => {
  const storedChat = chatKind === 'channel' || chatKind === 'saved';
  // Modal & Drawer State
  const [isLeaveConfirmOpen, setIsLeaveConfirmOpen] = useState(false);


  // Search State
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0);

  // Message Action State
  const [replyingTo, setReplyingTo] = useState<ReplyReference | null>(null);
  const [editingMessage, setEditingMessage] = useState<{ id: string; text: string } | null>(null);
  const [viewOnceData, setViewOnceData] = useState<{
    isOpen: boolean;
    imageUrl: string;
    senderName: string;
    messageId: string;
  } | null>(null);

  const [roomExpired, setRoomExpired] = useState(false);
  const handleExpired = useCallback(() => {
    setRoomExpired(true);
  }, []);

  const {
    status,
    roomMode,
    maxParticipants,
    participants,
    timeline,
    peerTyping,
    peerLastSeen,
    blockedParticipantIds,
    blockParticipant,
    unblockParticipant,
    errorBanner,
    expiresAt,
    crypto,
    isReadyToSend,
    missingKeyCount,
    otherParticipantCount,
    disappearingTtlMs,
    sendMessage,
    retrySendMessage,
    sendReaction,
    sendEdit,
    sendDelete,
    sendPin,
    sendViewOnceAck,
    setDisappearingTimer,
    sendTyping,
    leaveRoom,
    retryConnection,
    burnRoom,
    callState,
    remoteStream,
    isMuted,
    callDuration,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMute,
  } = useRoomSocket({
    roomCode,
    participantId,
    displayName,
    onExpired: handleExpired,
    storedChat,
  });

  const { notifyIncomingMessage, requestPermission } = useTabNotifications();

  // Watch for genuinely new incoming messages (not edits/deletes/replays,
  // and never from blocked participants) while the tab may be inactive.
  const seenIncomingIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const item of timeline) {
      if (item.kind !== 'message' || item.senderId === participantId) continue;
      if (seenIncomingIdsRef.current.has(item.id)) continue;
      seenIncomingIdsRef.current.add(item.id);
      if (!blockedParticipantIds.has(item.senderId) && !item.text?.startsWith('[[SILENT]]')) notifyIncomingMessage();
    }
  }, [timeline, participantId, blockedParticipantIds, notifyIncomingMessage]);

  // Ask for notification permission on the first user gesture in the room;
  // browsers ignore permission prompts without one.
  useEffect(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'default') return;
    const ask = () => {
      void requestPermission();
    };
    window.addEventListener('pointerdown', ask, { once: true });
    window.addEventListener('keydown', ask, { once: true });
    return () => {
      window.removeEventListener('pointerdown', ask);
      window.removeEventListener('keydown', ask);
    };
  }, [requestPermission]);

  // Filter out blocked participants from the active timeline
  const filteredTimeline = useMemo(() => {
    if (blockedParticipantIds.size === 0) return timeline;
    return timeline.filter((item) => {
      if (item.kind === 'message' && blockedParticipantIds.has(item.senderId)) {
        return false;
      }
      return true;
    });
  }, [timeline, blockedParticipantIds]);

  // Calculate search matches
  const searchMatches = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const query = searchQuery.trim().toLowerCase();
    return filteredTimeline
      .filter(
        (item): item is Extract<import('../../types/protocol.ts').TimelineItem, { kind: 'message' }> =>
          item.kind === 'message' && !item.isDeleted && Boolean(item.text?.toLowerCase().includes(query))
      )
      .map((m) => m.id);
  }, [filteredTimeline, searchQuery]);

  const totalMatches = searchMatches.length;
  const safeMatchIndex = totalMatches > 0 ? Math.min(currentMatchIndex, totalMatches - 1) : 0;
  const activeMatchMessageId = totalMatches > 0 ? searchMatches[safeMatchIndex] : null;

  const handleSearchQueryChange = (q: string) => {
    setSearchQuery(q);
    setCurrentMatchIndex(0);
  };

  const handleNextMatch = () => {
    if (totalMatches > 0) {
      setCurrentMatchIndex((prev) => (prev + 1) % totalMatches);
    }
  };

  const handlePrevMatch = () => {
    if (totalMatches > 0) {
      setCurrentMatchIndex((prev) => (prev - 1 + totalMatches) % totalMatches);
    }
  };

  // Pinned messages (from the filtered timeline so blocked senders' pinned
  // content never leaks into the pinned bar)
  const pinnedMessages = useMemo(() => {
    return filteredTimeline.filter(
      (item): item is Extract<import('../../types/protocol.ts').TimelineItem, { kind: 'message' }> => item.kind === 'message' && Boolean(item.isPinned) && !item.isDeleted
    );
  }, [filteredTimeline]);

  const handleJumpToMessage = (messageId: string) => {
    const el = document.getElementById(`msg-container-${messageId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('ring-2', 'ring-[#3390EC]/60');
      setTimeout(() => el.classList.remove('ring-2', 'ring-[#3390EC]/60'), 1500);
    }
  };

  const handleReply = (msg: ChatMessage) => {
    setReplyingTo({
      id: msg.id,
      messageId: msg.id,
      senderId: msg.senderId,
      senderName: msg.senderName,
      snippet: msg.text?.slice(0, 100),
      isFile: Boolean(msg.attachment),
      fileName: msg.attachment?.name,
      isViewOnce: msg.isViewOnce,
    });
    setEditingMessage(null);
  };

  const handleEdit = (msg: ChatMessage) => {
    setEditingMessage({
      id: msg.id,
      text: msg.text || '',
    });
    setReplyingTo(null);
  };

  const handleSaveEdit = (messageId: string, newText: string) => {
    sendEdit(messageId, newText);
    setEditingMessage(null);
  };

  // Phase 3: forward + poll
  const [groupInfoOpen, setGroupInfoOpen] = useState(false);
  const [forwardMsg, setForwardMsg] = useState<ChatMessage | null>(null);
  const [forwardTargets, setForwardTargets] = useState<Array<{ label: string; roomCode?: string; user?: string }>>([]);
  const handleForward = useCallback((msg: ChatMessage) => {
    setForwardMsg(msg);
    Promise.all([listGroups().catch(() => []), listChannels().catch(() => []), listUsers().catch(() => [])]).then(([gs, cs, us]) => {
      setForwardTargets([
        ...gs.map((g) => ({ label: `👥 ${g.name}`, roomCode: g.roomCode })),
        ...cs.map((c) => ({ label: `📣 ${c.name}`, roomCode: c.roomCode })),
        ...us.filter((u) => u.toLowerCase() !== displayName.toLowerCase()).map((u) => ({ label: `👤 ${u}`, user: u })),
      ]);
    });
  }, [displayName]);
  const doForward = useCallback(async (t: { roomCode?: string; user?: string }) => {
    if (!forwardMsg?.text) return;
    const code = t.roomCode || (t.user ? await openPersonal(displayName, t.user) : '');
    if (!code) return;
    await fetch(`/api/rooms/${code}/ensure`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => undefined);
    await postStoredMessage(code, { messageId: `fwd-${Date.now()}`, senderId: participantId, senderName: displayName, text: `[[FWD:${forwardMsg.senderName}]] ${forwardMsg.text}`, timestamp: Date.now() }).catch(() => undefined);
    setForwardMsg(null);
  }, [forwardMsg, displayName, participantId]);
  const handleCreatePoll = useCallback((question: string, options: string[]) => {
    createPoll(roomCode, question, options, displayName, participantId).catch(() => undefined);
  }, [roomCode, displayName, participantId]);

  const handleOpenViewOnce = (imageUrl: string, senderName: string, messageId: string) => {
    const message = timeline.find((item) => item.kind === 'message' && item.id === messageId);
    // Sender never "opens" their own view-once media; non-image media is
    // handled in ChatArea without the image viewer.
    if (!message || message.kind !== 'message' || message.senderId === participantId) return;
    if (!imageUrl.startsWith('data:image/')) {
      sendViewOnceAck(messageId);
      return;
    }
    setViewOnceData({
      isOpen: true,
      imageUrl,
      senderName,
      messageId,
    });
  };

  const handleCloseViewOnce = () => {
    if (viewOnceData) {
      if (viewOnceData.imageUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(viewOnceData.imageUrl);
        } catch {
          // ignore
        }
      }
      sendViewOnceAck(viewOnceData.messageId);
      setViewOnceData(null);
    }
  };

  const handleLeave = () => {
    setIsLeaveConfirmOpen(true);
  };

  const handleConfirmLeave = () => {
    setIsLeaveConfirmOpen(false);
    leaveRoom();
    onLeave();
  };


  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'f')) {
        e.preventDefault(); setIsSearchOpen((v) => !v); if (isSearchOpen) setSearchQuery('');
      } else if (e.key === 'Escape') {
        if (isLeaveConfirmOpen) setIsLeaveConfirmOpen(false);
        else if (viewOnceData) handleCloseViewOnce();
        else if (isSearchOpen) { setIsSearchOpen(false); setSearchQuery(''); }
        else if (replyingTo) setReplyingTo(null);
        else if (editingMessage) setEditingMessage(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isLeaveConfirmOpen, isSearchOpen, viewOnceData, replyingTo, editingMessage]);

  const isInputDisabled = status !== 'connected' || !isReadyToSend || roomExpired;
  let disabledReason: string | undefined;
  if (roomExpired) {
    disabledReason = 'This chat is no longer available.';
  } else if (status === 'connecting') {
    disabledReason = 'Connecting...';
  } else if (status === 'reconnecting') {
    disabledReason = 'Reconnecting...';
  } else if (status === 'disconnected') {
    disabledReason = 'You are offline';
  }

  return (
    <ToastProvider>
      <div
        id="chat-room-container"
        className={`${embedded ? 'relative h-full' : 'fixed inset-0 h-[100dvh]'} tg-wallpaper flex flex-col w-full text-[#FFFFFF] overflow-hidden`}
      >
        {/* Top Header */}
        <Header
          roomCode={roomCode}
          chatTitle={chatTitle}
          chatKind={chatKind}
          isGroup={roomMode === 'group'}
          chatSubtitle={
            peerTyping ? 'typing...'
            : chatKind === 'channel' ? chatSubtitle
            : chatKind === 'saved' ? 'cloud storage'
            : roomMode === 'group' ? `${participants.length} members${participants.length > 1 ? `, ${participants.length} online` : ''}`
            : participants.length >= 2 ? 'online'
            : peerLastSeen ? 'last seen recently' : 'last seen recently'
          }
          participantCount={participants.length}
          onToggleSearch={() => { setIsSearchOpen((v) => !v); if (isSearchOpen) setSearchQuery(''); }}
          onStartCall={chatKind === 'chat' && roomMode === 'private' ? () => {
            try {
              const key = `voidchat-call-history-${displayName.toLowerCase()}`;
              const raw = JSON.parse(localStorage.getItem(key) || '[]') as unknown[];
              const entry = { name: chatTitle || participants.find((p) => p.id !== participantId)?.displayName || 'Peer', at: Date.now(), direction: 'outgoing' };
              localStorage.setItem(key, JSON.stringify([entry, ...(Array.isArray(raw) ? raw : [])].slice(0, 50)));
            } catch { /* ignore */ }
            startCall();
          } : undefined}
          canCall={roomMode === 'private' && participants.length === 2 && status === 'connected'}
          onLeave={handleLeave}
          onBack={() => { leaveRoom(); onLeave(); }}
          onOpenInfo={() => setGroupInfoOpen(true)}
        />

        {/* Local Blocked Banner */}
        {blockedParticipantIds.size > 0 && (
          <div className="bg-amber-950/40 border-b border-amber-800/40 px-4 py-1.5 flex items-center justify-between text-xs text-amber-300">
            <span>{blockedParticipantIds.size} participant blocked locally.</span>
            <button
              type="button"
              onClick={() => {
                for (const id of Array.from(blockedParticipantIds)) {
                  unblockParticipant(id);
                }
              }}
              className="text-[#3390EC] hover:underline cursor-pointer"
            >
              Unblock all
            </button>
          </div>
        )}

        {/* Message Search Bar */}
        <SearchBar
          isOpen={isSearchOpen}
          onClose={() => {
            setIsSearchOpen(false);
            setSearchQuery('');
          }}
          searchQuery={searchQuery}
          onQueryChange={handleSearchQueryChange}
          currentMatchIndex={safeMatchIndex}
          totalMatches={totalMatches}
          onNextMatch={handleNextMatch}
          onPrevMatch={handlePrevMatch}
        />

        {/* Pinned Messages Bar */}
        <PinnedBar
          pinnedMessages={pinnedMessages}
          onJumpToMessage={handleJumpToMessage}
          onUnpin={(messageId) => sendPin(messageId, false)}
        />

        {/* Disconnect / Error Banner */}
        {errorBanner && (
          <div className="bg-rose-950/40 border-b border-rose-800/40 px-4 py-2 flex items-center justify-between text-xs text-rose-300">
            <div className="flex items-center gap-2">
              <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
              <span>{errorBanner}</span>
            </div>
            {status === 'disconnected' && (
              <button
                onClick={retryConnection}
                className="flex items-center gap-1 text-[#3390EC] hover:underline cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Retry connection</span>
              </button>
            )}
          </div>
        )}

        {roomExpired && (
          <div className="bg-rose-950/40 border-b border-rose-800/40 px-4 py-2 flex items-center justify-between text-xs text-rose-300">
            <span>This chat is no longer available.</span>
            <button onClick={onLeave} className="text-[#3390EC] hover:underline cursor-pointer">
              Back to home
            </button>
          </div>
        )}

        {/* Main Chat Flow */}
        <main className="flex-1 flex flex-col min-h-0 relative overflow-hidden">
          {groupInfoOpen && (
            <GroupInfoPanel
              roomCode={roomCode}
              username={displayName}
              chatTitle={chatTitle}
              chatKind={chatKind}
              messages={filteredTimeline}
              onClose={() => setGroupInfoOpen(false)}
            />
          )}
          <ChatArea
            timeline={filteredTimeline}
            currentUserId={participantId}
            isEncrypted={crypto.isEncrypted}
            peerTyping={peerTyping}
            searchQuery={searchQuery}
            activeMatchMessageId={activeMatchMessageId}
            onReply={handleReply}
            onReact={sendReaction}
            onEdit={handleEdit}
            onPin={sendPin}
            onDeleteForMe={(msgId) => sendDelete(msgId, 'me')}
            onDeleteForEveryone={(msgId) => sendDelete(msgId, 'everyone')}
            onOpenViewOnce={handleOpenViewOnce}
            onRetry={retrySendMessage}
            onBlockSender={blockParticipant}
            suppressEmptyState={false}
            chatKind={chatKind}
            chatTitle={chatTitle}
            roomCode={roomCode}
            currentUserName={displayName}
            onForward={handleForward}
          />

          <MessageInput
            onSendMessage={(text, file, replyTo, viewOnce, voice, dur) => {
              sendMessage(text, file, replyTo, viewOnce, voice, dur);
              if (chatTitle?.endsWith('_bot') && text) {
                const cmd = text.trim().toLowerCase();
                const reply = cmd.startsWith('/start') ? `Namaste! Main ${chatTitle} hu. /help bhejo.`
                  : cmd.startsWith('/help') ? 'Commands: /start /help /time /echo <text>'
                  : cmd.startsWith('/time') ? `Time: ${new Date().toLocaleString()}`
                  : cmd.startsWith('/echo') ? text.trim().slice(5).trim() || '(empty)'
                  : `🤖 ${chatTitle}: "${text}" mila. /help try karo.`;
                setTimeout(() => { void postStoredMessage(roomCode, { messageId: `bot-${Date.now()}`, senderId: chatTitle, senderName: chatTitle, text: reply, timestamp: Date.now() }).catch(() => undefined); }, 600);
              }
            }}
            onTyping={sendTyping}
            disabled={isInputDisabled}
            disabledReason={disabledReason}
            replyingTo={replyingTo}
            onCancelReply={() => setReplyingTo(null)}
            editingMessage={editingMessage}
            onCancelEdit={() => setEditingMessage(null)}
            onSaveEdit={handleSaveEdit}
            onCreatePoll={handleCreatePoll}
            roomCode={roomCode}
            chatKind={chatKind}
          />
        </main>

        {forwardMsg && (
          <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setForwardMsg(null)}>
            <div className="bg-[#17212B] text-white rounded-2xl w-full max-w-sm max-h-[70vh] overflow-auto p-4" onClick={(e) => e.stopPropagation()}>
              <div className="font-semibold mb-2">Forward to…</div>
              {forwardTargets.length === 0 && <div className="text-sm text-[#8B9BAB]">Loading chats…</div>}
              {forwardTargets.map((t, i) => (
                <button key={i} type="button" onClick={() => void doForward(t)} className="block w-full text-left px-3 py-2 rounded-lg hover:bg-white/10 cursor-pointer">{t.label}</button>
              ))}
            </div>
          </div>
        )}
        {/* Photo viewer */}
        {viewOnceData && (
          <ViewOnceModal
            isOpen={viewOnceData.isOpen}
            onClose={handleCloseViewOnce}
            imageUrl={viewOnceData.imageUrl}
            senderName={viewOnceData.senderName}
            timestamp={Date.now()}
          />
        )}







        {/* WebRTC Voice Call Modal */}
        <VoiceCallModal
          callState={callState}
          remoteStream={remoteStream}
          isMuted={isMuted}
          callDuration={callDuration}
          peerName={participants.find((p) => p.id !== participantId)?.displayName || 'Peer'}
          onAccept={() => {
            try {
              const key = `voidchat-call-history-${displayName.toLowerCase()}`;
              const raw = JSON.parse(localStorage.getItem(key) || '[]') as unknown[];
              const entry = { name: participants.find((p) => p.id !== participantId)?.displayName || chatTitle || 'Peer', at: Date.now(), direction: 'incoming' };
              localStorage.setItem(key, JSON.stringify([entry, ...(Array.isArray(raw) ? raw : [])].slice(0, 50)));
            } catch { /* ignore */ }
            acceptCall();
          }}
          onReject={rejectCall}
          onEndCall={endCall}
          onToggleMute={toggleMute}
        />

        {/* Leave confirmation */}
        <ConfirmationModal
          isOpen={isLeaveConfirmOpen}
          title={chatKind === 'channel' ? 'Leave channel?' : roomMode === 'group' ? 'Leave group?' : 'Close chat?'}
          description={chatKind === 'channel' ? 'You will no longer receive posts from this channel.' : roomMode === 'group' ? 'You will no longer receive messages from this group.' : 'Return to your chat list?'}
          confirmLabel="Leave"
          cancelLabel="Cancel"
          variant="danger"
          onConfirm={handleConfirmLeave}
          onClose={() => setIsLeaveConfirmOpen(false)}
        />

      </div>
    </ToastProvider>
  );
};
