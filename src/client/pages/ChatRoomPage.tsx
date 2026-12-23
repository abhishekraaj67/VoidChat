
import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { Header } from '../components/Header.tsx';
import { ChatArea } from '../components/ChatArea.tsx';
import { GroupInfoPanel } from '../components/GroupInfoPanel.tsx';
import { MessageInput } from '../components/MessageInput.tsx';
import { SearchBar } from '../components/SearchBar.tsx';
import { PinnedBar } from '../components/PinnedBar.tsx';
import { ViewOnceModal } from '../components/ViewOnceModal.tsx';
import { VoiceCallModal } from '../components/VoiceCallModal.tsx';
import { ConfirmationModal } from '../components/ConfirmationModal.tsx';
import { useRoomSocket } from '../../hooks/useRoomSocket.ts';
import { useTabNotifications } from '../../hooks/useTabNotifications.ts';
import { useBackClose } from '../../hooks/useBackClose.ts';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';
import { ChatMessage, ReplyReference } from '../../types/protocol.ts';
import { AlertCircle, RefreshCw, Phone, PhoneOff, Mic, MicOff } from 'lucide-react';
import { formatCallDuration } from '../../utils/format.ts';
import { clearChatHistory, removePersonalChat, createPoll, createApproval, getPinnedMessages, listGroups, listChannels, listUsers, openPersonal, postStoredMessage, forwardStoredMessage, markChatRead, searchRoomMessages, reportUser, type ReportReason, type HistoryEntry, type SearchHit } from '../../services/api.ts';
import { recordInboxPreview, clearInboxUnread, clearInboxPreview, previewTextFor, isOwnPreview } from '../../utils/inbox-preview.ts';
import { isEntryMuted } from '../../utils/mute.ts';
import { buildForward, displayParts, replySnippet, searchableText, SILENT_PREFIX } from '../../utils/message-text.ts';

interface ChatRoomPageProps {
  roomCode: string;
  participantId: string;
  displayName: string;
  onLeave: () => void;
  /** Phase 2: channel / Saved Messages use stored posts. */
  chatKind?: 'chat' | 'channel' | 'saved';
  storedChat?: boolean;
  chatTitle?: string;
  chatSubtitle?: string;
  embedded?: boolean;
  /** Chat-list entry key for the device-local inbox preview. */
  previewKey?: string;
}

export const ChatRoomPage: React.FC<ChatRoomPageProps> = ({
  roomCode,
  participantId,
  displayName,
  onLeave,
  chatKind = 'chat',
  storedChat: storedChatProp = false,
  chatTitle,
  chatSubtitle,
  embedded = false,
  previewKey,
}) => {
  const storedChat = storedChatProp || chatKind === 'channel' || chatKind === 'saved';
  // Modal & Drawer State
  const [isLeaveConfirmOpen, setIsLeaveConfirmOpen] = useState(false);
  const [dangerConfirm, setDangerConfirm] = useState<{ title: string; description: string; confirmLabel: string; run: () => void } | null>(null);
  const [dangerNote, setDangerNote] = useState('');
  const [reportTarget, setReportTarget] = useState<{ senderName: string; messageId: string } | null>(null);
  const [reportReason, setReportReason] = useState<ReportReason>('spam');
  const [reportDetail, setReportDetail] = useState('');
  const [reportBusy, setReportBusy] = useState(false);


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
    hasMoreHistory,
    historyLoaded,
    loadingOlderHistory,
    loadOlderHistory,
    clearTimelineLocally,
    applyHistoryEpoch,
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
    controlUpload,
    retryAttachmentLoad,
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
  const historySeededRef = useRef(false);
  const historySeededAtRef = useRef(0);
  useEffect(() => {
    // First non-empty timeline is history load: mark seen, never notify.
    const seeding = !historySeededRef.current && timeline.length > 0;
    if (seeding) { historySeededRef.current = true; historySeededAtRef.current = Date.now(); }
    let muted = previewKey ? isEntryMuted(displayName, previewKey) : false;
    if (!muted) { try { muted = localStorage.getItem(`voidchat-muted-${roomCode}`) === '1'; } catch { /* ignore */ } }
    for (const item of timeline) {
      if (item.kind !== 'message' || item.senderId === participantId) continue;
      if (seenIncomingIdsRef.current.has(item.id)) continue;
      seenIncomingIdsRef.current.add(item.id);
      // Scroll-loaded older pages prepend unseen ids with old
      // timestamps: history, not new messages — never notify for them.
      const isOldHistory = historySeededAtRef.current > 0 && item.timestamp < historySeededAtRef.current - 60_000;
      if (!seeding && !isOldHistory && !muted && !blockedParticipantIds.has(item.senderId) && !displayParts(item.text || '', item.forwardedFrom).silent) notifyIncomingMessage();
    }
    // Cap the seen set (oldest first) so long rooms don't leak memory.
    if (seenIncomingIdsRef.current.size > 2000) {
      const excess = seenIncomingIdsRef.current.size - 2000;
      let dropped = 0;
      for (const id of seenIncomingIdsRef.current) {
        if (dropped++ >= excess) break;
        seenIncomingIdsRef.current.delete(id);
      }
    }
  }, [timeline, participantId, blockedParticipantIds, notifyIncomingMessage, roomCode, previewKey, displayName]);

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

  // Device-local inbox preview: the chat list shows this chat's last
  // message/time (and an unread badge for messages that arrived while
  // the tab was hidden). History load never counts as unread; viewing
  // the chat clears the badge. Blocked senders never preview.
  const previewSeededRef = useRef(false);
  const readMarkerSentRef = useRef(0);
  const previewLastIdRef = useRef('');
  const previewLastTimeRef = useRef(0);
  useEffect(() => {
    if (!previewKey || !displayName) return;
    const messages = filteredTimeline.filter(
      (item): item is Extract<import('../../types/protocol.ts').TimelineItem, { kind: 'message' }> => item.kind === 'message',
    );
    if (messages.length === 0) return;
    const seeding = !previewSeededRef.current;
    previewSeededRef.current = true;
    const showSender = previewKey.startsWith('group:') || previewKey.startsWith('channel:');
    const me = { id: participantId, name: displayName };
    let latest: (typeof messages)[number] | undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (previewTextFor(messages[i], me, showSender)) { latest = messages[i]; break; }
    }
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (!latest) {
      // Everything deleted/not previewable: clear any stale preview.
      recordInboxPreview(displayName, previewKey, messages[messages.length - 1], me, {
        showSender, unread: hidden ? 'preserve' : 'clear',
      });
      previewLastIdRef.current = '';
      previewLastTimeRef.current = 0;
      return;
    }
    const prevLastId = previewLastIdRef.current;
    const prevLastTime = previewLastTimeRef.current;
    // Genuine local regression: latest moved backwards because the old
    // latest was deleted / history shrank — preview must roll back.
    // A merely stale tab never sets this, so the monotonic guard in
    // recordInboxPreview stops it overwriting a newer preview.
    const regressed = prevLastId !== '' && prevLastId !== latest.id && latest.timestamp < prevLastTime;
    // New arrival includes the very first message of an empty/new chat
    // (seeding with no previous id): if it is recent and the tab is
    // hidden, the user has not seen it. Old history is excluded by the
    // recency window; visible seeding clears below anyway.
    const isNewArrival = prevLastId !== latest.id && !regressed
      && latest.timestamp >= Date.now() - 120_000;
    previewLastIdRef.current = latest.id;
    previewLastTimeRef.current = latest.timestamp;
    if (!hidden) {
      recordInboxPreview(displayName, previewKey, latest, me, {
        showSender, unread: 'clear', allowRegress: regressed,
      });
      // Server read marker: reading here clears the badge on every
      // device. Throttled by timestamp so re-renders do not spam it.
      if (latest.timestamp > readMarkerSentRef.current) {
        readMarkerSentRef.current = latest.timestamp;
        markChatRead(previewKey, latest.timestamp).catch(() => {
          readMarkerSentRef.current = 0; // retry on next visible update
        });
      }
      return;
    }
    if (!isNewArrival) {
      // Hidden tab + edit/replay/reaction/delete: badge must survive.
      // If the counted latest was just deleted unseen, drop one count.
      let unreadDelta = 0;
      if (regressed) {
        const gone = messages.find((m) => m.id === prevLastId);
        if (gone && gone.isDeleted && !isOwnPreview(gone, me)
          && !displayParts(gone.text || '', gone.forwardedFrom).silent) unreadDelta = -1;
      }
      recordInboxPreview(displayName, previewKey, latest, me, {
        showSender, unread: 'preserve', unreadDelta, allowRegress: regressed,
      });
      return;
    }
    // Burst: count every incoming non-silent message after the previous
    // latest, not just the newest one. Seeding / unknown previous id
    // counts at most the latest itself (history is not a burst).
    let unreadBy = 0;
    const prevIndex = prevLastId ? messages.findIndex((m) => m.id === prevLastId) : -1;
    if (!seeding && prevIndex >= 0) {
      for (let i = prevIndex + 1; i < messages.length; i += 1) {
        const m = messages[i];
        if (m.isDeleted || isOwnPreview(m, me)) continue;
        if (displayParts(m.text || '', m.forwardedFrom).silent) continue;
        if (previewTextFor(m, me, showSender)) unreadBy += 1;
      }
    } else if (!isOwnPreview(latest, me)
      && !displayParts(latest.text || '', latest.forwardedFrom).silent) {
      unreadBy = 1;
    }
    recordInboxPreview(displayName, previewKey, latest, me, {
      showSender, unread: 'count', unreadBy,
    });
  }, [filteredTimeline, previewKey, displayName, participantId]);
  useEffect(() => {
    if (!previewKey || !displayName) return;
    const onVisible = () => {
      if (document.hidden) return;
      clearInboxUnread(displayName, previewKey);
      // Messages read after returning to the tab must also clear the
      // server marker, else other devices keep the unread badge.
      const ts = previewLastTimeRef.current;
      if (ts > readMarkerSentRef.current) {
        readMarkerSentRef.current = ts;
        markChatRead(previewKey, ts).catch(() => { readMarkerSentRef.current = 0; });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [previewKey, displayName]);

  useEffect(() => {
    if (!previewKey || !displayName) return;
    const onCleared = (e: Event) => {
      if ((e as CustomEvent).detail !== roomCode) return;
      clearInboxPreview(displayName, previewKey);
      setServerPins([]);
      setReplyingTo(null);
      setEditingMessage(null);
      setForwardMsg(null);
      previewSeededRef.current = false;
      previewLastIdRef.current = '';
      previewLastTimeRef.current = 0;
    };
    window.addEventListener('voidchat-history-cleared', onCleared);
    return () => window.removeEventListener('voidchat-history-cleared', onCleared);
  }, [previewKey, displayName, roomCode]);

  // Calculate search matches
  const searchMatches = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const query = searchQuery.trim().toLowerCase();
    return filteredTimeline
      .filter(
        (item): item is Extract<import('../../types/protocol.ts').TimelineItem, { kind: 'message' }> =>
          item.kind === 'message' && !item.isDeleted && searchableText(item.text || '', item.forwardedFrom).toLowerCase().includes(query)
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
  // Server-side search over the FULL stored history + file names
  // (cloud chats); encrypted rooms keep local-only search, labelled.
  const [serverHits, setServerHits] = useState<SearchHit[]>([]);
  const [serverSearchState, setServerSearchState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  useEffect(() => {
    const q = searchQuery.trim();
    if (!storedChat || !q) { setServerHits([]); setServerSearchState('idle'); return; }
    setServerSearchState('loading');
    let alive = true;
    const t = setTimeout(() => {
      searchRoomMessages(roomCode, q)
        .then((r) => { if (alive) { setServerHits(r.results); setServerSearchState('done'); } })
        .catch(() => { if (alive) { setServerHits([]); setServerSearchState('error'); } });
    }, 350);
    return () => { alive = false; clearTimeout(t); };
  }, [searchQuery, storedChat, roomCode]);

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

  // Pinned messages: loaded timeline pins + every server pin (v1.2.22),
  // so an older pin shows in the bar before its page is scrolled to.
  // Blocked senders' pins never leak: timeline pins come from the
  // filtered timeline, server pins drop blocked senderIds too.
  const [serverPins, setServerPins] = useState<HistoryEntry[]>([]);
  useEffect(() => {
    if (!storedChat) { setServerPins([]); return; }
    let live = true;
    getPinnedMessages(roomCode).then(({ pins, historyEpoch }) => { if (live && !applyHistoryEpoch(historyEpoch)) setServerPins(pins); }).catch(() => { /* bar falls back to loaded pins */ });
    return () => { live = false; };
  }, [roomCode, storedChat, applyHistoryEpoch]);
  const pinnedMessages = useMemo(() => {
    const loaded = filteredTimeline.filter(
      (item): item is Extract<import('../../types/protocol.ts').TimelineItem, { kind: 'message' }> => item.kind === 'message' && Boolean(item.isPinned) && !item.isDeleted
    );
    const loadedIds = new Set(loaded.map((m) => m.id));
    const timelineIds = new Set(filteredTimeline.filter((i) => i.kind === 'message').map((i) => i.id));
    const extra = serverPins
      .filter((p) => !loadedIds.has(p.messageId) && !timelineIds.has(p.messageId) && !blockedParticipantIds.has(p.senderId))
      .map((p): ChatMessage => ({
        kind: 'message', id: p.messageId, senderId: p.senderId, senderName: p.senderName,
        text: p.plainText ?? undefined, timestamp: p.timestamp, isPinned: true, forwardedFrom: p.forwardedFrom,
        pendingAttachment: p.attachment ?? undefined,
      } as ChatMessage));
    return [...extra, ...loaded].sort((a, b) => a.timestamp - b.timestamp);
  }, [filteredTimeline, serverPins, blockedParticipantIds]);

  const handleJumpToMessage = async (messageId: string) => {
    const jump = () => {
      const el = document.getElementById(`msg-container-${messageId}`);
      if (!el) return false;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('ring-2', 'ring-[#3390EC]/60');
      setTimeout(() => el.classList.remove('ring-2', 'ring-[#3390EC]/60'), 1500);
      return true;
    };
    if (jump()) return;
    // Older pin not loaded yet: pull older pages until it appears.
    for (let i = 0; i < 10; i += 1) {
      await loadOlderHistory();
      await new Promise((r) => setTimeout(r, 60));
      if (jump()) return;
    }
    showNote('Pinned message could not be found in the loaded history — scroll up to load older messages.');
  };

  const handleReply = (msg: ChatMessage) => {
    setReplyingTo({
      id: msg.id,
      messageId: msg.id,
      senderId: msg.senderId,
      senderName: msg.senderName,
      snippet: replySnippet(msg.text || '', msg.forwardedFrom).slice(0, 100),
      isFile: Boolean(msg.attachment),
      fileName: msg.attachment?.name,
      isViewOnce: msg.isViewOnce,
    });
    setEditingMessage(null);
  };

  const handleEdit = (msg: ChatMessage) => {
    // Edit the body only: the forward label lives in the structured
    // field (legacy prefix migrates server-side on save). The silent
    // marker stays visible so saving does not silently un-silence.
    const parts = displayParts(msg.text || '', msg.forwardedFrom);
    setEditingMessage({
      id: msg.id,
      text: (parts.silent ? SILENT_PREFIX : '') + parts.body,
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
  const [forwardNote, setForwardNote] = useState('');
  const [forwardBusy, setForwardBusy] = useState(false);
  const [forwardLoad, setForwardLoad] = useState<'loading' | 'ready' | 'partial' | 'error'>('loading');
  // Generation token: a slow list/forward from a previous modal must
  // never overwrite or close the modal the user has since opened.
  const forwardGen = useRef(0);
  const forwardTimer = useRef<number | undefined>(undefined);
  const noteTimer = useRef<number | undefined>(undefined);
  // Status notes (forwarded / poll failed) are transient: they used to
  // stick above the composer forever, even after a later success.
  const showNote = useCallback((text: string) => {
    window.clearTimeout(noteTimer.current);
    setForwardNote(text);
    if (text) noteTimer.current = window.setTimeout(() => setForwardNote(''), 5000);
  }, []);
  const closeForward = useCallback(() => {
    if (forwardBusy) return; // busy forward owns the modal until it settles
    forwardGen.current += 1;
    window.clearTimeout(forwardTimer.current);
    window.clearTimeout(noteTimer.current);
    setForwardNote('');
    setForwardMsg(null);
  }, [forwardBusy]);
  const handleForward = useCallback((msg: ChatMessage) => {
    const gen = ++forwardGen.current;
    window.clearTimeout(forwardTimer.current);
    setForwardMsg(msg); setForwardNote(''); setForwardTargets([]); setForwardLoad('loading');
    if (!msg.text) setForwardNote('Only text messages can be forwarded right now.');
    const track = <T,>(p: Promise<T[]>) => p.then((v) => ({ v, ok: true })).catch(() => ({ v: [] as T[], ok: false }));
    Promise.all([track(listGroups()), track(listChannels()), track(listUsers())]).then(([g, c, u]) => {
      if (gen !== forwardGen.current) return;
      const gs = g.v; const cs = c.v; const us = u.v;
      const failed = [g, c, u].filter((r) => !r.ok).length;
      setForwardLoad(failed === 3 ? 'error' : failed > 0 ? 'partial' : 'ready');
      const me = displayName.toLowerCase();
      setForwardTargets([
        // Only chats the user actually belongs to (roomCode is only
        // returned to members/subscribers by the server).
        ...gs.filter((g) => g.roomCode && g.members.some((m) => m.toLowerCase() === me)).map((g) => ({ label: `👥 ${g.name}`, roomCode: g.roomCode })),
        ...cs.filter((c) => c.roomCode && c.subscribers.some((m) => m.toLowerCase() === me)).map((c) => ({ label: `📣 ${c.name}`, roomCode: c.roomCode })),
        ...us.filter((u) => u.toLowerCase() !== me).map((u) => ({ label: `👤 ${u}`, user: u })),
      ]);
    });
  }, [displayName]);
  // Stable id per (message, target) intent: a retry after a lost
  // response reuses it and the server dedupes instead of duplicating.
  const forwardIntentRef = useRef<{ key: string; messageId: string }>({ key: '', messageId: '' });
  const doForward = useCallback(async (t: { label: string; roomCode?: string; user?: string }) => {
    if (forwardBusy) return;
    if (!forwardMsg?.text) { setForwardNote('Only text messages can be forwarded right now.'); return; }
    const gen = forwardGen.current;
    setForwardBusy(true); setForwardNote('');
    try {
      const code = t.roomCode || (t.user ? await openPersonal(displayName, t.user) : '');
      if (!code) throw new Error('no target');
      const key = `${forwardMsg.id}|${code}`;
      if (forwardIntentRef.current.key !== key) {
        forwardIntentRef.current = { key, messageId: `fwd-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}` };
      }
      const fwd = buildForward(forwardMsg.senderName, forwardMsg.text, forwardMsg.forwardedFrom);
      if (!fwd) { setForwardNote('This message cannot be forwarded as text — it was not sent, so nothing gets cut off.'); return; }
      if (storedChat) {
        // Server-verified: the server reads the source message from
        // this chat and derives text + origin; the client claim is
        // never trusted (v1.2.38).
        await forwardStoredMessage(roomCode, code, forwardMsg.id, forwardIntentRef.current.messageId);
      } else {
        // Encrypted room: the text exists only on devices, so the
        // server cannot verify an origin — forward as a plain post
        // with no "Forwarded from" label rather than a claimed one.
        await postStoredMessage(code, { messageId: forwardIntentRef.current.messageId, senderId: participantId, senderName: displayName, text: fwd.body, timestamp: Date.now() });
      }
      if (gen !== forwardGen.current) return;
      showNote(`Forwarded to ${t.label.replace(/^\S+ /, '')} ✓${storedChat ? '' : ' (no label — encrypted chat)'}`);
      forwardTimer.current = window.setTimeout(() => { if (gen === forwardGen.current) setForwardMsg(null); }, 900);
    } catch {
      if (gen === forwardGen.current) setForwardNote('Forward failed — you may not be a member of that chat.');
    } finally { setForwardBusy(false); }
  }, [forwardMsg, forwardBusy, displayName, participantId, showNote, storedChat, roomCode]);
  // Stable request id per poll intent: retrying the same poll within a
  // minute reuses it, so the server dedupes instead of double-posting.
  const pollIntentRef = useRef<{ key: string; requestId: string; at: number }>({ key: '', requestId: '', at: 0 });
  const handleCreatePoll = useCallback((question: string, options: string[]) => {
    const key = `${question}\n${options.join('\n')}`;
    const prev = pollIntentRef.current;
    if (prev.key !== key || Date.now() - prev.at > 60_000) {
      pollIntentRef.current = { key, at: Date.now(), requestId: globalThis.crypto?.randomUUID?.() || `poll-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
    }
    return createPoll(roomCode, question, options, displayName, participantId, pollIntentRef.current.requestId)
      .then(() => { showNote(''); return true; })
      .catch(() => { showNote('Poll could not be created — try again.'); return false; });
  }, [roomCode, displayName, participantId, showNote]);
  const approvalIntentRef = useRef<{ key: string; requestId: string; at: number }>({ key: '', requestId: '', at: 0 });
  const handleCreateApproval = useCallback((title: string, detail: string, link: string) => {
    const key = `${title}\n${detail}\n${link}`;
    const prev = approvalIntentRef.current;
    if (prev.key !== key || Date.now() - prev.at > 60_000) {
      approvalIntentRef.current = { key, at: Date.now(), requestId: globalThis.crypto?.randomUUID?.() || `appr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
    }
    return createApproval(roomCode, title, detail, link, approvalIntentRef.current.requestId)
      .then(() => { showNote(''); return true; })
      .catch(() => { showNote('Approval card could not be created — try again.'); return false; });
  }, [roomCode, showNote]);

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

  // Clear history / Delete chat (Telegram pattern, confirm first).
  // Group/channel clear lives in Group info (admin/owner only there);
  // header items are for personal + Saved chats.
  const confirmClearHistory = () => setDangerConfirm({
    title: 'Clear history?',
    description: 'All messages and files in this chat will be deleted for everyone. This cannot be undone.',
    confirmLabel: 'Clear history',
    run: () => { void clearChatHistory(roomCode).then((epoch) => { applyHistoryEpoch(epoch); clearTimelineLocally(); setServerPins([]); setReplyingTo(null); setEditingMessage(null); setForwardMsg(null); if (previewKey) clearInboxPreview(displayName, previewKey); setDangerNote('History cleared ✓'); }).catch((e) => setDangerNote(e instanceof Error ? e.message : 'Failed')); },
  });
  const confirmDeleteChat = () => setDangerConfirm({
    title: 'Delete chat?',
    description: 'This chat and its history will be deleted for everyone. This cannot be undone.',
    confirmLabel: 'Delete chat',
    run: () => { void (async () => {
      const epoch = await clearChatHistory(roomCode);
      applyHistoryEpoch(epoch); clearTimelineLocally(); setServerPins([]); setReplyingTo(null); setEditingMessage(null); setForwardMsg(null);
      if (previewKey) clearInboxPreview(displayName, previewKey);
      // Personal chat: also drop the server registry row + device row,
      // else the deleted chat resurrects in the list on every device.
      if (previewKey?.startsWith('personal:')) {
        await removePersonalChat(displayName, previewKey.slice('personal:'.length));
      }
      leaveRoom(); onLeave();
    })().catch((e) => setDangerNote(e instanceof Error ? e.message : 'Failed')); },
  });

  const handleConfirmLeave = () => {
    setIsLeaveConfirmOpen(false);
    leaveRoom();
    onLeave();
  };

  // Voice call minimize (Abhishek 2026-12-17, Telegram jaisa): back
  // dabane par call band nahi hogi — chhoti hokar chat par wapas,
  // call chalti rahegi. Bar tap = full call screen wapas.
  const [callMinimized, setCallMinimized] = useState(false);
  const callActive = callState !== 'idle' && callState !== 'ended';
  useEffect(() => { if (!callActive) setCallMinimized(false); }, [callActive]);
  const callPeerName = participants.find((p) => p.id !== participantId)?.displayName || 'Peer';

  // Back closes the top overlay instead of leaving the chat.
  useBackClose(callActive && !callMinimized, () => setCallMinimized(true));
  const callBarRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // Minimize par focus bar par jaye (modal ka opener unmount ho jata
    // hai) — sirf minimize transition par, har render par nahi.
    if (callActive && callMinimized) callBarRef.current?.focus({ preventScroll: true });
  }, [callActive, callMinimized]);
  useBackClose(groupInfoOpen, () => setGroupInfoOpen(false));
  useBackClose(!!forwardMsg, closeForward);
  const forwardTrapRef = useFocusTrap<HTMLDivElement>(!!forwardMsg);
  useBackClose(!!viewOnceData, handleCloseViewOnce);
  useBackClose(isLeaveConfirmOpen, () => setIsLeaveConfirmOpen(false));


  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault(); setIsSearchOpen((v) => !v); if (isSearchOpen) setSearchQuery('');
      } else if (e.key === 'Escape') {
        if (callActive && !callMinimized) setCallMinimized(true);
        else if (isLeaveConfirmOpen) setIsLeaveConfirmOpen(false);
        else if (viewOnceData) handleCloseViewOnce();
        else if (isSearchOpen) { setIsSearchOpen(false); setSearchQuery(''); }
        else if (forwardMsg) closeForward();
        else if (replyingTo) setReplyingTo(null);
        else if (editingMessage) setEditingMessage(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [callActive, callMinimized, isLeaveConfirmOpen, isSearchOpen, viewOnceData, replyingTo, editingMessage, forwardMsg, closeForward]);

  // Stored chats send over HTTP (isReadyToSend), so only the
  // encrypted route waits for the socket; a stored composer is
  // usable immediately on open instead of showing Connecting...
  const isInputDisabled = roomExpired || !isReadyToSend;
  let disabledReason: string | undefined;
  if (roomExpired) {
    disabledReason = 'This chat is no longer available.';
  } else if (!storedChat && status === 'connecting') {
    disabledReason = 'Connecting...';
  } else if (!storedChat && status === 'reconnecting') {
    disabledReason = 'Reconnecting...';
  } else if (!storedChat && status === 'disconnected') {
    disabledReason = 'You are offline';
  } else if (!isReadyToSend) {
    disabledReason = missingKeyCount > 0
      ? 'Setting up encryption…'
      : 'Preparing secure chat…';
  }

  return (
      <div
        id="chat-room-container"
        className={`${embedded ? 'relative h-full' : 'fixed inset-0 h-[var(--app-height,100dvh)]'} tg-wallpaper flex flex-col w-full text-[#FFFFFF] overflow-hidden`}
      >
        {/* Top Header */}
        <Header
          roomCode={roomCode}
          chatTitle={chatTitle}
          chatKind={chatKind}
          isGroup={chatKind === 'chat' && roomMode === 'group'}
          embedded={embedded}
          chatSubtitle={
            peerTyping ? 'typing...'
            : chatKind === 'channel' ? chatSubtitle
            : chatKind === 'saved' ? 'Your saved messages'
            // participants = live sockets (online), not membership; the
            // real member count arrives via chatSubtitle ("N members").
            : roomMode === 'group' ? `${chatSubtitle || `${participants.length} online`}${chatSubtitle && participants.length > 1 ? `, ${participants.length} online` : ''}`
            : participants.length >= 2 ? 'online'
            // Honest presence: real last-seen from the socket, or nothing —
            // never an invented 'last seen recently'.
            : peerLastSeen ? `last seen ${new Date(peerLastSeen).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
            : ''
          }
          participantCount={participants.length}
          username={displayName}
          entryKey={previewKey || ''}
          onToggleSearch={() => { setIsSearchOpen((v) => !v); if (isSearchOpen) setSearchQuery(''); }}
          onStartCall={chatKind === 'chat' && roomMode === 'private' ? startCall : undefined}
          canCall={roomMode === 'private' && participants.length === 2 && status === 'connected'}
          onLeave={handleLeave}
          onBack={() => {
            if (callActive && !callMinimized) { setCallMinimized(true); return; }
            if (callActive) { setIsLeaveConfirmOpen(true); return; }
            leaveRoom(); onLeave();
          }}
          onOpenInfo={() => setGroupInfoOpen(true)}
          onClearHistory={roomMode === 'private' || chatKind === 'saved' ? confirmClearHistory : undefined}
          onDeleteChat={roomMode === 'private' ? confirmDeleteChat : undefined}
        />
        {dangerNote && <p role="status" className="px-4 py-1.5 text-[13px] text-[#8B9BAB] bg-[#17212B]">{dangerNote}</p>}

        {/* Minimized call bar: tap = full call screen, call chalti hai */}
        {callActive && callMinimized && (
          <div
            ref={callBarRef}
            role="button" tabIndex={0} aria-label={`Call with ${callPeerName}, tap to expand`}
            className="bg-emerald-600 text-white px-4 py-2 flex items-center gap-3 text-sm cursor-pointer select-none"
            onClick={() => setCallMinimized(false)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCallMinimized(false); } }}
          >
            <Phone className="w-4 h-4 shrink-0" />
            <span className="font-medium truncate">{callPeerName}</span>
            <span className="text-emerald-100 text-xs">
              {callState === 'incoming' ? 'Incoming call…' : callState === 'calling' ? 'Calling…' : formatCallDuration(callDuration)}
            </span>
            <span className="ml-auto flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
              {callState === 'incoming' ? (
                <>
                  <button type="button" aria-label="Accept call" className="bg-white/20 hover:bg-white/30 rounded-full w-11 h-11 grid place-items-center cursor-pointer" onClick={acceptCall}><Phone className="w-4 h-4" /></button>
                  <button type="button" aria-label="Reject call" className="bg-rose-600 hover:bg-rose-500 rounded-full w-11 h-11 grid place-items-center cursor-pointer" onClick={rejectCall}><PhoneOff className="w-4 h-4" /></button>
                </>
              ) : (
                <>
                  {callState === 'connected' && (
                    <button type="button" aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'} className="bg-white/20 hover:bg-white/30 rounded-full w-11 h-11 grid place-items-center cursor-pointer" onClick={toggleMute}>
                      {isMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                    </button>
                  )}
                  <button type="button" aria-label="End call" className="bg-rose-600 hover:bg-rose-500 rounded-full w-11 h-11 grid place-items-center cursor-pointer" onClick={endCall}><PhoneOff className="w-4 h-4" /></button>
                </>
              )}
            </span>
          </div>
        )}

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
              className="min-h-11 px-2 text-[#3390EC] hover:underline cursor-pointer shrink-0"
            >
              Unblock all
            </button>
          </div>
        )}

        {!storedChat && crypto.unverifiedPeerIds.length > 0 && (
          <div className="bg-amber-950/40 border-b border-amber-800/40 px-4 py-1.5 flex items-center justify-between text-xs text-amber-300">
            <span>Encryption key has not been verified in this session.</span>
            <button type="button" onClick={() => setGroupInfoOpen(true)} className="min-h-11 px-2 text-[#3390EC] hover:underline cursor-pointer shrink-0">Verify</button>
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
          hasMoreHistory={hasMoreHistory}
          loadingOlderHistory={loadingOlderHistory}
          historyLoading={!historyLoaded}
          serverSearch={storedChat}
          onLoadOlder={() => void loadOlderHistory()}
        />
        {isSearchOpen && storedChat && searchQuery.trim() && (
          <div className="bg-[#0E1621] border-b border-[#242F3D] w-full max-w-4xl mx-auto max-h-56 overflow-y-auto" role="listbox" aria-label="Search results in full history">
            {serverSearchState === 'loading' && <p className="px-4 py-2 text-xs text-[#8B9BAB]">Searching full history…</p>}
            {serverSearchState === 'error' && <p className="px-4 py-2 text-xs text-rose-300">Full-history search failed — loaded-message matches above still work.</p>}
            {serverSearchState === 'done' && serverHits.length === 0 && <p className="px-4 py-2 text-xs text-[#8B9BAB]">No matches in the full history.</p>}
            {serverHits.map((hit) => (
              <button key={hit.messageId} type="button" role="option" aria-selected="false"
                onClick={() => void handleJumpToMessage(hit.messageId)}
                className="w-full min-h-11 text-left px-4 py-2.5 hover:bg-[#17212B] cursor-pointer border-b border-[#242F3D]/50 last:border-0">
                <span className="flex items-baseline gap-2 text-[11px] text-[#8B9BAB]">
                  <span className="font-semibold text-[#6AB3F3]">{hit.senderName}</span>
                  <span>{new Date(hit.timestamp).toLocaleString()}</span>
                  {hit.attachmentNames.length > 0 && <span>{hit.attachmentNames.join(', ')}</span>}
                </span>
                <span className="block text-sm text-white truncate">{hit.snippet}</span>
              </button>
            ))}
          </div>
        )}
        {isSearchOpen && !storedChat && searchQuery.trim() && (
          <p className="bg-[#0E1621] border-b border-[#242F3D] w-full max-w-4xl mx-auto px-4 py-2 text-xs text-[#8B9BAB]">
            Encrypted room: search runs only on this device over loaded messages — nothing is sent to the server.
          </p>
        )}

        {/* Pinned Messages Bar */}
        <PinnedBar
          pinnedMessages={pinnedMessages}
          onJumpToMessage={handleJumpToMessage}
          onUnpin={(messageId) => { setServerPins((prev) => prev.filter((p) => p.messageId !== messageId)); sendPin(messageId, false); }}
          hasMoreHistory={storedChat ? false : hasMoreHistory}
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
                type="button"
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
            <button type="button" onClick={onLeave} className="min-h-11 px-2 text-[#3390EC] hover:underline cursor-pointer shrink-0">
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
              storedChat={storedChat}
              messages={filteredTimeline}
              peers={participants.filter((pt) => pt.id !== participantId).map((pt) => ({
                id: pt.id,
                name: pt.displayName,
                fingerprint: crypto.peerFingerprints[pt.id],
                verified: crypto.verifiedPeerIds.includes(pt.id),
              }))}
              onSetVerified={(peerId, verified) => crypto.setPeerVerified(verified, peerId)}
              hasMoreHistory={hasMoreHistory}
              loadingOlderHistory={loadingOlderHistory}
              onLoadOlder={() => void loadOlderHistory()}
              onClose={() => setGroupInfoOpen(false)}
              onLeftGroup={() => { leaveRoom(); onLeave(); }}
              onHistoryCleared={() => { clearTimelineLocally(); if (previewKey) clearInboxPreview(displayName, previewKey); setDangerNote('History cleared ✓'); }}
            />
          )}
          <ChatArea
            timeline={filteredTimeline}
            currentUserId={participantId}
            isEncrypted={crypto.isEncrypted && !storedChat}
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
            onControlUpload={controlUpload}
            onRetryAttachment={retryAttachmentLoad}
            onBlockSender={blockParticipant}
            onReportSender={(senderName, messageId) => { setReportTarget({ senderName, messageId }); setReportReason('spam'); setReportDetail(''); }}
            suppressEmptyState={!historyLoaded}
            historyLoading={!historyLoaded}
            chatKind={chatKind}
            chatTitle={chatTitle}
            roomCode={roomCode}
            currentUserName={displayName}
            onForward={handleForward}
            hasMoreHistory={hasMoreHistory}
            loadingOlderHistory={loadingOlderHistory}
            onLoadOlder={loadOlderHistory}
            participantNames={Object.fromEntries(participants.map((pt) => [pt.id, pt.displayName]))}
          />

          {reportTarget && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 tc-modal-backdrop" role="dialog" aria-modal="true" aria-label={`Report ${reportTarget.senderName}`}>
              <div className="w-full max-w-sm rounded-2xl bg-[#17212B] border border-black/40 p-4 text-white shadow-2xl">
                <h2 className="font-semibold text-[17px]">Report {reportTarget.senderName}</h2>
                <p className="mt-1 text-sm text-[#8B9BAB]">They will not be told. Blocking (in the same menu) stops them right away; a report goes to the admin queue.</p>
                <div className="mt-3 space-y-1.5" role="radiogroup" aria-label="Report reason">
                  {([['spam', 'Spam'], ['harassment', 'Harassment or bullying'], ['inappropriate', 'Inappropriate content'], ['scam', 'Scam or fraud'], ['other', 'Something else']] as Array<[ReportReason, string]>).map(([value, label]) => (
                    <label key={value} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 hover:bg-[#202B36] cursor-pointer text-sm">
                      <input type="radio" name="report-reason" checked={reportReason === value} onChange={() => setReportReason(value)} className="accent-[#3390EC]" />
                      {label}
                    </label>
                  ))}
                </div>
                <textarea value={reportDetail} onChange={(e) => setReportDetail(e.target.value.slice(0, 500))}
                  placeholder="Anything else the admins should know? (optional)" aria-label="Report details"
                  className="mt-3 w-full rounded-lg bg-[#242F3D] px-3 py-2 text-sm outline-none placeholder:text-[#8B9BAB] resize-none" rows={3} />
                <div className="mt-3 flex justify-end gap-2">
                  <button type="button" onClick={() => setReportTarget(null)} className="rounded-full px-4 py-1.5 text-sm text-[#8B9BAB] hover:bg-white/10 cursor-pointer">Cancel</button>
                  <button type="button" disabled={reportBusy}
                    onClick={() => {
                      setReportBusy(true);
                      reportUser({ target: reportTarget.senderName, reason: reportReason, detail: reportDetail.trim() || undefined, roomCode, messageId: reportTarget.messageId })
                        .then((r) => { setReportTarget(null); showNote(r.duplicate ? 'Already reported — it is in the admin queue.' : 'Report sent to the admin queue. Thank you.'); })
                        .catch((e) => showNote(e instanceof Error ? e.message : 'Report could not be sent — try again.'))
                        .finally(() => setReportBusy(false));
                    }}
                    className="rounded-full bg-rose-600 px-4 py-1.5 text-sm font-medium text-white cursor-pointer disabled:opacity-50">
                    {reportBusy ? 'Sending…' : 'Send report'}
                  </button>
                </div>
              </div>
            </div>
          )}
          {forwardNote && !forwardMsg && <p role="status" className="px-4 py-1 text-xs text-[#6AB3F3] bg-[#17212B]">{forwardNote}</p>}
          <MessageInput
            onSendMessage={(text, file, replyTo, viewOnce, voice, dur, opts) => sendMessage(text, file, replyTo, viewOnce, voice, dur, opts)}
            onTyping={sendTyping}
            disabled={isInputDisabled}
            disabledReason={disabledReason}
            replyingTo={replyingTo}
            onCancelReply={() => setReplyingTo(null)}
            editingMessage={editingMessage}
            onCancelEdit={() => setEditingMessage(null)}
            onSaveEdit={handleSaveEdit}
            onCreatePoll={handleCreatePoll}
            onCreateApproval={handleCreateApproval}
            roomCode={roomCode}
            entryKey={previewKey || ''}
            chatKind={chatKind}
            allowViewOnce={!storedChat}
            serverScheduled={storedChat}
            storedChat={storedChat}
            username={displayName}
          />
        </main>

        {forwardMsg && (
          <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center tc-modal-backdrop" onClick={closeForward}>
            <div ref={forwardTrapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Forward message" className="tc-modal-panel bg-[#17212B] text-white rounded-2xl w-full max-w-sm overflow-y-auto overscroll-contain p-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between mb-1">
                <div className="font-semibold">Forward to…</div>
                <button type="button" data-autofocus onClick={closeForward} className="text-sm text-[#6AB3F3] hover:underline cursor-pointer">Cancel</button>
              </div>
              <p className="text-xs text-amber-400/90 mb-2">Forwarded text is stored in that chat's history (not end-to-end encrypted there).</p>
              {forwardLoad === 'loading' && <div className="text-sm text-[#8B9BAB]">Loading chats…</div>}
              {forwardLoad === 'error' && (
                <div className="text-sm text-[#8B9BAB]">Could not load your chats.{' '}
                  <button type="button" className="text-[#6AB3F3] hover:underline cursor-pointer" onClick={() => handleForward(forwardMsg)}>Retry</button>
                </div>
              )}
              {forwardLoad === 'partial' && <div className="text-sm text-amber-400/90 mb-1">Some chats could not be loaded — the list may be incomplete.</div>}
              {forwardLoad === 'ready' && forwardTargets.length === 0 && <div className="text-sm text-[#8B9BAB]">No chats to forward to yet.</div>}
              {forwardTargets.map((t, i) => (
                <button key={i} type="button" disabled={forwardBusy} onClick={() => void doForward(t)} className="block w-full text-left px-3 py-2 rounded-lg hover:bg-white/10 cursor-pointer disabled:opacity-50">{t.label}</button>
              ))}
              {forwardNote && <p role="status" className="text-sm text-[#6AB3F3] mt-2">{forwardNote}</p>}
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
          peerName={callPeerName}
          minimized={callMinimized}
          onAccept={acceptCall}
          onReject={rejectCall}
          onEndCall={endCall}
          onToggleMute={toggleMute}
        />

        <ConfirmationModal
          isOpen={!!dangerConfirm}
          title={dangerConfirm?.title || ''}
          description={dangerConfirm?.description || ''}
          confirmLabel={dangerConfirm?.confirmLabel || 'Confirm'}
          cancelLabel="Cancel"
          variant="danger"
          onConfirm={() => dangerConfirm?.run()}
          onClose={() => setDangerConfirm(null)}
        />

        {/* Leave confirmation */}
        <ConfirmationModal
          isOpen={isLeaveConfirmOpen}
          title={callActive ? 'Leave chat?' : 'Close chat?'}
          description={callActive ? 'Call in progress — leaving this chat will end the call. Leave?' : 'Return to your chat list? You will stay a member of this chat.'}
          confirmLabel={callActive ? 'Leave' : 'Close'}
          cancelLabel="Cancel"
          variant="danger"
          onConfirm={handleConfirmLeave}
          onClose={() => setIsLeaveConfirmOpen(false)}
        />

      </div>
  );
};
