/**
 * Hook: useRoomSocket
 *
 * WebSocket lifecycle, reconnect, key exchange, encrypted dispatch, and
 * inbound processing for private (2) and group (10) rooms.
 *
 * Correctness rules enforced here:
 * - Inbound frames are processed strictly in arrival order.
 * - A replay ID is consumed only after successful decrypt + validation.
 * - Messages are sent only to current, unblocked participants; partial
 *   group delivery is reported as partial, never as full success.
 * - Delivery/read state is tracked per recipient in group mode.
 * - The authenticated envelope senderId is authoritative for every
 *   inner-payload actor field.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  ClientMessage,
  ServerMessage,
  Participant,
  TimelineItem,
  EncryptedFileAttachment,
  ReplyReference,
  EncryptedInnerPayload,
  EncryptedV2Payload,
  ChatMessage,
  MessageDeliveryStatus,
  RoomMode,
} from '../types/protocol.ts';
import { AadMetadata } from '../crypto/types.ts';
import { getWebSocketUrl, getRoomHistory, postStoredMessage, postReceipt, ApiError, getStoredAttachment, attachmentStreamUrl, deleteStoredMessage, editStoredMessage, pinStoredMessage, reactStoredMessage, deleteForMeStoredMessage, sanitizeReactions } from '../services/api.ts';
import { uploadFileResumable, abortUpload, forgetUploadId, UploadPaused, UploadCancelled, type UploadControl } from '../utils/upload.ts';
import { maxStoredBytes } from '../utils/file-types.ts';
import { safeGet, safeSet } from '../utils/storage.ts';
import { sanitizeReceipts, mergeReceipts, computeTickStatus, type ReceiptMap } from '../utils/receipts.ts';
import {
  normalizeOutbox, enqueueOutbox, removeOutbox, failOutboxItem, rearmOutboxItem,
  dueOutboxItems, isRetryableSendError, type OutboxItem,
} from '../utils/outbox.ts';
import { displayParts, normalizeForwardedFrom } from '../utils/message-text.ts';
import { useCryptoSession } from './useCryptoSession.ts';
// Defined here (not imported from a UI component) to keep the hook layer
// independent of client components; VoiceCallModal's union is identical.
export type CallState = 'idle' | 'calling' | 'incoming' | 'connected' | 'ended';

import {
  ALLOWED_TTL_MS,
  MAX_TEXT_LENGTH,
  formatTtlLabel,
  randomId,
  sanitizeAttachment,
  sanitizeReply,
  sanitizeInnerPayload,
} from './payload-sanitize.ts';

export { isSafeAttachmentUrl, formatTtlLabel } from './payload-sanitize.ts';
export type { ConnectionStatus, UseRoomSocketOptions } from './payload-sanitize.ts';
import type { ConnectionStatus, UseRoomSocketOptions } from './payload-sanitize.ts';

interface SendResult {
  ok: boolean;
  sentRecipientIds: string[];
  failedRecipientIds: string[];
  recipientIds: string[];
}

type MessageFrame = Extract<ServerMessage, { type: 'message' }>;

// 1200, not 1000: the server stores up to 1000 history entries, and
// scroll-load prepends older pages — a 1000 cap would slice them off
// again while hasMore stays true (infinite top-trigger loop). The
// extra 200 is headroom for live/system items on top of full history.
const MAX_TIMELINE_ITEMS = 1200;
const HISTORY_PAGE_SIZE = 50;
const MAX_SEEN_IDS = 10_000;
const MAX_ICE_QUEUE = 100;
const MAX_UNREAD = 500;
const MAX_INBOUND_QUEUE = 500;
const MAX_RECONNECT_ATTEMPTS = 12;

function isRec(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
function isStr(v: unknown, max = 100_000): v is string {
  return typeof v === 'string' && v.length <= max;
}
function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
function sanitizeParticipant(v: unknown): Participant | null {
  if (!isRec(v) || !isStr(v.id, 128) || !v.id || !isStr(v.displayName, 64)) return null;
  return { id: v.id, displayName: v.displayName, joinedAt: isNum(v.joinedAt) ? v.joinedAt : 0 };
}

/**
 * Runtime validation of relay frames. A malformed/hostile frame must be
 * dropped, never crash onmessage or poison state with wrong-typed fields.
 */
function epochField(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? v : undefined;
}
function sanitizeServerFrame(raw: unknown): ServerMessage | null {
  if (!isRec(raw) || typeof raw.type !== 'string') return null;
  switch (raw.type) {
    case 'room-state': {
      if (!isStr(raw.roomCode, 32) || !Array.isArray(raw.participants)) return null;
      const participants = raw.participants
        .map(sanitizeParticipant)
        .filter((x): x is Participant => x !== null)
        .slice(0, 50);
      return {
        type: 'room-state',
        roomCode: raw.roomCode,
        mode: raw.mode === 'group' || raw.mode === 'private' ? raw.mode : undefined,
        maxParticipants: isNum(raw.maxParticipants) ? raw.maxParticipants : undefined,
        participantCount: isNum(raw.participantCount) ? raw.participantCount : participants.length,
        participants,
        createdAt: isNum(raw.createdAt) ? raw.createdAt : 0,
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : 0,
        historyEpoch: epochField(raw.historyEpoch),
        members: Array.isArray(raw.members)
          ? raw.members.filter((u): u is string => isStr(u, 60)).map((u) => u.toLowerCase()).slice(0, 1000)
          : undefined,
        readReceiptsOn: typeof raw.readReceiptsOn === 'boolean' ? raw.readReceiptsOn : undefined,
      };
    }
    case 'peer-joined': {
      const participant = sanitizeParticipant(raw.participant);
      if (!participant) return null;
      return {
        type: 'peer-joined',
        participant,
        participantCount: isNum(raw.participantCount) ? raw.participantCount : 0,
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined,
      };
    }
    case 'peer-left':
      if (!isStr(raw.participantId, 128) || !isStr(raw.displayName, 64)) return null;
      return {
        type: 'peer-left',
        participantId: raw.participantId,
        displayName: raw.displayName,
        participantCount: isNum(raw.participantCount) ? raw.participantCount : 0,
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined,
      };
    case 'key-exchange':
      if (!isStr(raw.senderId, 128) || !isRec(raw.publicKey)) return null;
      return { type: 'key-exchange', senderId: raw.senderId, publicKey: raw.publicKey as JsonWebKey };
    case 'message':
      if (
        !isStr(raw.senderId, 128) || !isStr(raw.messageId, 128) ||
        !isStr(raw.iv, 256) || !isStr(raw.ciphertext, 8_000_000) || !isNum(raw.timestamp)
      ) return null;
      return {
        type: 'message',
        senderId: raw.senderId,
        messageId: raw.messageId,
        iv: raw.iv,
        ciphertext: raw.ciphertext,
        timestamp: raw.timestamp,
        seq: isNum(raw.seq) ? raw.seq : undefined,
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined,
      };
    case 'typing':
      if (!isStr(raw.senderId, 128) || typeof raw.isTyping !== 'boolean') return null;
      return {
        type: 'typing',
        senderId: raw.senderId,
        isTyping: raw.isTyping,
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined,
      };
    case 'error': {
      const codes = ['ROOM_NOT_FOUND', 'ROOM_FULL', 'ROOM_EXPIRED', 'INVALID_PAYLOAD', 'RATE_LIMITED', 'UNAUTHORIZED', 'SERVER_ERROR'];
      if (!isStr(raw.code, 32) || !codes.includes(raw.code) || !isStr(raw.message, 500)) return null;
      return {
        type: 'error',
        code: raw.code as Extract<ServerMessage, { type: 'error' }>['code'],
        message: raw.message,
        messageId: isStr(raw.messageId, 128) ? raw.messageId : undefined,
        recipientId: isStr(raw.recipientId, 128) ? raw.recipientId : undefined,
      };
    }
    case 'pong':
      return { type: 'pong', expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined };
    case 'stored-message':
      if (
        !isStr(raw.messageId, 128) || !isStr(raw.senderId, 128) ||
        !isStr(raw.text, 10_000) || !isNum(raw.timestamp)
      ) return null;
      return {
        type: 'stored-message',
        messageId: raw.messageId,
        senderId: raw.senderId,
        senderName: isStr(raw.senderName, 64) ? raw.senderName : 'Unknown',
        text: raw.text,
        timestamp: raw.timestamp,
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined,
        attachment: (raw.attachment && typeof raw.attachment === 'object' && isStr((raw.attachment as Record<string,unknown>).ref, 80))
          ? raw.attachment as { name: string; size: number; type: string; ref: string; chunks: number } : null,
        attachments: Array.isArray(raw.attachments)
          ? (raw.attachments as unknown[]).slice(0, 10)
            .filter((a) => a && typeof a === 'object' && isStr((a as Record<string,unknown>).ref, 80))
            .map((a) => a as { name: string; size: number; type: string; ref: string; chunks: number })
          : undefined,
        isVoiceNote: raw.isVoiceNote === true,
        voiceDurationSec: isNum(raw.voiceDurationSec) ? raw.voiceDurationSec : undefined,
        historyEpoch: epochField(raw.historyEpoch),
        forwardedFrom: normalizeForwardedFrom(raw.forwardedFrom),
        replyTo: sanitizeReply(raw.replyTo) ?? null,
      };
    case 'stored-message-update':
      if (!isStr(raw.messageId, 128) || !isStr(raw.senderName, 64)) return null;
      if (raw.deleted !== true && !isStr(raw.text, 10_000)) return null;
      return {
        type: 'stored-message-update',
        messageId: raw.messageId,
        senderName: raw.senderName,
        deleted: raw.deleted === true,
        text: isStr(raw.text, 10_000) ? raw.text : undefined,
        isEdited: raw.isEdited === true,
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined,
        forwardedFrom: normalizeForwardedFrom(raw.forwardedFrom),
      };
    case 'stored-message-meta':
      if (!isStr(raw.messageId, 128) || !isStr(raw.senderName, 64)) return null;
      return {
        type: 'stored-message-meta',
        messageId: raw.messageId,
        senderName: raw.senderName,
        isPinned: raw.isPinned === true,
        reactions: sanitizeReactions(raw.reactions),
        expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined,
      };
    case 'history-cleared':
      if (!isStr(raw.senderName, 64)) return null;
      return { type: 'history-cleared', senderName: raw.senderName, expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined, historyEpoch: epochField(raw.historyEpoch) };
    case 'poll-update':
      if (!isStr(raw.pollId, 128) || !Array.isArray(raw.votes)) return null;
      return {
        type: 'poll-update',
        pollId: raw.pollId,
        // Index-preserving: filtering shifted votes[i] onto wrong options.
        votes: raw.votes.slice(0, 50).map((n) => (isNum(n) ? n : 0)),
        totalVotes: isNum(raw.totalVotes) ? raw.totalVotes : 0,
        version: isNum(raw.version) ? raw.version : undefined,
      };
    case 'stored-receipts': {
      if (!Array.isArray(raw.updates)) return null;
      const updates = raw.updates.slice(0, 250).flatMap((u) => {
        if (!isRec(u) || !isStr(u.messageId, 128)) return [];
        const clean = sanitizeReceipts(u);
        return [{ messageId: u.messageId, delivered: clean.delivered, read: clean.read }];
      });
      return { type: 'stored-receipts', updates, expiresAt: isNum(raw.expiresAt) ? raw.expiresAt : undefined };
    }
    case 'approval-update': {
      if (!isStr(raw.approvalId, 128)) return null;
      const d = isRec(raw.decision) ? raw.decision : null;
      return {
        type: 'approval-update',
        approvalId: raw.approvalId,
        decision: d && isStr(d.action, 32) && isStr(d.by, 64)
          ? { action: d.action, by: d.by, at: isNum(d.at) ? d.at : 0, note: isStr(d.note, 500) ? d.note : '' }
          : null,
        version: isNum(raw.version) ? raw.version : undefined,
      };
    }
    case 'room-expired':
      return { type: 'room-expired', message: isStr(raw.message, 500) ? raw.message : 'Room expired.' };
    default:
      return null;
  }
}

export function useRoomSocket({
  roomCode,
  participantId,
  displayName,
  onExpired,
  onError,
  storedChat = false,
}: UseRoomSocketOptions) {
  const [status, setStatusState] = useState<ConnectionStatus>('connecting');
  const [participants, setParticipantsState] = useState<Participant[]>([]);
  const [timeline, setTimelineState] = useState<TimelineItem[]>([]);
  const [peerTyping, setPeerTyping] = useState<string | null>(null);
  const [peerLastSeen, setPeerLastSeen] = useState<number | null>(null);
  const [blockedParticipantIds, setBlockedState] = useState<Set<string>>(new Set());
  const [errorBanner, setErrorBannerState] = useState<string | null>(null);
  const [expiresAt, setExpiresAtState] = useState<number>(Date.now() + 15 * 60 * 1000);
  const [roomMode, setRoomModeState] = useState<RoomMode>('private');
  const [maxParticipants, setMaxParticipants] = useState<number>(2);
  const [disappearingTtlMs, setDisappearingTtlState] = useState<number>(0);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  // False until the first stored-history fetch settles: the chat must
  // never claim "No messages yet" while history is still loading
  // (Abhishek real-user bug, 2026-12-19 evening).
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [callState, setCallStateState] = useState<CallState>('idle');
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [callDuration, setCallDuration] = useState(0);

  const statusRef = useRef<ConnectionStatus>('connecting');
  const participantsRef = useRef<Participant[]>([]);
  const timelineRef = useRef<TimelineItem[]>([]);
  const blockedRef = useRef<Set<string>>(new Set());
  const roomModeRef = useRef<RoomMode>('private');
  const disappearingTtlRef = useRef(0);
  const callStateRef = useRef<CallState>('idle');
  const socketRef = useRef<WebSocket | null>(null);
  const socketGenerationRef = useRef(0);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastPongAtRef = useRef(Date.now());
  const joinedRef = useRef(false);
  const terminalRef = useRef(false);
  const manualLeaveRef = useRef(false);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const displayNameRef = useRef(displayName);
  displayNameRef.current = displayName;
  const storedChatRef = useRef(storedChat);
  storedChatRef.current = storedChat;

  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const seenOrderRef = useRef<string[]>([]);
  const pendingEncryptedRef = useRef<Map<string, Array<{ frame: MessageFrame; attempts: number }>>>(new Map());
  const inboundQueueRef = useRef<Promise<void>>(Promise.resolve());
  const unreadReceivedRef = useRef<Map<string, string>>(new Map());
  const pendingHistoryRef = useRef<Set<string>>(new Set());
  const typingUsersRef = useRef<Map<string, { name: string; timer: ReturnType<typeof setTimeout> }>>(new Map());
  const sendSeqRef = useRef(0);
  const inboundDepthRef = useRef(0);
  const hasConnectedOnceRef = useRef(false);
  const roomKeyRef = useRef<string | null>(null);
  const historyCursorRef = useRef<string | null>(null);
  /** Clear-history generation last seen from server (null = unknown). */
  const historyEpochRef = useRef<number | null>(null);
  const historyLoadingRef = useRef(false);
  const roomCodeRef = useRef(roomCode);
  roomCodeRef.current = roomCode;
  const unverifiedWarnedRef = useRef<Set<string>>(new Set());
  // Receipts + outbox (v1.2.60): members = tick denominator,
  // readReceiptsOn = my reciprocal privacy as the server enforces it.
  const membersRef = useRef<string[]>([]);
  const readReceiptsOnRef = useRef(true);
  const receiptCursorRef = useRef<{ delivered: string; read: string }>({ delivered: '', read: '' });
  const outboxRef = useRef<OutboxItem[] | null>(null);
  const outboxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outboxFlushingRef = useRef(false);
  const joinedOnceRef = useRef(false);
  const lastTypingSentAtRef = useRef(0);
  const typingSentRef = useRef(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const iceQueueRef = useRef<RTCIceCandidateInit[]>([]);
  const remoteDescriptionSetRef = useRef(false);
  const callTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const incomingOfferRef = useRef<{ sdp: string; senderId: string; callId?: string } | null>(null);
  const callPeerIdRef = useRef<string | null>(null);
  const callIdRef = useRef<string | null>(null);
  const callGenerationRef = useRef(0);
  const callTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const callDisconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const crypto = useCryptoSession(roomCode);
  const cryptoRef = useRef(crypto);
  cryptoRef.current = crypto;

  const setStatus = useCallback((next: ConnectionStatus) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const setParticipants = useCallback((next: Participant[]) => {
    participantsRef.current = next;
    setParticipantsState(next);
  }, []);

  const updateTimeline = useCallback((updater: (prev: TimelineItem[]) => TimelineItem[]) => {
    // Bounded timeline: long rooms must not degrade quadratically or OOM.
    const next = updater(timelineRef.current).slice(-MAX_TIMELINE_ITEMS);
    timelineRef.current = next;
    setTimelineState(next);
    return next;
  }, []);


  // Stored attachment download with visible state: a failure marks the
  // bubble (name/size + Retry) instead of silently leaving it empty.
  type StoredMeta = { name: string; size: number; type: string; ref: string; chunks: number; binary?: boolean; poster?: string; durationSec?: number; sha256?: string };
  const loadStoredAttachments = useCallback((messageId: string, metas: StoredMeta[], code: string) => {
    if (!metas.length) return;
    // Seed placeholders so bundle order/count is visible immediately;
    // binary files stream, legacy inline files download into place.
    updateTimeline((prev) => prev.map((i) => {
      if (i.kind !== 'message' || i.id !== messageId) return i;
      const seeded = metas.map((att) => att.binary
        ? { name: att.name, size: att.size, type: att.type, dataUrl: '',
            streamUrl: attachmentStreamUrl(code, att.ref),
            posterDataUrl: att.poster, durationSec: att.durationSec, sha256: att.sha256 }
        : { name: att.name, size: att.size, type: att.type, dataUrl: '' });
      return { ...i, attachment: seeded[0], attachments: metas.length > 1 ? seeded : i.attachments,
        pendingAttachment: metas[0], pendingAttachments: metas, attachmentLoadFailed: false };
    }));
    metas.forEach((att, idx) => {
      if (att.binary) return;
      void getStoredAttachment(code, att.ref, att.chunks).then((dataUrl) => {
        if (roomCodeRef.current !== code) return;
        updateTimeline((prev) => prev.map((i) => {
          if (i.kind !== 'message' || i.id !== messageId) return i;
          const filled = { name: att.name, size: att.size, type: att.type, dataUrl };
          const list = i.attachments?.length ? [...i.attachments] : undefined;
          if (list) list[idx] = filled;
          return { ...i, attachment: idx === 0 ? filled : i.attachment,
            attachments: list, attachmentLoadFailed: false };
        }));
      }).catch(() => {
        if (roomCodeRef.current !== code) return;
        updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId
          ? { ...i, attachmentLoadFailed: true } : i));
      });
    });
  }, [updateTimeline]);
  const loadStoredAttachment = useCallback((messageId: string, att: StoredMeta, code: string) => {
    loadStoredAttachments(messageId, [att], code);
  }, [loadStoredAttachments]);

  const retryAttachmentLoad = useCallback((messageId: string) => {
    const message = timelineRef.current.find((i): i is TimelineItem & ChatMessage => i.kind === 'message' && i.id === messageId);
    if (message?.pendingAttachments?.length) {
      loadStoredAttachments(messageId, message.pendingAttachments, roomCodeRef.current);
      return;
    }
    if (!message?.pendingAttachment || message.attachment) return;
    loadStoredAttachment(messageId, message.pendingAttachment, roomCodeRef.current);
  }, [loadStoredAttachment, loadStoredAttachments]);

  const setTimeline = useCallback(
    (next: TimelineItem[]) => {
      const capped = next.slice(-MAX_TIMELINE_ITEMS);
      timelineRef.current = capped;
      setTimelineState(capped);
    },
    []
  );

  /** Local clear after HTTP clear-history succeeds (socket may be down;
      the broadcast echo alone left the initiator's timeline stale). */
  const clearTimelineLocally = useCallback(() => {
    setTimeline([]);
    setHistoryLoaded(true);
    historyCursorRef.current = null;
    setHasMoreHistory(false);
    seenMessageIdsRef.current.clear();
    seenOrderRef.current = [];
    // Pre-clear frames queued for key-exchange replay / history sync /
    // unread acks must not resurrect cleared messages after a clear.
    pendingEncryptedRef.current.clear();
    pendingHistoryRef.current.clear();
    unreadReceivedRef.current.clear();
    receiptCursorRef.current = { delivered: '', read: '' };
    // Queued unsent messages die with a clear too: flushing them
    // afterwards would resurrect the cleared chat.
    try {
      const owner = displayNameRef.current.toLowerCase();
      const raw = JSON.parse(safeGet('local', 'voidchat-outbox') || '[]') as unknown;
      const kept = normalizeOutbox(raw, owner).items.filter((i) => i.roomCode !== roomCodeRef.current);
      outboxRef.current = kept;
      safeSet('local', 'voidchat-outbox', JSON.stringify(kept));
    } catch { /* storage unavailable: in-memory queue still drops below */ outboxRef.current = (outboxRef.current || []).filter((i) => i.roomCode !== roomCodeRef.current); }
  }, [setTimeline]);

  /** Epoch gate (v1.2.23): returns true when the incoming epoch is
   *  STALE (older than known) and the frame/page must be dropped.
   *  A newer epoch means history was cleared while we were away:
   *  drop the local timeline + inbox preview, then accept. */
  const applyHistoryEpoch = useCallback((epoch: number | undefined): boolean => {
    if (epoch === undefined) return false;
    const known = historyEpochRef.current;
    if (known === null) { historyEpochRef.current = epoch; return false; }
    if (epoch < known) return true;
    if (epoch > known) {
      historyEpochRef.current = epoch;
      clearTimelineLocally();
      try { window.dispatchEvent(new CustomEvent('voidchat-history-cleared', { detail: roomCodeRef.current })); } catch { /* non-browser */ }
    }
    return false;
  }, [clearTimelineLocally]);

  const setRoomMode = useCallback((next: RoomMode) => {
    roomModeRef.current = next;
    setRoomModeState(next);
  }, []);

  const setDisappearingTtl = useCallback((next: number) => {
    disappearingTtlRef.current = next;
    setDisappearingTtlState(next);
  }, []);

  const setCallState = useCallback((next: CallState) => {
    callStateRef.current = next;
    setCallStateState(next);
  }, []);

  const showError = useCallback((message: string, sticky = false) => {
    setErrorBannerState(message);
    onErrorRef.current?.(message);
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    if (!sticky) {
      errorTimerRef.current = setTimeout(() => setErrorBannerState(null), 6000);
    }
  }, []);

  /** Full per-room state reset: nothing from a previous room may render,
      send, or decrypt in the next one (cross-room leak guard). */
  const resetRoomState = useCallback(() => {
    setTimeline([]);
    setParticipants([]);
    blockedRef.current = new Set();
    setBlockedState(new Set());
    seenMessageIdsRef.current.clear();
    seenOrderRef.current = [];
    pendingEncryptedRef.current.clear();
    pendingHistoryRef.current.clear();
    unreadReceivedRef.current.clear();
    for (const entry of typingUsersRef.current.values()) clearTimeout(entry.timer);
    typingUsersRef.current.clear();
    setPeerTyping(null);
    setPeerLastSeen(null);
    historyCursorRef.current = null;
    historyEpochRef.current = null;
    historyLoadingRef.current = false;
    setHasMoreHistory(false);
    setLoadingOlderHistory(false);
    setHistoryLoaded(false);
    setErrorBannerState(null);
    setDisappearingTtl(0);
    unverifiedWarnedRef.current.clear();
    membersRef.current = [];
    receiptCursorRef.current = { delivered: '', read: '' };
    joinedOnceRef.current = false;
    cryptoRef.current.resetCrypto();
  }, [setDisappearingTtl, setParticipants, setTimeline]);

  const addSystem = useCallback(
    (content: string) => {
      updateTimeline((prev) => [
        ...prev,
        { kind: 'system', id: randomId('sys'), type: 'system', content, timestamp: Date.now() },
      ]);
    },
    [updateTimeline]
  );

  const updateExpiresAt = useCallback((value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      setExpiresAtState(value);
    }
  }, []);

  const markSeen = useCallback((messageId: string) => {
    if (seenMessageIdsRef.current.has(messageId)) return;
    seenMessageIdsRef.current.add(messageId);
    seenOrderRef.current.push(messageId);
    if (seenOrderRef.current.length > MAX_SEEN_IDS) {
      const oldest = seenOrderRef.current.splice(0, seenOrderRef.current.length - MAX_SEEN_IDS);
      for (const id of oldest) seenMessageIdsRef.current.delete(id);
    }
  }, []);

  const sendFrame = useCallback((msg: ClientMessage): boolean => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }, []);


  // ---- Delivery/read ticks + offline outbox (v1.2.60) ----
  const myUsername = useCallback(() => displayNameRef.current.toLowerCase(), []);
  const receiptOthers = useCallback((): string[] =>
    membersRef.current.filter((u) => u !== myUsername()), [myUsername]);

  /** Recompute one own stored message's tick from its receipts. */
  const applyStoredTick = useCallback(<T extends ChatMessage>(message: T): T => {
    const others = receiptOthers().length ? receiptOthers() : (message.receiptOthers || []);
    const base = message.status || 'sent';
    const status = computeTickStatus({
      base: base === 'partial' ? 'sent' : base,
      others,
      receipts: message.receipts,
      readReceiptsOn: readReceiptsOnRef.current,
    });
    return { ...message, status, receiptOthers: others } as T;
  }, [receiptOthers]);

  /** Members/privacy arrived (room-state or history): retick own bubbles. */
  const setReceiptContext = useCallback((members?: string[], readReceiptsOn?: boolean) => {
    let changed = false;
    if (members && members.length) { membersRef.current = members; changed = true; }
    if (typeof readReceiptsOn === 'boolean') { readReceiptsOnRef.current = readReceiptsOn; changed = true; }
    if (!changed || !storedChatRef.current) return;
    updateTimeline((prev) => prev.map((item) =>
      item.kind === 'message' && item.senderName.toLowerCase() === myUsername()
        ? applyStoredTick(item) : item));
  }, [applyStoredTick, myUsername, updateTimeline]);

  const sendStoredReceipt = useCallback((kind: 'delivered' | 'read', messageId: string) => {
    if (!storedChatRef.current || !messageId) return;
    if (kind === 'read' && !readReceiptsOnRef.current) return; // reciprocal privacy
    const cursor = receiptCursorRef.current;
    if (cursor[kind] === messageId) return;
    if (kind === 'delivered' && cursor.read === messageId) return;
    cursor[kind] = messageId;
    const frame: ClientMessage = {
      type: 'stored-receipt', roomCode: roomCodeRef.current, senderId: participantId, kind, messageId,
    };
    if (joinedRef.current && sendFrame(frame)) return;
    // Socket down: HTTP twin. Failure clears the cursor so the next
    // visibility/timeline change retries instead of losing the stamp.
    void postReceipt(roomCodeRef.current, kind, messageId).catch(() => {
      if (receiptCursorRef.current[kind] === messageId) receiptCursorRef.current[kind] = '';
    });
  }, [participantId, sendFrame]);

  /** Stamp delivered (and read, when actually looking) up to the
   *  newest incoming message. Cursor semantics cover older ones. */
  const maybeSendReceipts = useCallback(() => {
    if (!storedChatRef.current) return;
    const me = myUsername();
    let latest: ChatMessage | undefined;
    for (let i = timelineRef.current.length - 1; i >= 0; i -= 1) {
      const item = timelineRef.current[i];
      if (item.kind === 'message' && !item.isDeleted && item.senderName.toLowerCase() !== me) {
        latest = item;
        break;
      }
    }
    if (!latest) return;
    sendStoredReceipt('delivered', latest.id);
    const active = typeof document === 'undefined'
      || (!document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus()));
    if (active) sendStoredReceipt('read', latest.id);
  }, [myUsername, sendStoredReceipt]);

  // Coming back to the tab/chat is the read moment: re-stamp read
  // receipts then, not only when a new message happens to arrive
  // (a chat opened while unfocused otherwise never turned blue).
  useEffect(() => {
    const onVisible = () => { if (!document.hidden) maybeSendReceipts(); };
    const onFocus = () => maybeSendReceipts();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [maybeSendReceipts]);

  const loadOutbox = useCallback((): OutboxItem[] => {
    const owner = myUsername();
    if (outboxRef.current && outboxRef.current.every((i) => i.owner === owner)) return outboxRef.current;
    let items: OutboxItem[] = [];
    try {
      items = normalizeOutbox(JSON.parse(safeGet('local', 'voidchat-outbox') || '[]') as unknown, owner).items;
    } catch { items = []; }
    outboxRef.current = items;
    return items;
  }, [myUsername]);

  const persistOutbox = useCallback((items: OutboxItem[]) => {
    outboxRef.current = items;
    // Best effort: quota (big queued files) must not kill the queue —
    // the in-memory copy still auto-retries this session.
    safeSet('local', 'voidchat-outbox', JSON.stringify(items));
  }, []);

  const scheduleOutboxTimerRef = useRef<() => void>(() => undefined);
  const flushOutbox = useCallback(async (): Promise<void> => {
    if (!storedChatRef.current || outboxFlushingRef.current) return;
    const code = roomCodeRef.current;
    const due = dueOutboxItems(loadOutbox(), code, Date.now());
    if (!due.length) { scheduleOutboxTimerRef.current(); return; }
    outboxFlushingRef.current = true;
    try {
      for (const item of due) {
        if (roomCodeRef.current !== code) break;
        try {
          await postStoredMessage(code, {
            messageId: item.id, senderId: participantId, senderName: displayNameRef.current,
            text: item.text, timestamp: item.timestamp, attachment: item.attachment,
            isVoiceNote: item.isVoiceNote, voiceDurationSec: item.voiceDurationSec,
            replyToId: item.replyToId,
          });
          persistOutbox(removeOutbox(loadOutbox(), item.id));
          updateTimeline((prev) => prev.map((i) =>
            i.kind === 'message' && i.id === item.id
              ? applyStoredTick({ ...i, status: 'sent' as const, failedRecipientIds: [] }) : i));
        } catch (err) {
          const retryable = isRetryableSendError(err instanceof ApiError ? err.status : undefined);
          const failed = failOutboxItem(item, Date.now(), retryable);
          persistOutbox(loadOutbox().map((i) => (i.id === item.id ? failed : i)));
          updateTimeline((prev) => prev.map((i) =>
            i.kind === 'message' && i.id === item.id
              ? { ...i, status: failed.state === 'failed' ? 'failed' as const : 'sending' as const } : i));
          if (failed.state === 'failed') {
            showError('A queued message could not be sent. Tap Retry on it to try again.');
          }
          break; // network likely down: stop, timer/online will resume
        }
      }
    } finally {
      outboxFlushingRef.current = false;
      scheduleOutboxTimerRef.current();
    }
  }, [applyStoredTick, loadOutbox, participantId, persistOutbox, showError, updateTimeline]);

  const scheduleOutboxTimer = useCallback(() => {
    if (outboxTimerRef.current) clearTimeout(outboxTimerRef.current);
    const pending = loadOutbox().filter(
      (i) => i.roomCode === roomCodeRef.current && i.state === 'pending');
    if (!pending.length) return;
    const next = Math.min(...pending.map((i) => i.nextRetryAt));
    const delay = Math.min(60_000, Math.max(500, next - Date.now()));
    outboxTimerRef.current = setTimeout(() => { void flushOutbox(); }, delay);
  }, [flushOutbox, loadOutbox]);
  scheduleOutboxTimerRef.current = scheduleOutboxTimer;

  /** Queue a failed stored send for auto-retry. False = queue full. */
  const queueOutbox = useCallback((item: OutboxItem): boolean => {
    const next = enqueueOutbox(loadOutbox(), item);
    if (!next) return false;
    persistOutbox(next);
    scheduleOutboxTimer();
    return true;
  }, [loadOutbox, persistOutbox, scheduleOutboxTimer]);

  /** Pending bubbles survive reload: restore this room's queue into
   *  the timeline (clock, or failed+Retry), then try to flush. */
  const restoreOutboxBubbles = useCallback(() => {
    if (!storedChatRef.current) return;
    const code = roomCodeRef.current;
    const mine = loadOutbox().filter((i) => i.roomCode === code);
    if (mine.length) {
      updateTimeline((prev) => {
        const have = new Set(prev.filter((i) => i.kind === 'message').map((i) => i.id));
        const fresh: TimelineItem[] = mine.filter((i) => !have.has(i.id)).map((i) => ({
          kind: 'message' as const, id: i.id, senderId: participantId,
          senderName: displayNameRef.current, text: i.text || undefined,
          attachment: i.attachment, messageType: i.attachment ? 'file' as const : 'text' as const,
          timestamp: i.timestamp, isOwn: true,
          status: i.state === 'failed' ? 'failed' as const : 'sending' as const,
          forwardedFrom: null, replyTo: i.replyTo, reactions: {},
          isVoiceNote: Boolean(i.isVoiceNote), voiceDurationSec: i.voiceDurationSec,
          receiptOthers: receiptOthers(),
        }));
        return fresh.length ? [...prev, ...fresh].sort((a, b) => a.timestamp - b.timestamp) : prev;
      });
    }
    void flushOutbox();
  }, [flushOutbox, loadOutbox, participantId, receiptOthers, updateTimeline]);

  // Assigned after ingestHistoryPage exists: reconnect resync so a
  // live message missed while the socket was down (or room-full)
  // still lands without reload.
  const resyncHistoryRef = useRef<() => void>(() => undefined);

  const sendKeyExchange = useCallback(
    async (recipientId?: string): Promise<boolean> => {
      try {
        const publicKey = await cryptoRef.current.initializeSession();
        return sendFrame({
          type: 'key-exchange',
          roomCode,
          senderId: participantId,
          ...(recipientId ? { recipientId } : {}),
          publicKey,
        });
      } catch {
        return false;
      }
    },
    [participantId, roomCode, sendFrame]
  );

  /**
   * Encrypts and dispatches one payload to current unblocked participants
   * (or an explicit recipient subset). All envelopes are encrypted before
   * any is sent, and the result distinguishes full / partial / no delivery.
   */
  const sendEncryptedPayload = useCallback(
    async (
      payload: EncryptedInnerPayload,
      messageId: string,
      opts?: { recipientId?: string; recipientIds?: string[]; timestamp?: number }
    ): Promise<SendResult> => {
      const currentOthers = participantsRef.current
        .map((p) => p.id)
        .filter((id) => id !== participantId && !blockedRef.current.has(id));
      const requested = opts?.recipientIds || (opts?.recipientId ? [opts.recipientId] : currentOthers);
      const recipientIds: string[] = Array.from(new Set<string>(requested)).filter(
        (id) => id !== participantId && currentOthers.includes(id)
      );
      if (recipientIds.length === 0) {
        return { ok: false, sentRecipientIds: [], failedRecipientIds: requested, recipientIds };
      }

      const missing: string[] = recipientIds.filter((id) => !cryptoRef.current.hasPeerKey(id));
      const targets: string[] = recipientIds.filter((id) => cryptoRef.current.hasPeerKey(id));
      if (targets.length === 0) {
        return { ok: false, sentRecipientIds: [], failedRecipientIds: recipientIds, recipientIds };
      }

      const timestamp = opts?.timestamp ?? Date.now();
      // Monotonic seq bound into AAD. The relay does not yet pass `seq`
      // through, so seq === timestamp: receivers bind the same value from
      // the frame, and a relay cannot retime/replay under a new timestamp.
      sendSeqRef.current = Math.max(sendSeqRef.current + 1, timestamp);
      const seq = timestamp;
      const aad: AadMetadata = {
        version: 2,
        roomCode,
        senderId: participantId,
        messageId,
        seq,
        type: 'message',
      };
      const payloadString = JSON.stringify(payload);
      const socketGeneration = socketGenerationRef.current;

      let envelopes: Array<{ recipientId: string; frame: ClientMessage }>;
      try {
        envelopes = await Promise.all(
          targets.map(async (recipientId) => {
            const { ciphertext, iv } = await cryptoRef.current.encrypt(payloadString, aad, recipientId);
            const frame: ClientMessage =
              roomModeRef.current === 'group'
                ? {
                    type: 'message',
                    roomCode,
                    senderId: participantId,
                    recipientId,
                    messageId,
                    iv,
                    ciphertext,
                    timestamp,
                    seq,
                    // Group: word-to-word server storage for documentation
                    // (owner decision; NOT zero-knowledge). Attached to
                    // every envelope here, stripped after the first
                    // successful send below so plaintext crosses once.
                    ...('text' in payload && typeof payload.text === 'string' && payload.text
                      ? { plainText: payload.text }
                      : {}),
                  }
                : {
                    type: 'message',
                    roomCode,
                    senderId: participantId,
                    messageId,
                    iv,
                    ciphertext,
                    timestamp,
                    seq,
                  };
            return { recipientId, frame };
          })
        );
      } catch {
        return { ok: false, sentRecipientIds: [], failedRecipientIds: recipientIds, recipientIds };
      }

      // Socket may have been replaced (reconnect/room switch) while we
      // were encrypting — never write envelopes to the wrong socket.
      if (socketGenerationRef.current !== socketGeneration) {
        return { ok: false, sentRecipientIds: [], failedRecipientIds: recipientIds, recipientIds };
      }
      const sentRecipientIds: string[] = [];
      const failedRecipientIds: string[] = [...missing];
      let plainTextSent = false;
      for (const { recipientId, frame } of envelopes) {
        if (plainTextSent && frame.type === 'message') delete frame.plainText;
        if (sendFrame(frame)) {
          sentRecipientIds.push(recipientId);
          if (frame.type === 'message' && frame.plainText) plainTextSent = true;
        } else failedRecipientIds.push(recipientId);
      }
      return {
        ok: failedRecipientIds.length === 0 && sentRecipientIds.length === recipientIds.length,
        sentRecipientIds,
        failedRecipientIds,
        recipientIds,
      };
    },
    [participantId, roomCode, sendFrame]
  );

  const sendAck = useCallback(
    async (kind: 'delivery_ack' | 'read_ack', targetMessageId: string, recipientId: string) => {
      if (blockedRef.current.has(recipientId)) return;
      // Reciprocal read-receipt privacy (v1.2.60): off = never send
      // read acks (delivered acks still go, WhatsApp behaviour).
      if (kind === 'read_ack' && !readReceiptsOnRef.current) return;
      const payload: EncryptedInnerPayload =
        kind === 'delivery_ack'
          ? {
              version: 2,
              kind,
              messageId: targetMessageId,
              deliveredTo: participantId,
              timestamp: Date.now(),
            }
          : {
              version: 2,
              kind,
              messageId: targetMessageId,
              readBy: participantId,
              timestamp: Date.now(),
            };
      await sendEncryptedPayload(payload, randomId(kind === 'delivery_ack' ? 'dack' : 'rack'), {
        recipientId,
      }).catch(() => undefined);
    },
    [participantId, sendEncryptedPayload]
  );

  /**
   * Sends previous text chat to a late joiner, encrypted pairwise.
   * Only the oldest existing participant sends, so the new participant
   * gets one copy; attachments, view-once, deleted and expired messages
   * are never included. Server stores no history.
   */
  const sendHistoryTo = useCallback(
    async (recipientId: string) => {
      // Stored (cloud) chats: the server history is the only source of
      // truth. Peer history_sync there only injects unverified copies
      // (and resurrects messages outside the loaded server page), so
      // it runs solely on the encrypted ad-hoc route.
      if (storedChatRef.current) return;
      const others = participantsRef.current.filter((p) => p.id !== recipientId);
      const oldest = [...others].sort((a, b) => a.joinedAt - b.joinedAt)[0];
      if (!oldest || oldest.id !== participantId) return;
      const now = Date.now();
      const messages = timelineRef.current
        .filter(
          (item): item is Extract<TimelineItem, { kind: 'message' }> =>
            item.kind === 'message' &&
            Boolean(item.text) &&
            !item.isDeleted &&
            !item.isViewOnce &&
            !item.isUnverifiedHistory &&
            !blockedRef.current.has(item.senderId) &&
            // Only current-generation messages sync; cleared ones never do.
            (historyEpochRef.current === null || (item.historyEpoch ?? 0) === historyEpochRef.current) &&
            !(item.expiresAt && item.expiresAt <= now)
        )
        .slice(-100)
        .map((item) => ({
          messageId: item.id,
          senderId: item.senderId,
          senderName: item.senderName,
          text: (item.text || '').slice(0, MAX_TEXT_LENGTH),
          timestamp: item.timestamp,
          isEdited: item.isEdited,
          isPinned: item.isPinned,
          historyEpoch: item.historyEpoch ?? historyEpochRef.current ?? undefined,
          forwardedFrom: item.forwardedFrom,
        }));
      if (messages.length === 0) return;
      await sendEncryptedPayload(
        { version: 2, kind: 'history_sync', historyEpoch: historyEpochRef.current ?? undefined, messages },
        randomId('hist'),
        { recipientId }
      ).catch(() => undefined);
    },
    [participantId, sendEncryptedPayload]
  );

  const isDocumentActive = useCallback(
    () =>
      typeof document === 'undefined' ||
      (!document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus())),
    []
  );

  const cleanupCall = useCallback(
    (nextState: CallState = 'idle') => {
      callGenerationRef.current += 1;
      const generation = callGenerationRef.current;
      if (callTimerRef.current) clearInterval(callTimerRef.current);
      if (callTimeoutRef.current) clearTimeout(callTimeoutRef.current);
      if (callDisconnectTimerRef.current) clearTimeout(callDisconnectTimerRef.current);
      callTimerRef.current = null;
      callTimeoutRef.current = null;
      callDisconnectTimerRef.current = null;
      try {
        pcRef.current?.close();
      } catch {
        // ignore
      }
      pcRef.current = null;
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
      iceQueueRef.current = [];
      remoteDescriptionSetRef.current = false;
      incomingOfferRef.current = null;
      callPeerIdRef.current = null;
      callIdRef.current = null;
      setRemoteStream(null);
      setIsMuted(false);
      setCallDuration(0);
      setCallState(nextState);
      if (nextState === 'ended') {
        setTimeout(() => {
          if (callGenerationRef.current === generation && callStateRef.current === 'ended') {
            setCallState('idle');
          }
        }, 1500);
      }
    },
    [setCallState]
  );

  const sendCallSignal = useCallback(
    async (
      signalType: 'offer' | 'answer' | 'ice_candidate' | 'hangup' | 'reject',
      peerId: string,
      extra?: { sdp?: string; candidate?: RTCIceCandidateInit; callId?: string }
    ): Promise<boolean> => {
      const payload: EncryptedInnerPayload = {
        version: 2,
        kind: 'webrtc_signal',
        signalType,
        callId: extra?.callId || callIdRef.current || undefined,
        sdp: extra?.sdp,
        candidate: extra?.candidate,
        senderId: participantId,
        timestamp: Date.now(),
      };
      const result = await sendEncryptedPayload(payload, randomId('rtc'), { recipientId: peerId });
      return result.ok;
    },
    [participantId, sendEncryptedPayload]
  );

  const startCallTimer = useCallback(() => {
    if (callTimerRef.current) return;
    setCallDuration(0);
    callTimerRef.current = setInterval(() => setCallDuration((prev) => prev + 1), 1000);
  }, []);

  const createPeerConnection = useCallback(
    (peerId: string, generation: number): RTCPeerConnection => {
      // STUN only: calls behind symmetric NAT will fail without a TURN
      // server (future infra), and STUN lookups expose the client IP to
      // Google. Signaling + DTLS fingerprints stay inside E2EE.
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      });
      pc.onicecandidate = (event) => {
        if (event.candidate && callGenerationRef.current === generation) {
          void sendCallSignal('ice_candidate', peerId, {
            candidate: event.candidate.toJSON(),
          });
        }
      };
      pc.ontrack = (event) => {
        if (callGenerationRef.current !== generation) return;
        const [stream] = event.streams;
        if (stream) setRemoteStream(stream);
      };
      pc.onconnectionstatechange = () => {
        if (callGenerationRef.current !== generation) return;
        if (pc.connectionState === 'connected') {
          if (callDisconnectTimerRef.current) clearTimeout(callDisconnectTimerRef.current);
          if (callTimeoutRef.current) clearTimeout(callTimeoutRef.current);
          setCallState('connected');
          startCallTimer();
        } else if (pc.connectionState === 'disconnected') {
          if (callDisconnectTimerRef.current) clearTimeout(callDisconnectTimerRef.current);
          callDisconnectTimerRef.current = setTimeout(() => {
            if (callGenerationRef.current === generation) {
              showError('Call connection lost.');
              cleanupCall('ended');
            }
          }, 5000);
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (callStateRef.current !== 'idle' && callStateRef.current !== 'ended') {
            showError('Call connection failed.');
            cleanupCall('ended');
          }
        }
      };
      pcRef.current = pc;
      return pc;
    },
    [cleanupCall, sendCallSignal, setCallState, showError, startCallTimer]
  );

  const flushIceQueue = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc || !remoteDescriptionSetRef.current) return;
    const queued = iceQueueRef.current.splice(0);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // stale candidate from a previous negotiation
      }
    }
  }, []);

  const armCallTimeout = useCallback(
    (generation: number, peerId: string, signal: 'hangup' | 'reject') => {
      if (callTimeoutRef.current) clearTimeout(callTimeoutRef.current);
      callTimeoutRef.current = setTimeout(() => {
        if (callGenerationRef.current !== generation) return;
        if (callStateRef.current === 'calling' || callStateRef.current === 'incoming') {
          void sendCallSignal(signal, peerId);
          showError('Call timed out.');
          cleanupCall('ended');
        }
      }, 45_000);
    },
    [cleanupCall, sendCallSignal, showError]
  );

  const startCall = useCallback(async () => {
    if (roomModeRef.current !== 'private') {
      showError('Voice calls are available in private rooms only.');
      return;
    }
    if (callStateRef.current !== 'idle') return;
    const peer = participantsRef.current.find((p) => p.id !== participantId);
    if (!peer || blockedRef.current.has(peer.id) || !cryptoRef.current.hasPeerKey(peer.id)) {
      showError('Peer is not ready for a call yet.');
      return;
    }
    const generation = ++callGenerationRef.current;
    callPeerIdRef.current = peer.id;
    callIdRef.current = randomId('call');
    setCallState('calling');
    armCallTimeout(generation, peer.id, 'hangup');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (callGenerationRef.current !== generation) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      localStreamRef.current = stream;
      const pc = createPeerConnection(peer.id, generation);
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      const offer = await pc.createOffer();
      if (callGenerationRef.current !== generation) return;
      await pc.setLocalDescription(offer);
      const sent = await sendCallSignal('offer', peer.id, { sdp: offer.sdp || '' });
      if (!sent && callGenerationRef.current === generation) {
        showError('Could not reach peer for the call.');
        cleanupCall('ended');
      }
    } catch {
      if (callGenerationRef.current === generation) {
        showError('Microphone access is required for voice calls.');
        cleanupCall('ended');
      }
    }
  }, [armCallTimeout, cleanupCall, createPeerConnection, participantId, sendCallSignal, setCallState, showError]);

  const acceptCall = useCallback(async () => {
    const incoming = incomingOfferRef.current;
    if (!incoming || callStateRef.current !== 'incoming') return;
    const generation = ++callGenerationRef.current;
    callPeerIdRef.current = incoming.senderId;
    callIdRef.current = incoming.callId || callIdRef.current;
    // Re-arm with the NEW generation: the incoming-ring timeout was armed
    // under the old one, so without this a never-connecting accepted call
    // would keep the mic live forever. 'connected' clears it.
    armCallTimeout(generation, incoming.senderId, 'hangup');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (callGenerationRef.current !== generation) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      localStreamRef.current = stream;
      const pc = createPeerConnection(incoming.senderId, generation);
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      await pc.setRemoteDescription({ type: 'offer', sdp: incoming.sdp });
      remoteDescriptionSetRef.current = true;
      await flushIceQueue();
      const answer = await pc.createAnswer();
      if (callGenerationRef.current !== generation) return;
      await pc.setLocalDescription(answer);
      const sent = await sendCallSignal('answer', incoming.senderId, { sdp: answer.sdp || '' });
      if (!sent && callGenerationRef.current === generation) {
        showError('Could not reach peer for the call.');
        cleanupCall('ended');
      }
      // Stay in 'incoming' until the peer connection actually connects;
      // onconnectionstatechange promotes to 'connected' and starts timer.
    } catch {
      if (callGenerationRef.current === generation) {
        showError('Microphone access is required for voice calls.');
        void sendCallSignal('reject', incoming.senderId);
        cleanupCall('ended');
      }
    }
  }, [armCallTimeout, cleanupCall, createPeerConnection, flushIceQueue, sendCallSignal, showError]);

  const rejectCall = useCallback(() => {
    const peerId = callPeerIdRef.current || incomingOfferRef.current?.senderId;
    if (peerId) void sendCallSignal('reject', peerId);
    cleanupCall('ended');
  }, [cleanupCall, sendCallSignal]);

  const endCall = useCallback(() => {
    const peerId = callPeerIdRef.current;
    if (peerId && callStateRef.current !== 'idle') void sendCallSignal('hangup', peerId);
    cleanupCall('ended');
  }, [cleanupCall, sendCallSignal]);

  const toggleMute = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const nextMuted = !isMuted;
    stream.getAudioTracks().forEach((track) => {
      track.enabled = !nextMuted;
    });
    setIsMuted(nextMuted);
  }, [isMuted]);

  const handleCallSignal = useCallback(
    async (payload: Extract<EncryptedV2Payload, { kind: 'webrtc_signal' }>, senderId: string) => {
      if (roomModeRef.current !== 'private') return;
      const { signalType } = payload;

      if (signalType === 'offer') {
        if (callStateRef.current === 'calling') {
          // Glare: both sides called at once. Lower participant ID wins;
          // the other side abandons its outgoing call and rings instead.
          if (participantId < senderId) {
            await sendCallSignal('reject', senderId, { callId: payload.callId });
            return;
          }
          cleanupCall('idle');
        } else if (callStateRef.current !== 'idle') {
          await sendCallSignal('reject', senderId, { callId: payload.callId });
          return;
        }
        incomingOfferRef.current = { sdp: payload.sdp || '', senderId, callId: payload.callId };
        callPeerIdRef.current = senderId;
        callIdRef.current = payload.callId || null;
        setCallState('incoming');
        armCallTimeout(callGenerationRef.current, senderId, 'reject');
        return;
      }

      // All other signals must belong to the current call/peer.
      if (callPeerIdRef.current && callPeerIdRef.current !== senderId) return;
      if (payload.callId && callIdRef.current && payload.callId !== callIdRef.current) return;

      if (signalType === 'answer') {
        const pc = pcRef.current;
        if (!pc || callStateRef.current !== 'calling') return;
        try {
          await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp || '' });
          remoteDescriptionSetRef.current = true;
          await flushIceQueue();
        } catch {
          showError('Call negotiation failed.');
          cleanupCall('ended');
        }
      } else if (signalType === 'ice_candidate' && payload.candidate) {
        if (pcRef.current && remoteDescriptionSetRef.current) {
          try {
            await pcRef.current.addIceCandidate(payload.candidate);
          } catch {
            // stale candidate
          }
        } else if (iceQueueRef.current.length < MAX_ICE_QUEUE) {
          iceQueueRef.current.push(payload.candidate);
        } // else drop: a peer flooding candidates must not OOM the tab
      } else if (signalType === 'hangup' || signalType === 'reject') {
        if (callStateRef.current !== 'idle') cleanupCall('ended');
      }
    },
    [armCallTimeout, cleanupCall, flushIceQueue, participantId, sendCallSignal, setCallState, showError]
  );

  const recomputeDeliveryStatus = useCallback(<T extends ChatMessage>(message: T): T => {
    const recipients = message.recipientIds || [];
    const delivered = new Set([...(message.deliveredBy || []), ...(message.readBy || [])]);
    const read = new Set(message.readBy || []);
    const failed = (message.failedRecipientIds || []).filter((id) => !delivered.has(id));
    let status: MessageDeliveryStatus = message.status || 'sent';
    // Reciprocal privacy: my receipts off => my own ticks never blue.
    if (readReceiptsOnRef.current && recipients.length > 0 && recipients.every((id) => read.has(id))) status = 'read';
    else if (recipients.length > 0 && recipients.every((id) => delivered.has(id))) status = 'delivered';
    else if (failed.length > 0 && failed.length >= recipients.length && recipients.length > 0) status = 'failed';
    else if (failed.length > 0) status = 'partial';
    else if (status === 'sending' || status === 'failed' || status === 'partial') status = 'sent';
    return { ...message, status, failedRecipientIds: failed, receiptOthers: recipients } as T;
  }, []);

  const processInnerPayload = useCallback(
    async (payload: EncryptedV2Payload, senderId: string, frame: MessageFrame) => {
      const sender = participantsRef.current.find((p) => p.id === senderId);
      const senderName = sender?.displayName || 'Peer';

      switch (payload.kind) {
        case 'chat_message': {
          const messageId = payload.messageId || frame.messageId;
          const existing = timelineRef.current.some(
            (item) => item.kind === 'message' && item.id === messageId
          );
          if (existing) {
            await sendAck('delivery_ack', messageId, senderId);
            if (isDocumentActive()) await sendAck('read_ack', messageId, senderId);
            return;
          }
          const receivedAt = Date.now();
          const ttlMs = payload.ttlMs || 0;
          const message: TimelineItem = {
            kind: 'message',
            id: messageId,
            senderId,
            senderName,
            text: payload.text,
            attachment: payload.attachment,
            messageType: payload.attachment ? 'file' : 'text',
            timestamp: frame.timestamp || receivedAt,
            isOwn: false,
            replyTo: payload.replyTo,
            reactions: {},
            isViewOnce: payload.isViewOnce,
            isVoiceNote: payload.isVoiceNote,
            voiceDurationSec: payload.voiceDurationSec,
            // Legit forwards arrive as stored messages with a structured
            // field; an encrypted chat_message claiming [[FWD: in text
            // is literal text, never a label.
            forwardedFrom: null,
            ttlMs,
            expiresAt: ttlMs > 0 ? receivedAt + ttlMs : undefined,
          };
          updateTimeline((prev) => [...prev, message]);
          setPeerLastSeen(receivedAt);
          await sendAck('delivery_ack', messageId, senderId);
          if (isDocumentActive()) {
            await sendAck('read_ack', messageId, senderId);
          } else {
            if (unreadReceivedRef.current.size >= MAX_UNREAD) {
              const oldest = unreadReceivedRef.current.keys().next().value as string | undefined;
              if (oldest) unreadReceivedRef.current.delete(oldest);
            }
            unreadReceivedRef.current.set(messageId, senderId);
          }
          return;
        }
        case 'reaction': {
          updateTimeline((prev) =>
            prev.map((item) => {
              if (item.kind !== 'message' || item.id !== payload.messageId) return item;
              const reactions: Record<string, string[]> = {};
              for (const [emoji, ids] of Object.entries(item.reactions || {}) as Array<[string, string[]]>) {
                const filtered = ids.filter((id) => id !== senderId);
                if (filtered.length > 0) reactions[emoji] = filtered;
              }
              if (payload.action === 'add') {
                reactions[payload.emoji] = [...(reactions[payload.emoji] || []), senderId];
              }
              return { ...item, reactions };
            })
          );
          return;
        }
        case 'edit': {
          updateTimeline((prev) =>
            prev.map((item) =>
              item.kind === 'message' &&
              item.id === payload.messageId &&
              item.senderId === senderId &&
              !item.isDeleted
                ? { ...item, text: payload.newText, isEdited: true, forwardedFrom: item.forwardedFrom === undefined ? displayParts(item.text || '', undefined).forwardedFrom : item.forwardedFrom }
                : item
            )
          );
          return;
        }
        case 'delete': {
          updateTimeline((prev) =>
            prev.map((item) =>
              item.kind === 'message' && item.id === payload.messageId && item.senderId === senderId
                ? {
                    ...item,
                    isDeleted: true,
                    text: undefined,
                    attachment: undefined,
                    replyTo: undefined,
                    reactions: {},
                    isPinned: false,
                  }
                : item
            )
          );
          return;
        }
        case 'pin': {
          // Any participant may pin (Telegram group behaviour); no role
          // model exists in-room. Deleted messages are exempt below.
          updateTimeline((prev) =>
            prev.map((item) =>
              item.kind === 'message' && item.id === payload.messageId && !item.isDeleted
                ? { ...item, isPinned: payload.isPinned }
                : item
            )
          );
          return;
        }
        case 'view_once_opened': {
          // Only the original sender's copy is marked viewed. Other group
          // recipients keep their own copy until they open it themselves.
          updateTimeline((prev) =>
            prev.map((item) =>
              item.kind === 'message' &&
              item.id === payload.messageId &&
              item.senderId === participantId
                ? { ...item, isViewed: true, viewedAt: Date.now() }
                : item
            )
          );
          return;
        }
        case 'disappearing_timer': {
          // Any participant may retime (documented product behaviour);
          // the change is attributed in a system message. A creator-only
          // rule needs a room role model from the server first.
          setDisappearingTtl(payload.ttlMs);
          addSystem(
            payload.ttlMs > 0
              ? `${senderName} set disappearing messages to ${formatTtlLabel(payload.ttlMs)}.`
              : `${senderName} turned off disappearing messages.`
          );
          return;
        }
        case 'delivery_ack':
        case 'read_ack': {
          updateTimeline((prev) =>
            prev.map((item) => {
              if (item.kind !== 'message' || item.id !== payload.messageId || item.senderId !== participantId) {
                return item;
              }
              const deliveredBy = Array.from(new Set([...(item.deliveredBy || []), senderId]));
              const readBy =
                payload.kind === 'read_ack'
                  ? Array.from(new Set([...(item.readBy || []), senderId]))
                  : item.readBy || [];
              const at = payload.timestamp || Date.now();
              const receipts = mergeReceipts(item.receipts, payload.kind === 'read_ack'
                ? { read: { [senderId]: at } }
                : { delivered: { [senderId]: at } }).receipts;
              return recomputeDeliveryStatus({ ...item, deliveredBy, readBy, receipts });
            })
          );
          return;
        }
        case 'burn_room': {
          // Any participant may clear (documented); attributed below.
          // Creator-only burn needs a server-side room role model.
          unreadReceivedRef.current.clear();
          pendingEncryptedRef.current.clear();
          pendingHistoryRef.current.clear();
          try { window.dispatchEvent(new CustomEvent('voidchat-history-cleared', { detail: roomCodeRef.current })); } catch { /* non-browser */ }
          setTimeline([
            {
              kind: 'system',
              id: randomId('sys'),
              type: 'system',
              content: `${senderName} cleared the chat history.`,
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        case 'history_sync': {
          // Stored chats never accept peer-supplied history: sender
          // attribution there is unverified, and anything real is
          // already in the server history (see sendHistoryTo).
          if (storedChatRef.current) return;
          // Stale-generation sync (peer missed a clear, or old client
          // without epoch after a clear) must never resurrect history.
          const knownEpoch = historyEpochRef.current;
          if (knownEpoch !== null && knownEpoch > 0 && (payload.historyEpoch === undefined || payload.historyEpoch < knownEpoch)) return;
          if (payload.historyEpoch !== undefined && applyHistoryEpoch(payload.historyEpoch)) return;
          // Late-joiner history: merge previous text messages we do not
          // already have, in original timestamp order. Duplicates (if more
          // than one participant sends) are dropped by messageId.
          const existingIds = new Set(
            timelineRef.current.filter((i) => i.kind === 'message').map((i) => i.id)
          );
          const fresh: TimelineItem[] = payload.messages
            .filter((m) => !existingIds.has(m.messageId)
              && !blockedRef.current.has(m.senderId)
              && (historyEpochRef.current === null || (m.historyEpoch ?? 0) === historyEpochRef.current))
            .map((m) => ({
              kind: 'message' as const,
              id: m.messageId,
              senderId: m.senderId,
              senderName: m.senderName,
              text: m.text,
              messageType: 'text' as const,
              timestamp: m.timestamp,
              // Attribution inside history_sync is unverified: never mark
              // as own from a claimed senderId, flag for the UI.
              isOwn: false,
              isUnverifiedHistory: true,
              status: 'sent' as const,
              reactions: {},
              isEdited: m.isEdited,
              isPinned: m.isPinned,
              historyEpoch: m.historyEpoch ?? historyEpochRef.current ?? undefined,
              forwardedFrom: m.forwardedFrom,
            }));
          if (fresh.length > 0) {
            for (const m of fresh) markSeen(m.id);
            updateTimeline((prev) =>
              [...prev, ...fresh].sort((a, b) => a.timestamp - b.timestamp)
            );
            addSystem(`Previous chat loaded (${fresh.length} message${fresh.length === 1 ? '' : 's'}, sender names unverified).`);
          }
          return;
        }
        case 'webrtc_signal':
          await handleCallSignal(payload, senderId);
          return;
      }
    },
    [
      addSystem,
      handleCallSignal,
      isDocumentActive,
      markSeen,
      participantId,
      recomputeDeliveryStatus,
      sendAck,
      setDisappearingTtl,
      setTimeline,
      updateTimeline,
    ]
  );

  const processMessageFrame = useCallback(
    async (frame: MessageFrame, attempts = 0): Promise<void> => {
      updateExpiresAt(frame.expiresAt);
      if (frame.senderId === participantId) return;

      if (blockedRef.current.has(frame.senderId)) {
        markSeen(frame.messageId);
        return;
      }
      if (!participantsRef.current.some((p) => p.id === frame.senderId)) {
        return;
      }
      if (seenMessageIdsRef.current.has(frame.messageId)) {
        const existing = timelineRef.current.find(
          (item) => item.kind === 'message' && item.id === frame.messageId
        );
        if (existing) {
          await sendAck('delivery_ack', frame.messageId, frame.senderId);
          if (isDocumentActive()) await sendAck('read_ack', frame.messageId, frame.senderId);
        }
        return;
      }

      const queuePending = () => {
        const list = pendingEncryptedRef.current.get(frame.senderId) || [];
        if (list.some((entry) => entry.frame.messageId === frame.messageId)) return;
        if (list.length >= 100) list.shift();
        list.push({ frame, attempts });
        pendingEncryptedRef.current.set(frame.senderId, list);
      };

      if (!cryptoRef.current.hasPeerKey(frame.senderId)) {
        queuePending();
        return;
      }

      let plaintext: string;
      try {
        plaintext = await cryptoRef.current.decrypt(frame.ciphertext, frame.iv, {
          version: 2,
          roomCode,
          senderId: frame.senderId,
          messageId: frame.messageId,
          seq: frame.seq ?? frame.timestamp,
          type: 'message',
        }, frame.senderId);
      } catch {
        // Key may still be rotating; retry after the next key exchange.
        if (attempts < 2) queuePending();
        else markSeen(frame.messageId);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(plaintext);
      } catch {
        markSeen(frame.messageId);
        return;
      }
      const payload = sanitizeInnerPayload(parsed, frame.senderId);
      markSeen(frame.messageId);
      if (!payload) return;
      await processInnerPayload(payload, frame.senderId, frame);
    },
    [isDocumentActive, markSeen, participantId, processInnerPayload, roomCode, sendAck, updateExpiresAt]
  );

  const refreshTypingLabel = useCallback(() => {
    const names: string[] = Array.from(typingUsersRef.current.values()).map((entry) => (entry as { name: string }).name);
    if (names.length === 0) setPeerTyping(null);
    else if (names.length === 1) setPeerTyping(names[0]);
    else if (names.length === 2) setPeerTyping(`${names[0]} and ${names[1]}`);
    else setPeerTyping(`${names[0]} and ${names.length - 1} others`);
  }, []);

  const clearTypingUser = useCallback(
    (senderId: string) => {
      const entry = typingUsersRef.current.get(senderId);
      if (entry) clearTimeout(entry.timer);
      typingUsersRef.current.delete(senderId);
      refreshTypingLabel();
    },
    [refreshTypingLabel]
  );

  const processServerFrame = useCallback(
    async (frame: ServerMessage): Promise<void> => {
      switch (frame.type) {
        case 'room-state': {
          // Reconnect after a clear we missed: epoch jumps, stale
          // timeline/preview drop before anything else renders/syncs.
          applyHistoryEpoch(frame.historyEpoch);
          setRoomMode(frame.mode || 'private');
          setMaxParticipants(frame.maxParticipants || (frame.mode === 'group' ? 10 : 2));
          setParticipants(frame.participants || []);
          updateExpiresAt(frame.expiresAt);
          joinedRef.current = true;
          reconnectAttemptsRef.current = 0;
          setStatus('connected');
          setErrorBannerState(null);
          setReceiptContext(frame.members, frame.readReceiptsOn);
          if (storedChatRef.current) {
            // Reconnect: fill any live gap from history, flush the
            // outbox, and stamp receipts for what we now hold.
            if (joinedOnceRef.current) resyncHistoryRef.current();
            joinedOnceRef.current = true;
            void flushOutbox();
            maybeSendReceipts();
          }
          const others = (frame.participants || []).filter((p) => p.id !== participantId);
          cryptoRef.current.retainPeers(others.map((p) => p.id));
          for (const typingId of Array.from(typingUsersRef.current.keys())) {
            if (!others.some((p) => p.id === typingId)) clearTypingUser(typingId);
          }
          if (callPeerIdRef.current && !others.some((p) => p.id === callPeerIdRef.current)) {
            cleanupCall('ended');
          }
          for (const peer of others) {
            await sendKeyExchange(peer.id);
          }
          return;
        }
        case 'peer-joined': {
          const next = [
            ...participantsRef.current.filter((p) => p.id !== frame.participant.id),
            frame.participant,
          ];
          setParticipants(next);
          updateExpiresAt(frame.expiresAt);
          if (frame.participant.id !== participantId) {
            // Stored chats show membership, not socket presence: a
            // member coming online is not a timeline event there.
            if (!storedChatRef.current) {
              addSystem(`${frame.participant.displayName} joined the room.`);
              pendingHistoryRef.current.add(frame.participant.id);
            }
            await sendKeyExchange(frame.participant.id);
            if (cryptoRef.current.hasPeerKey(frame.participant.id)) {
              pendingHistoryRef.current.delete(frame.participant.id);
              await sendHistoryTo(frame.participant.id);
            }
          }
          return;
        }
        case 'peer-left': {
          setParticipants(participantsRef.current.filter((p) => p.id !== frame.participantId));
          updateExpiresAt(frame.expiresAt);
          cryptoRef.current.removePeer(frame.participantId);
          clearTypingUser(frame.participantId);
          pendingEncryptedRef.current.delete(frame.participantId);
          for (const [messageId, senderId] of Array.from(unreadReceivedRef.current.entries()) as Array<[string, string]>) {
            if (senderId === frame.participantId) unreadReceivedRef.current.delete(messageId);
          }
          setPeerLastSeen(Date.now());
          if (!storedChatRef.current) addSystem(`${frame.displayName} left the room.`);
          if (callPeerIdRef.current === frame.participantId && callStateRef.current !== 'idle') {
            cleanupCall('ended');
          }
          return;
        }
        case 'key-exchange': {
          if (frame.senderId === participantId) return;
          if (!participantsRef.current.some((p) => p.id === frame.senderId)) return;
          if (blockedRef.current.has(frame.senderId)) return;
          try {
            const result = await cryptoRef.current.handlePeerPublicKey(frame.senderId, frame.publicKey);
            if (result === 'changed') {
              // Peer key rotated: un-verify (crypto hook) + warn now,
              // before the next send, not silently.
              unverifiedWarnedRef.current.delete(frame.senderId);
              showError('Safety number changed — compare the fingerprint again before verifying.');
            }
            if (result !== 'unchanged') {
              await sendKeyExchange(frame.senderId);
              const pending = pendingEncryptedRef.current.get(frame.senderId) || [];
              pendingEncryptedRef.current.delete(frame.senderId);
              for (const entry of pending) {
                await processMessageFrame(entry.frame, entry.attempts + 1);
              }
              if (pendingHistoryRef.current.has(frame.senderId)) {
                pendingHistoryRef.current.delete(frame.senderId);
                await sendHistoryTo(frame.senderId);
              }
            }
          } catch {
            showError('Could not establish encryption with a participant.');
          }
          return;
        }
        case 'message':
          await processMessageFrame(frame);
          return;
        case 'stored-message': {
          if (applyHistoryEpoch(frame.historyEpoch)) return; // pre-clear frame
          updateExpiresAt(frame.expiresAt);
          if (frame.senderId === participantId) return;
          // Own message echoed back (or sent from another device):
          // it is on the server, so any queued copy is done.
          if (loadOutbox().some((i) => i.id === frame.messageId)) {
            persistOutbox(removeOutbox(loadOutbox(), frame.messageId));
          }
          if (timelineRef.current.some((i) => i.kind === 'message' && i.id === frame.messageId)) {
            updateTimeline((prev) => prev.map((i) =>
              i.kind === 'message' && i.id === frame.messageId && i.status === 'sending'
                ? applyStoredTick({ ...i, status: 'sent' as const }) : i));
            return;
          }
          const baseItem = {
            kind: 'message' as const, id: frame.messageId, senderId: frame.senderId,
            senderName: frame.senderName || 'Unknown', text: frame.text || undefined,
            messageType: (frame.attachment ? 'file' : 'text') as 'file' | 'text', timestamp: frame.timestamp,
            isOwn: Boolean(displayNameRef.current) && (frame.senderName || '').toLowerCase() === displayNameRef.current.toLowerCase(), status: 'sent' as const, reactions: {},
            isVoiceNote: frame.isVoiceNote, voiceDurationSec: frame.voiceDurationSec,
            pendingAttachment: frame.attachment || undefined,
            pendingAttachments: frame.attachments?.length ? frame.attachments : undefined,
            historyEpoch: frame.historyEpoch ?? historyEpochRef.current ?? undefined,
            forwardedFrom: frame.forwardedFrom,
            replyTo: frame.replyTo ?? undefined,
          };
          updateTimeline((prev) => [...prev, baseItem].sort((a, b) => a.timestamp - b.timestamp));
          if (frame.attachments?.length) loadStoredAttachments(frame.messageId, frame.attachments, roomCode);
          else if (frame.attachment) loadStoredAttachment(frame.messageId, frame.attachment, roomCode);
          // Reply-implies-read, locally too: the peer just posted, so
          // my earlier messages were delivered and read by them. The
          // server stamps the same (v1.2.64); this keeps the tick
          // honest instantly even if that broadcast is missed.
          const peerName = (frame.senderName || '').toLowerCase();
          if (peerName && peerName !== myUsername()) {
            const at = frame.timestamp || Date.now();
            updateTimeline((prev) => prev.map((i) => {
              if (i.kind !== 'message' || i.senderName.toLowerCase() !== myUsername()
                || i.timestamp >= at || i.isDeleted) return i;
              const merged = mergeReceipts(i.receipts, readReceiptsOnRef.current
                ? { read: { [peerName]: at } } : { delivered: { [peerName]: at } });
              return merged.changed ? applyStoredTick({ ...i, receipts: merged.receipts }) : i;
            }));
          }
          maybeSendReceipts();
          return;
        }
        case 'stored-receipts': {
          updateExpiresAt(frame.expiresAt);
          const byId = new Map(frame.updates.map((u) => [u.messageId, u]));
          updateTimeline((prev) => prev.map((item) => {
            if (item.kind !== 'message') return item;
            const update = byId.get(item.id);
            if (!update || item.senderName.toLowerCase() !== myUsername()) return item;
            const receipts = mergeReceipts(item.receipts, update).receipts;
            return applyStoredTick({ ...item, receipts });
          }));
          return;
        }
        case 'history-cleared': {
          updateExpiresAt(frame.expiresAt);
          if (frame.historyEpoch !== undefined) {
            if (applyHistoryEpoch(frame.historyEpoch)) break;
            // applyHistoryEpoch already cleared + dispatched when newer;
            // equal epoch (initiator echo) still needs the local clear.
            clearTimelineLocally();
          } else {
            clearTimelineLocally();
          }
          try { window.dispatchEvent(new CustomEvent('voidchat-history-cleared', { detail: roomCode })); } catch { /* non-browser */ }
          break;
        }
        case 'stored-message-update': {
          updateExpiresAt(frame.expiresAt);
          updateTimeline((prev) =>
            prev.map((item) => {
              if (item.kind !== 'message' || item.id !== frame.messageId) return item;
              // Only the original sender may change a stored message;
              // senderName is the verified username on stored copies.
              if ((item.senderName || '').toLowerCase() !== frame.senderName.toLowerCase() && !item.isOwn) return item;
              if (frame.deleted) {
                return { ...item, isDeleted: true, text: undefined, attachment: undefined, replyTo: undefined, reactions: {}, isPinned: false, forwardedFrom: null };
              }
              return item.isDeleted ? item : { ...item, text: frame.text, isEdited: true, forwardedFrom: frame.forwardedFrom === undefined ? (item.forwardedFrom === undefined ? displayParts(item.text || '', undefined).forwardedFrom : item.forwardedFrom) : frame.forwardedFrom };
            })
          );
          return;
        }
        case 'stored-message-meta': {
          updateExpiresAt(frame.expiresAt);
          updateTimeline((prev) =>
            prev.map((item) =>
              item.kind === 'message' && item.id === frame.messageId && !item.isDeleted
                ? { ...item, isPinned: frame.isPinned, reactions: frame.reactions }
                : item
            )
          );
          return;
        }
        case 'poll-update': {
          window.dispatchEvent(new CustomEvent('voidchat-poll-update', { detail: frame }));
          return;
        }
        case 'approval-update': {
          window.dispatchEvent(new CustomEvent('voidchat-approval-update', { detail: frame }));
          return;
        }
        case 'typing': {
          updateExpiresAt(frame.expiresAt);
          const sender = participantsRef.current.find((p) => p.id === frame.senderId);
          if (!sender || frame.senderId === participantId || blockedRef.current.has(frame.senderId)) return;
          if (!frame.isTyping) {
            clearTypingUser(frame.senderId);
            return;
          }
          const existing = typingUsersRef.current.get(frame.senderId);
          if (existing) clearTimeout(existing.timer);
          const timer = setTimeout(() => clearTypingUser(frame.senderId), 3500);
          typingUsersRef.current.set(frame.senderId, { name: sender.displayName, timer });
          refreshTypingLabel();
          return;
        }
        case 'error': {
          if (frame.messageId) {
            updateTimeline((prev) =>
              prev.map((item) => {
                if (item.kind !== 'message' || item.id !== frame.messageId || item.senderId !== participantId) {
                  return item;
                }
                const failed = new Set(item.failedRecipientIds || []);
                if (frame.recipientId) failed.add(frame.recipientId);
                else for (const id of item.recipientIds || []) failed.add(id);
                return recomputeDeliveryStatus({ ...item, failedRecipientIds: Array.from(failed) });
              })
            );
            if (frame.code === 'RATE_LIMITED') showError(frame.message);
            return;
          }
          if (frame.code === 'ROOM_FULL') {
            // Not terminal (v1.2.60): a slot may free up, and stored
            // chats keep working over HTTP meanwhile. Close so the
            // reconnect backoff runs; history resync on rejoin fills
            // any live gap. Own-account sockets never land here —
            // the server replaces them instead.
            joinedRef.current = false;
            setStatus('reconnecting');
            showError(storedChatRef.current
              ? 'Live connection is busy — reconnecting automatically. Messages will sync.'
              : frame.message);
            try { socketRef.current?.close(); } catch { /* ignore */ }
            return;
          }
          if (
            frame.code === 'ROOM_NOT_FOUND' ||
            frame.code === 'ROOM_EXPIRED'
          ) {
            terminalRef.current = true;
            joinedRef.current = false;
            setStatus('disconnected');
            showError(frame.message, true);
            onExpiredRef.current?.();
            try {
              socketRef.current?.close();
            } catch {
              // ignore
            }
            return;
          }
          showError(frame.message);
          return;
        }
        case 'room-expired': {
          terminalRef.current = true;
          joinedRef.current = false;
          setStatus('disconnected');
          showError(frame.message, true);
          addSystem(frame.message);
          cleanupCall('ended');
          onExpiredRef.current?.();
          try {
            socketRef.current?.close();
          } catch {
            // ignore
          }
          return;
        }
        case 'pong':
          lastPongAtRef.current = Date.now();
          updateExpiresAt(frame.expiresAt);
          return;
      }
    },
    [
      addSystem,
      applyStoredTick,
      cleanupCall,
      clearTypingUser,
      flushOutbox,
      loadOutbox,
      maybeSendReceipts,
      myUsername,
      participantId,
      persistOutbox,
      processMessageFrame,
      recomputeDeliveryStatus,
      refreshTypingLabel,
      sendHistoryTo,
      sendKeyExchange,
      setParticipants,
      setReceiptContext,
      setRoomMode,
      setStatus,
      showError,
      updateExpiresAt,
      updateTimeline,
    ]
  );

  const enqueueServerFrame = useCallback(
    (frame: ServerMessage) => {
      // Shed only ephemeral frames under flood; real messages and control
      // frames (stored-message, error, room-expired, history-cleared,
      // poll-update) must never drop silently with no resync.
      if (inboundDepthRef.current >= MAX_INBOUND_QUEUE &&
        (frame.type === 'typing' || frame.type === 'pong' ||
         frame.type === 'peer-joined' || frame.type === 'peer-left')) {
        return;
      }
      inboundDepthRef.current += 1;
      inboundQueueRef.current = inboundQueueRef.current
        .then(() => processServerFrame(frame))
        .catch(() => undefined)
        .finally(() => {
          inboundDepthRef.current = Math.max(0, inboundDepthRef.current - 1);
        });
    },
    [processServerFrame]
  );

  const stopHeartbeat = useCallback(() => {
    if (heartbeatTimerRef.current) clearInterval(heartbeatTimerRef.current);
    heartbeatTimerRef.current = null;
  }, []);

  const connect = useCallback(async () => {
    if (terminalRef.current || manualLeaveRef.current) return;
    const generation = ++socketGenerationRef.current;
    if (hasConnectedOnceRef.current) {
      // Fresh keypair per connection session (forward secrecy across
      // reconnects): old pairwise keys die here; peers re-derive from the
      // key-exchange announced on room-state.
      cryptoRef.current.resetCrypto();
      // Fresh keys after reconnect: the unverified-peer warning must
      // fire again for the new keys, not stay silenced from before.
      unverifiedWarnedRef.current.clear();
    }
    hasConnectedOnceRef.current = true;
    setStatus(reconnectAttemptsRef.current > 0 ? 'reconnecting' : 'connecting');

    try {
      await cryptoRef.current.initializeSession();
    } catch {
      if (socketGenerationRef.current === generation) {
        setStatus('disconnected');
        showError('Could not initialize encryption on this device.', true);
      }
      return;
    }
    if (socketGenerationRef.current !== generation || terminalRef.current || manualLeaveRef.current) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(getWebSocketUrl(roomCode));
    } catch {
      setStatus('disconnected');
      showError('Could not open the room connection.', true);
      return;
    }
    socketRef.current = ws;
    joinedRef.current = false;
    lastPongAtRef.current = Date.now();

    ws.onopen = () => {
      if (socketGenerationRef.current !== generation) {
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      lastPongAtRef.current = Date.now();
      sendFrame({ type: 'join', roomCode, participantId, displayName: displayNameRef.current, authToken: safeGet('local', 'voidchat-token') || undefined });
      // Poll updates missed while disconnected: mounted cards refetch.
      try { window.dispatchEvent(new CustomEvent('voidchat-poll-refetch')); window.dispatchEvent(new CustomEvent('voidchat-approval-refetch')); } catch { /* non-browser */ }
      stopHeartbeat();
      heartbeatTimerRef.current = setInterval(() => {
        if (socketGenerationRef.current !== generation) return;
        if (Date.now() - lastPongAtRef.current > 60_000) {
          // Half-open socket: force close so reconnect logic runs.
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
        sendFrame({ type: 'ping' });
      }, 25_000);
    };

    ws.onmessage = (event) => {
      if (socketGenerationRef.current !== generation) return;
      let frame: ServerMessage | null;
      try {
        frame = sanitizeServerFrame(JSON.parse(String(event.data)) as unknown);
      } catch {
        return;
      }
      if (!frame) return;
      if (frame.type === 'pong') {
        lastPongAtRef.current = Date.now();
        updateExpiresAt(frame.expiresAt);
        return;
      }
      enqueueServerFrame(frame);
    };

    ws.onclose = (event) => {
      if (socketGenerationRef.current !== generation) return;
      stopHeartbeat();
      joinedRef.current = false;
      if (socketRef.current === ws) socketRef.current = null;
      if (manualLeaveRef.current || terminalRef.current) {
        setStatus('disconnected');
        return;
      }
      if (event.code === 4009) {
        // Replaced by a newer connection of the same account (other
        // tab/device/reconnect). Auto-reconnecting would evict that
        // socket and ping-pong forever; Retry here takes it back.
        terminalRef.current = true;
        setStatus('disconnected');
        showError('This chat was opened in another tab or device. Select Retry connection to use it here.', true);
        return;
      }
      if (event.code === 4003 || event.code === 4004) {
        terminalRef.current = true;
        setStatus('disconnected');
        return;
      }
      reconnectAttemptsRef.current += 1;
      if (reconnectAttemptsRef.current > MAX_RECONNECT_ATTEMPTS) {
        terminalRef.current = true;
        setStatus('disconnected');
        showError('Connection lost. Select retry to reconnect.', true);
        return;
      }
      setStatus('reconnecting');
      const baseDelay = Math.min(15_000, 1000 * 2 ** Math.min(reconnectAttemptsRef.current - 1, 4));
      const delay = event.code === 4029 ? 30_000 : baseDelay + Math.random() * 500;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = setTimeout(() => {
        void connect();
      }, delay);
    };

    ws.onerror = () => {
      try { ws.close(); } catch { /* ignore */ }
    };
  }, [enqueueServerFrame, participantId, roomCode, sendFrame, setStatus, showError, stopHeartbeat, updateExpiresAt]);

  const retryConnection = useCallback(() => {
    terminalRef.current = false;
    manualLeaveRef.current = false;
    reconnectAttemptsRef.current = 0;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    const old = socketRef.current;
    socketGenerationRef.current += 1;
    socketRef.current = null;
    stopHeartbeat();
    try { old?.close(); } catch { /* ignore */ }
    void connect();
  }, [connect, stopHeartbeat]);

  const leaveRoom = useCallback(() => {
    manualLeaveRef.current = true;
    terminalRef.current = true;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    stopHeartbeat();
    sendFrame({ type: 'leave', roomCode, senderId: participantId });
    cleanupCall('idle');
    const ws = socketRef.current;
    socketGenerationRef.current += 1;
    socketRef.current = null;
    try { ws?.close(1000, 'User left'); } catch { /* ignore */ }
    setStatus('disconnected');
    resetRoomState();
  }, [cleanupCall, participantId, resetRoomState, roomCode, sendFrame, setStatus, stopHeartbeat]);

  useEffect(() => {
    manualLeaveRef.current = false;
    terminalRef.current = false;
    const roomKey = `${roomCode}:${participantId}`;
    if (roomKeyRef.current !== null && roomKeyRef.current !== roomKey) {
      resetRoomState();
      hasConnectedOnceRef.current = false;
    }
    roomKeyRef.current = roomKey;
    void connect();
    return () => {
      manualLeaveRef.current = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      stopHeartbeat();
      const ws = socketRef.current;
      socketGenerationRef.current += 1;
      socketRef.current = null;
      try { ws?.close(); } catch { /* ignore */ }
      cleanupCall('idle');
      for (const entry of typingUsersRef.current.values()) clearTimeout(entry.timer);
      typingUsersRef.current.clear();
      // Unmount / room switch: keys and timeline die with the room.
      resetRoomState();
    };
    // Room/participant identity only; displayName rides a ref so a name
    // change never tears down the room or wipes the timeline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode, participantId]);

  // Merge one stored-history page into the timeline (dedupe by id,
  // timestamp sort). Returns how many visible messages were added.
  const ingestHistoryPage = useCallback((history: Awaited<ReturnType<typeof getRoomHistory>>['messages'], code: string, pageEpoch?: number, meta?: { members?: string[]; readReceiptsOn?: boolean }): number => {
    // In-flight fetch that started before a clear: stale page drops.
    if (applyHistoryEpoch(pageEpoch)) return -1;
    if (meta) setReceiptContext(meta.members, meta.readReceiptsOn);
    // Anything the server already holds is out of the outbox (sent
    // from another device, or our retry landed while we were away).
    const queued = loadOutbox();
    if (queued.length) {
      const held = new Set(history.map((m) => m.messageId));
      const kept = queued.filter((i) => !held.has(i.id));
      if (kept.length !== queued.length) persistOutbox(kept);
    }
    const existingIds = new Set(timelineRef.current.filter((i) => i.kind === 'message').map((i) => i.id));
    const fresh: TimelineItem[] = history
      .filter((m) => (m.plainText || m.attachment || m.deleted) && !existingIds.has(m.messageId)
        && (historyEpochRef.current === null || (m.historyEpoch ?? 0) === historyEpochRef.current))
      .map((m) => ({
        kind: 'message' as const,
        id: m.messageId,
        senderId: m.senderId,
        senderName: m.senderName || 'Unknown',
        text: (m.plainText as string) || undefined,
        messageType: (m.attachment ? 'file' : 'text') as 'file' | 'text',
        isVoiceNote: m.isVoiceNote, voiceDurationSec: m.voiceDurationSec,
        isEdited: m.isEdited === true, isDeleted: m.deleted === true,
        pendingAttachment: m.deleted ? undefined : m.attachment || undefined,
        pendingAttachments: m.deleted ? undefined : (m.attachments?.length ? m.attachments : undefined),
        timestamp: m.timestamp,
        // displayName here is the account username; also accept the
        // ephemeral participantId for same-tab stored posts.
        isOwn: Boolean(displayNameRef.current) && m.senderName.toLowerCase() === displayNameRef.current.toLowerCase(),
        // Reload keeps the true tick: receipts from the server +
        // member denominator (v1.2.60).
        status: computeTickStatus({
          base: 'sent',
          others: receiptOthers(),
          receipts: m.receipts,
          readReceiptsOn: readReceiptsOnRef.current,
        }),
        receipts: m.receipts,
        receiptOthers: receiptOthers(),
        reactions: m.deleted ? {} : (m.reactions || {}),
        isPinned: m.deleted ? false : m.isPinned === true,
        historyEpoch: m.historyEpoch ?? pageEpoch,
        forwardedFrom: m.deleted ? null : m.forwardedFrom,
        replyTo: m.deleted ? undefined : sanitizeReply(m.replyTo),
      }));
    if (fresh.length > 0) {
      updateTimeline((prev) => [...prev, ...fresh].sort((a, b) => a.timestamp - b.timestamp));
      for (const m of history) {
        if (m.deleted || existingIds.has(m.messageId)) continue;
        if (m.attachments?.length) loadStoredAttachments(m.messageId, m.attachments, code);
        else if (m.attachment) loadStoredAttachment(m.messageId, m.attachment, code);
      }
    } else if (history.length > 0) {
      // Resync page with nothing new can still carry fresher
      // receipts for own messages already on screen.
      const byId = new Map(history.filter((m) => m.receipts).map((m) => [m.messageId, m.receipts]));
      if (byId.size) {
        updateTimeline((prev) => prev.map((item) => {
          if (item.kind !== 'message' || !byId.has(item.id)) return item;
          const receipts = mergeReceipts(item.receipts, byId.get(item.id) as ReceiptMap).receipts;
          return applyStoredTick({ ...item, receipts });
        }));
      }
    }
    if (fresh.length > 0) maybeSendReceipts();
    return fresh.length;
  }, [participantId, updateTimeline, loadStoredAttachment, loadStoredAttachments, applyHistoryEpoch, setReceiptContext, loadOutbox, persistOutbox, receiptOthers, applyStoredTick, maybeSendReceipts]);

  // Reconnect resync (room-state calls this via ref): newest page
  // merged in, so live messages missed while disconnected — or
  // while a room-full retry was pending — land without reload.
  resyncHistoryRef.current = () => {
    if (!storedChatRef.current) return;
    const code = roomCodeRef.current;
    void getRoomHistory(code, { limit: HISTORY_PAGE_SIZE }).then((page) => {
      if (roomCodeRef.current !== code) return;
      ingestHistoryPage(page.messages, code, page.historyEpoch, page);
      if (!historyCursorRef.current && page.hasMore && page.nextCursor) {
        historyCursorRef.current = page.nextCursor;
        setHasMoreHistory(true);
      }
      maybeSendReceipts();
    }).catch(() => undefined);
  };

  // Scroll-load: fetch the next older page. The cursor comes from the
  // server response (not visible messages), so pages of encrypted-only
  // entries still advance; chain a few of those so the user is never
  // stuck at the top with nothing new rendered.
  const loadOlderHistory = useCallback(async (): Promise<void> => {
    const code = roomCodeRef.current;
    if (historyLoadingRef.current || !historyCursorRef.current) return;
    historyLoadingRef.current = true;
    setLoadingOlderHistory(true);
    try {
      for (let chain = 0; chain < 3; chain++) {
        const cursor = historyCursorRef.current;
        if (!cursor) break;
        const page = await getRoomHistory(code, { limit: HISTORY_PAGE_SIZE, before: cursor });
        if (roomCodeRef.current !== code) return; // chat switched mid-load
        const added = ingestHistoryPage(page.messages, code, page.historyEpoch, page);
        if (added < 0) { historyCursorRef.current = null; setHasMoreHistory(false); break; }
        historyCursorRef.current = page.hasMore ? page.nextCursor : null;
        setHasMoreHistory(page.hasMore && Boolean(page.nextCursor));
        if (added > 0 || !page.hasMore) break;
      }
    } catch { /* keep cursor: next scroll to top retries */ }
    finally {
      historyLoadingRef.current = false;
      if (roomCodeRef.current === code) setLoadingOlderHistory(false);
    }
  }, [ingestHistoryPage]);

  // Telegram-style: load the newest stored-history page so old chats
  // can be read; older pages load on scroll to the top.
  useEffect(() => {
    let cancelled = false;
    historyCursorRef.current = null;
    setHasMoreHistory(false);
    setHistoryLoaded(false);
    // A hung fetch must not leave a permanent loading state: after
    // 12s the empty state may show; a late page still ingests.
    const settleTimer = setTimeout(() => { if (!cancelled) setHistoryLoaded(true); }, 12000);
    void (async () => {
      try {
        let page = await getRoomHistory(roomCode, { limit: HISTORY_PAGE_SIZE });
        if (cancelled) return;
        historyCursorRef.current = page.hasMore ? page.nextCursor : null;
        setHasMoreHistory(page.hasMore && Boolean(page.nextCursor));
        let added = ingestHistoryPage(page.messages, roomCode, page.historyEpoch, page);
        // Newest page can be all encrypted-only entries: walk older
        // (bounded) until something renders or history ends.
        for (let chain = 0; added === 0 && page.hasMore && page.nextCursor && chain < 3; chain++) {
          page = await getRoomHistory(roomCode, { limit: HISTORY_PAGE_SIZE, before: page.nextCursor });
          if (cancelled) return;
          historyCursorRef.current = page.hasMore ? page.nextCursor : null;
          setHasMoreHistory(page.hasMore && Boolean(page.nextCursor));
          added = ingestHistoryPage(page.messages, roomCode, page.historyEpoch, page);
        }
      } catch { /* ad-hoc/private room without stored history */ }
      finally { if (!cancelled) setHistoryLoaded(true); }
    })();
    return () => { cancelled = true; clearTimeout(settleTimer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode]);

  // Read receipts when the tab becomes visible/focused again.
  useEffect(() => {
    const flushReadAcks = () => {
      if (!isDocumentActive()) return;
      const unread = Array.from(unreadReceivedRef.current.entries()) as Array<[string, string]>;
      unreadReceivedRef.current.clear();
      for (const [messageId, senderId] of unread) {
        void sendAck('read_ack', messageId, senderId);
      }
      // Stored chats: looking at the chat again = read stamp +
      // outbox gets another chance.
      maybeSendReceipts();
      void flushOutbox();
    };
    const onOnline = () => { void flushOutbox(); maybeSendReceipts(); };
    document.addEventListener('visibilitychange', flushReadAcks);
    window.addEventListener('focus', flushReadAcks);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', flushReadAcks);
      window.removeEventListener('focus', flushReadAcks);
      window.removeEventListener('online', onOnline);
    };
  }, [isDocumentActive, sendAck, maybeSendReceipts, flushOutbox]);

  // Pending outbox bubbles survive reload/reopen (v1.2.60).
  useEffect(() => {
    if (storedChat) restoreOutboxBubbles();
    // Room identity only, like the socket effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode, storedChat]);

  // Purge disappearing messages locally as they expire.
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      if (!timelineRef.current.some((item) => item.kind === 'message' && item.expiresAt && item.expiresAt <= now)) {
        return;
      }
      updateTimeline((prev) =>
        prev.filter((item) => !(item.kind === 'message' && item.expiresAt && item.expiresAt <= now))
      );
    }, 1000);
    return () => clearInterval(timer);
  }, [updateTimeline]);

  const dispatchAction = useCallback(
    async (payload: EncryptedInnerPayload, rollback: () => void): Promise<SendResult> => {
      const result = await sendEncryptedPayload(payload, randomId('act'));
      if (result.sentRecipientIds.length === 0) {
        rollback();
        showError('Could not send that update. Check the connection and try again.');
      } else if (!result.ok) {
        showError('Update sent to some participants, but not everyone.');
      }
      return result;
    },
    [sendEncryptedPayload, showError]
  );

  /** Live chunked uploads by messageId (pause/resume/cancel). */
  const uploadControlsRef = useRef(new Map<string, UploadControl>());
  const runBlobUpload = useCallback(async (
    messageId: string, file: EncryptedFileAttachment,
    progressBase = 0, progressTotal = 0,
  ): Promise<string> => {
    const control: UploadControl = { paused: false, cancelled: false };
    uploadControlsRef.current.set(messageId, control);
    try {
      const result = await uploadFileResumable({
        roomCode: roomCodeRef.current,
        blob: file.blob as Blob, name: file.name, type: file.type,
        uploadId: file.uploadId || messageId,
        poster: file.posterDataUrl, durationSec: file.durationSec,
        control,
        onProgress: (prog) => updateTimeline((prev) => prev.map((i) =>
          i.kind === 'message' && i.id === messageId
            ? { ...i, uploadProgress: progressTotal
                ? { sentBytes: progressBase + prog.sentBytes, totalBytes: progressTotal, state: prog.state }
                : prog } : i)),
      });
      return result.uploadId;
    } finally {
      uploadControlsRef.current.delete(messageId);
    }
  }, [updateTimeline]);

  /** Upload every blob in a bundle (sequential, aggregate progress),
   *  returning post-ready attachment refs in order. */
  const preparePostAttachments = useCallback(async (
    messageId: string, files: EncryptedFileAttachment[],
  ): Promise<Array<EncryptedFileAttachment | { uploadId: string }>> => {
    const total = files.reduce((n, f) => n + (f.blob ? f.size : 0), 0);
    let done = 0;
    const out: Array<EncryptedFileAttachment | { uploadId: string }> = [];
    for (const f of files) {
      if (f.blob) {
        out.push({ uploadId: await runBlobUpload(messageId, f, done, total) });
        done += f.size;
      } else {
        out.push(f);
      }
    }
    return out;
  }, [runBlobUpload]);

  const sendMessage = useCallback(
    async (
      text: string,
      file?: EncryptedFileAttachment,
      replyTo?: ReplyReference,
      isViewOnce?: boolean,
      isVoiceNote?: boolean,
      voiceDurationSec?: number,
      opts?: { messageId?: string; extraFiles?: EncryptedFileAttachment[] }
    ): Promise<boolean> => {
      const trimmed = (text || '').slice(0, MAX_TEXT_LENGTH);
      const allFiles = [...(file ? [file] : []), ...(opts?.extraFiles || [])].slice(0, 10);
      if (!trimmed.trim() && !file) return false;
      for (const f of allFiles) {
        if (f.blob) {
          if (!storedChat || f.size > maxStoredBytes(f.name, f.type)) {
            showError('That file is too large for this chat.');
            return false;
          }
        } else if (!sanitizeAttachment(f)) {
          showError('That attachment type or size is not supported.');
          return false;
        }
      }
      if (allFiles.length > 1 && !storedChat) {
        showError('Sending several files in one message needs a cloud chat (personal, group, channel or Saved).');
        return false;
      }
      if (storedChat && isViewOnce) {
        // Stored chats keep media in server history; view-once cannot
        // be honoured there. Refuse loudly instead of silently
        // sending a permanent copy the sender thinks will vanish.
        showError('View once is not available in this chat — photos here stay in history. Nothing was sent.');
        return false;
      }
      if (storedChat) {
        // Telegram cloud model: stored server-side, works with nobody
        // else online; the other person reads it when they open the chat.
        if (!trimmed.trim() && !file) return false;
        // Scheduled sends pass their stable queue id: retries dedupe
        // server-side (/post idempotent) instead of posting twice.
        const messageId = opts?.messageId && /^[A-Za-z0-9_-]{8,80}$/.test(opts.messageId) ? opts.messageId : randomId('msg');
        const timestamp = Date.now();
        updateTimeline((prev) => [...prev.filter((i) => !(i.kind === 'message' && i.id === messageId)), {
          kind: 'message', id: messageId, senderId: participantId, senderName: displayName,
          text: trimmed || undefined, attachment: file,
          attachments: allFiles.length > 1 ? allFiles : undefined,
          messageType: file ? 'file' : 'text', timestamp, isOwn: true, status: 'sending', forwardedFrom: null,
          uploadProgress: allFiles.some((f) => f.blob)
            ? { sentBytes: 0, totalBytes: allFiles.reduce((n, f) => n + (f.blob ? f.size : 0), 0), state: 'uploading' as const } : undefined,
          isVoiceNote: Boolean(isVoiceNote), voiceDurationSec,
          replyTo, reactions: {}, recipientIds: [], deliveredBy: [], readBy: [], failedRecipientIds: [],
          receipts: { delivered: {}, read: {} }, receiptOthers: receiptOthers(),
        }]);
        try {
          const prepared = await preparePostAttachments(messageId, allFiles);
          await postStoredMessage(roomCode, { messageId, senderId: participantId, senderName: displayName, text: trimmed, timestamp,
            attachment: prepared[0], attachments: prepared.length > 1 ? prepared : undefined,
            isVoiceNote: Boolean(isVoiceNote), voiceDurationSec, replyToId: replyTo?.messageId || replyTo?.id });
          for (const f of allFiles) if (f.blob) forgetUploadId(roomCode, f.blob as File);
          if (loadOutbox().some((i) => i.id === messageId)) {
            persistOutbox(removeOutbox(loadOutbox(), messageId));
          }
          updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId ? applyStoredTick({ ...i, status: 'sent' as const }) : i));
          return true;
        } catch (err) {
          if (err instanceof UploadPaused) {
            updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId
              ? { ...i, uploadProgress: { sentBytes: i.uploadProgress?.sentBytes || 0, totalBytes: i.uploadProgress?.totalBytes || file?.size || 0, state: 'paused' as const } } : i));
            return true;
          }
          if (err instanceof UploadCancelled) {
            for (const f of allFiles) {
              if (f.uploadId) void abortUpload(roomCode, f.uploadId);
              if (f.blob) forgetUploadId(roomCode, f.blob as File);
            }
            updateTimeline((prev) => prev.filter((i) => !(i.kind === 'message' && i.id === messageId)));
            showError('Upload cancelled.');
            return true;
          }
          if (allFiles.some((f) => f.blob)) {
            // A Blob cannot ride the localStorage outbox; the bubble
            // stays with Retry, and retry resumes from the chunks
            // the server already holds (same uploadId).
            updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId
              ? { ...i, status: 'failed' as const, uploadProgress: { sentBytes: i.uploadProgress?.sentBytes || 0, totalBytes: i.uploadProgress?.totalBytes || file?.size || 0, state: 'failed' as const } } : i));
            showError(err instanceof ApiError && err.message ? err.message : 'Upload failed. Select Retry to resume it.');
            return false;
          }
          // Offline outbox (v1.2.60): a network/5xx failure keeps the
          // clock bubble and auto-retries with the SAME messageId —
          // /post dedupes, so a lost response can never double-post.
          // A 4xx refusal is permanent: failed + Retry, no queue.
          const retryable = isRetryableSendError(err instanceof ApiError ? err.status : undefined);
          if (retryable) {
            const item = failOutboxItem({
              id: messageId, roomCode, owner: myUsername(), text: trimmed,
              attachment: file, isVoiceNote: Boolean(isVoiceNote), voiceDurationSec,
              replyToId: replyTo?.messageId || replyTo?.id, replyTo,
              timestamp, attempts: 0, state: 'pending', nextRetryAt: 0,
            }, Date.now(), true);
            if (queueOutbox(item)) {
              showError('You appear to be offline — this message will send automatically when the connection returns.');
              return true;
            }
          }
          updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId ? { ...i, status: 'failed' as const } : i));
          showError(err instanceof ApiError && err.message ? err.message : 'Could not post. Check the connection and try again.');
          return false;
        }
      }
      const recipientIds = participantsRef.current
        .map((p) => p.id)
        .filter((id) => id !== participantId && !blockedRef.current.has(id));
      if (recipientIds.length === 0) {
        showError('No participant is connected to receive this message.');
        return false;
      }

      const messageId = opts?.messageId && /^[A-Za-z0-9_-]{8,80}$/.test(opts.messageId) ? opts.messageId : randomId('msg');
      const ttlMs = disappearingTtlRef.current;
      const timestamp = Date.now();
      const optimistic: TimelineItem = {
        kind: 'message',
        id: messageId,
        senderId: participantId,
        senderName: displayName,
        text: trimmed || undefined,
        attachment: file,
        messageType: file ? 'file' : 'text',
        timestamp,
        isOwn: true,
        status: 'sending',
        forwardedFrom: null,
        replyTo,
        reactions: {},
        isViewOnce: Boolean(isViewOnce),
        isVoiceNote: Boolean(isVoiceNote),
        voiceDurationSec,
        ttlMs,
        expiresAt: ttlMs > 0 ? timestamp + ttlMs : undefined,
        recipientIds,
        deliveredBy: [],
        readBy: [],
        failedRecipientIds: [],
      };
      updateTimeline((prev) => [...prev.filter((i) => !(i.kind === 'message' && i.id === messageId)), optimistic]);

      const payload: EncryptedInnerPayload = {
        version: 2,
        kind: 'chat_message',
        messageId,
        text: trimmed || undefined,
        attachment: file,
        replyTo,
        isViewOnce: Boolean(isViewOnce),
        isVoiceNote: Boolean(isVoiceNote),
        voiceDurationSec,
        ttlMs,
        expiresAt: optimistic.expiresAt,
      };
      // MITM warn-level gate: key exchange is unauthenticated, so warn
      // (once per peer) until fingerprints are verified. Sending is not
      // blocked — group mode verification is per-peer — but the state is
      // exposed (unverifiedPeerIds) for the UI to show persistently.
      const unverified = recipientIds.filter(
        (id) => !(cryptoRef.current.verifiedPeerIds as string[]).includes(id) && !unverifiedWarnedRef.current.has(id)
      );
      if (unverified.length > 0) {
        for (const id of unverified) unverifiedWarnedRef.current.add(id);
        showError('Fingerprint not verified — compare safety numbers first, or the relay could intercept.');
      }
      const result = await sendEncryptedPayload(payload, messageId, { recipientIds, timestamp });
      updateTimeline((prev) =>
        prev.map((item) => {
          if (item.kind !== 'message' || item.id !== messageId) return item;
          return recomputeDeliveryStatus({
            ...item,
            status: result.ok ? 'sent' : result.sentRecipientIds.length > 0 ? 'partial' : 'failed',
            failedRecipientIds: result.failedRecipientIds,
          });
        })
      );
      if (!result.ok && result.sentRecipientIds.length > 0) {
        showError('Message delivered to some participants only. Tap retry for the rest.');
      }
      return result.ok;
    },
    [displayName, participantId, recomputeDeliveryStatus, roomCode, sendEncryptedPayload, showError, storedChat, updateTimeline, applyStoredTick, loadOutbox, persistOutbox, queueOutbox, receiptOthers, myUsername, runBlobUpload]
  );

  const retrySendMessage = useCallback(
    async (messageId: string): Promise<boolean> => {
      const message = timelineRef.current.find(
        (item): item is TimelineItem & ChatMessage =>
          item.kind === 'message' && item.id === messageId && item.senderId === participantId
      );
      if (!message || (message.status !== 'failed' && message.status !== 'partial' && message.uploadProgress?.state !== 'paused')) return false;
      if (storedChat && message.isViewOnce) {
        showError('View once is not available in this chat — nothing was sent.');
        return false;
      }
      if (storedChat) {
        // Stored posts have no peer recipients; retry = re-post with
        // the same messageId (/post dedupes server-side). A queued
        // outbox item just gets a fresh budget and an immediate flush.
        const queued = loadOutbox().find((i) => i.id === messageId);
        updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId ? { ...i, status: 'sending' as const } : i));
        if (queued) {
          persistOutbox(loadOutbox().map((i) => (i.id === messageId ? rearmOutboxItem(i) : i)));
          await flushOutbox();
          return !loadOutbox().some((i) => i.id === messageId && i.state === 'failed');
        }
        try {
          const retryFiles = message.attachments?.length
            ? message.attachments : (message.attachment ? [message.attachment] : []);
          const prepared = await preparePostAttachments(messageId, retryFiles);
          await postStoredMessage(roomCode, { messageId, senderId: participantId, senderName: message.senderName, text: message.text || '', timestamp: message.timestamp,
            attachment: prepared[0], attachments: prepared.length > 1 ? prepared : undefined,
            isVoiceNote: message.isVoiceNote, voiceDurationSec: message.voiceDurationSec, replyToId: message.replyTo?.messageId || message.replyTo?.id });
          for (const f of retryFiles) if (f.blob) forgetUploadId(roomCode, f.blob as File);
          updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId ? applyStoredTick({ ...i, status: 'sent' as const, failedRecipientIds: [] }) : i));
          return true;
        } catch (err) {
          if (err instanceof UploadPaused) {
            updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId
              ? { ...i, status: 'sending' as const, uploadProgress: { sentBytes: i.uploadProgress?.sentBytes || 0, totalBytes: message.attachment?.size || 0, state: 'paused' as const } } : i));
            return true;
          }
          if (err instanceof UploadCancelled) {
            for (const f of (message.attachments?.length ? message.attachments : [message.attachment])) {
              if (f?.uploadId) void abortUpload(roomCode, f.uploadId);
              if (f?.blob) forgetUploadId(roomCode, f.blob as File);
            }
            updateTimeline((prev) => prev.filter((i) => !(i.kind === 'message' && i.id === messageId)));
            return true;
          }
          if ((message.attachments?.length ? message.attachments : [message.attachment]).some((f) => f?.blob)) {
            updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId
              ? { ...i, status: 'failed' as const, uploadProgress: { sentBytes: i.uploadProgress?.sentBytes || 0, totalBytes: i.uploadProgress?.totalBytes || message.attachment?.size || 0, state: 'failed' as const } } : i));
            showError(err instanceof ApiError && err.message ? err.message : 'Upload failed. Tap Retry to resume it.');
            return false;
          }
          const retryable = isRetryableSendError(err instanceof ApiError ? err.status : undefined);
          if (retryable && queueOutbox(failOutboxItem({
            id: messageId, roomCode, owner: myUsername(), text: message.text || '',
            attachment: message.attachment, isVoiceNote: message.isVoiceNote,
            voiceDurationSec: message.voiceDurationSec,
            replyToId: message.replyTo?.messageId || message.replyTo?.id, replyTo: message.replyTo,
            timestamp: message.timestamp, attempts: 0, state: 'pending', nextRetryAt: 0,
          }, Date.now(), true))) {
            showError('You appear to be offline — this message will send automatically when the connection returns.');
            return true;
          }
          updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId ? { ...i, status: 'failed' as const } : i));
          showError('Could not post. Check the connection and try again.');
          return false;
        }
      }
      const currentIds = new Set(participantsRef.current.map((p) => p.id));
      const retryRecipients = (message.failedRecipientIds?.length
        ? message.failedRecipientIds
        : message.recipientIds || []
      ).filter((id) => currentIds.has(id) && !blockedRef.current.has(id));
      if (retryRecipients.length === 0) {
        showError('The participant who missed this message is no longer in the room.');
        return false;
      }
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId ? { ...item, status: 'sending' } : item
        )
      );
      const payload: EncryptedInnerPayload = {
        version: 2,
        kind: 'chat_message',
        messageId,
        text: message.text,
        attachment: message.attachment,
        replyTo: message.replyTo,
        isViewOnce: message.isViewOnce,
        isVoiceNote: message.isVoiceNote,
        voiceDurationSec: message.voiceDurationSec,
        ttlMs: message.ttlMs || 0,
        expiresAt: message.expiresAt,
      };
      const result = await sendEncryptedPayload(payload, messageId, {
        recipientIds: retryRecipients,
        timestamp: message.timestamp,
      });
      updateTimeline((prev) =>
        prev.map((item) => {
          if (item.kind !== 'message' || item.id !== messageId) return item;
          const stillFailed = Array.from(
            new Set([...(item.failedRecipientIds || []).filter((id) => !retryRecipients.includes(id)), ...result.failedRecipientIds])
          );
          return recomputeDeliveryStatus({
            ...item,
            status: result.ok ? 'sent' : result.sentRecipientIds.length > 0 ? 'partial' : 'failed',
            failedRecipientIds: stillFailed,
          });
        })
      );
      return result.ok;
    },
    [participantId, recomputeDeliveryStatus, roomCode, sendEncryptedPayload, showError, storedChat, updateTimeline, applyStoredTick, flushOutbox, loadOutbox, persistOutbox, queueOutbox, myUsername, runBlobUpload]
  );

  /** Pause/resume/cancel an in-flight chunked upload from its bubble. */
  const controlUpload = useCallback((messageId: string, action: 'pause' | 'resume' | 'cancel') => {
    const control = uploadControlsRef.current.get(messageId);
    if (action === 'pause' && control) { control.paused = true; return; }
    if (action === 'cancel') {
      if (control) { control.cancelled = true; return; }
      // Paused/failed: no live manager, clean up directly.
      const message = timelineRef.current.find(
        (i): i is TimelineItem & ChatMessage => i.kind === 'message' && i.id === messageId);
      if (message?.attachment?.uploadId) void abortUpload(roomCodeRef.current, message.attachment.uploadId);
      if (message?.attachment?.blob) forgetUploadId(roomCodeRef.current, message.attachment.blob as File);
      updateTimeline((prev) => prev.filter((i) => !(i.kind === 'message' && i.id === messageId)));
      return;
    }
    if (action === 'resume') void retrySendMessage(messageId);
  }, [retrySendMessage, updateTimeline]);

  const sendReaction = useCallback(
    async (messageId: string, emoji: string) => {
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      if (!target || target.kind !== 'message') return;
      // Stored chats key reactions by verified username (participantId
      // dies with the session); encrypted rooms keep participantId.
      const myId = storedChat && displayNameRef.current
        ? displayNameRef.current.toLowerCase() : participantId;
      const alreadyMine = (target.reactions?.[emoji] || [])
        .some((id) => id === participantId || id === myId);
      const action = alreadyMine ? 'remove' : 'add';
      const previousReactions = target.reactions;
      updateTimeline((prev) =>
        prev.map((item) => {
          if (item.kind !== 'message' || item.id !== messageId) return item;
          const reactions: Record<string, string[]> = {};
          for (const [key, ids] of Object.entries(item.reactions || {}) as Array<[string, string[]]>) {
            const filtered = ids.filter((id) => id !== participantId && id !== myId);
            if (filtered.length > 0) reactions[key] = filtered;
          }
          if (action === 'add') reactions[emoji] = [...(reactions[emoji] || []), myId];
          return { ...item, reactions };
        })
      );
      const rollbackReactions = () =>
        updateTimeline((prev) =>
          prev.map((item) =>
            item.kind === 'message' && item.id === messageId
              ? { ...item, reactions: previousReactions }
              : item
          )
        );
      if (storedChat) {
        try {
          const meta = await reactStoredMessage(roomCode, messageId, emoji, action);
          updateTimeline((prev) => prev.map((item) =>
            item.kind === 'message' && item.id === messageId && !item.isDeleted
              ? { ...item, isPinned: meta.isPinned, reactions: meta.reactions } : item));
        } catch { rollbackReactions(); showError('Reaction not saved. Check your connection and try again.'); }
        return;
      }
      await dispatchAction(
        { version: 2, kind: 'reaction', messageId, emoji, action, participantId },
        rollbackReactions
      );
    },
    [dispatchAction, loadOutbox, participantId, persistOutbox, roomCode, showError, storedChat, updateTimeline]
  );

  const sendEdit = useCallback(
    async (messageId: string, newText: string) => {
      const trimmed = newText.trim().slice(0, MAX_TEXT_LENGTH);
      if (!trimmed) return;
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      // History copies carry senderId=username, live copies the
      // ephemeral participantId — isOwn covers both (menu uses it too).
      if (!target || target.kind !== 'message' || !(target.senderId === participantId || target.isOwn || (displayNameRef.current && target.senderName.toLowerCase() === displayNameRef.current.toLowerCase())) || target.isDeleted) return;
      const previousText = target.text;
      const wasEdited = target.isEdited;
      const previousForwardedFrom = target.forwardedFrom;
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId
            ? { ...item, text: trimmed, isEdited: true, forwardedFrom: item.forwardedFrom === undefined ? displayParts(item.text || '', undefined).forwardedFrom : item.forwardedFrom }
            : item
        )
      );
      const rollback = () =>
        updateTimeline((prev) =>
          prev.map((item) =>
            item.kind === 'message' && item.id === messageId && item.text === trimmed
              ? { ...item, text: previousText, isEdited: wasEdited, forwardedFrom: previousForwardedFrom }
              : item
          )
        );
      if (storedChat) {
        // Server-side edit: survives reload, reaches offline members.
        try { await editStoredMessage(roomCode, messageId, trimmed); }
        catch { rollback(); showError('Edit not saved. Check your connection and try again.'); }
        return;
      }
      await dispatchAction({ version: 2, kind: 'edit', messageId, newText: trimmed }, rollback);
    },
    [dispatchAction, participantId, roomCode, showError, storedChat, updateTimeline]
  );

  const sendDelete = useCallback(
    async (messageId: string, deleteType: 'me' | 'everyone') => {
      // Still queued in the outbox = never reached the server:
      // deleting just drops the queue item + bubble (a server
      // tombstone call would 404 and roll the bubble back).
      if (storedChat && loadOutbox().some((i) => i.id === messageId)) {
        persistOutbox(removeOutbox(loadOutbox(), messageId));
        updateTimeline((prev) => prev.filter((item) => !(item.kind === 'message' && item.id === messageId)));
        return;
      }
      if (deleteType === 'me') {
        const idx = timelineRef.current.findIndex((item) => item.kind === 'message' && item.id === messageId);
        const removed = idx >= 0 ? timelineRef.current[idx] : null;
        updateTimeline((prev) => prev.filter((item) => !(item.kind === 'message' && item.id === messageId)));
        if (storedChat) {
          // Server tombstone: reopen par wapas nahi aayega.
          try { await deleteForMeStoredMessage(roomCode, messageId); }
          catch {
            if (removed) updateTimeline((prev) => {
              const next = [...prev];
              next.splice(Math.min(idx, next.length), 0, removed);
              return next;
            });
            showError('Delete not saved. Check your connection and try again.');
          }
        }
        return;
      }
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      if (!target || target.kind !== 'message' || !(target.senderId === participantId || target.isOwn || (displayNameRef.current && target.senderName.toLowerCase() === displayNameRef.current.toLowerCase()))) return;
      const previousItem = target;
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId
            ? { ...item, isDeleted: true, text: undefined, attachment: undefined, replyTo: undefined, reactions: {}, isPinned: false }
            : item
        )
      );
      const rollback = () =>
        updateTimeline((prev) =>
          prev.map((item) =>
            item.kind === 'message' && item.id === messageId && item.isDeleted
              ? previousItem
              : item
          )
        );
      if (storedChat) {
        // Server tombstone: deleted for everyone, reload par wapas nahi.
        try { await deleteStoredMessage(roomCode, messageId); }
        catch { rollback(); showError('Delete not saved. Check your connection and try again.'); }
        return;
      }
      await dispatchAction({ version: 2, kind: 'delete', messageId, deleteType: 'everyone' }, rollback);
    },
    [dispatchAction, participantId, roomCode, showError, storedChat, updateTimeline]
  );

  const sendPin = useCallback(
    async (messageId: string, isPinned: boolean) => {
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      const wasPinned = target && target.kind === 'message' ? target.isPinned : undefined;
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId ? { ...item, isPinned } : item
        )
      );
      const rollbackPin = () =>
        updateTimeline((prev) =>
          prev.map((item) =>
            item.kind === 'message' && item.id === messageId && item.isPinned === isPinned
              ? { ...item, isPinned: wasPinned }
              : item
          )
        );
      if (storedChat) {
        try {
          const meta = await pinStoredMessage(roomCode, messageId, isPinned);
          updateTimeline((prev) => prev.map((item) =>
            item.kind === 'message' && item.id === messageId && !item.isDeleted
              ? { ...item, isPinned: meta.isPinned, reactions: meta.reactions } : item));
        } catch { rollbackPin(); showError('Pin not saved. Check your connection and try again.'); }
        return;
      }
      await dispatchAction({ version: 2, kind: 'pin', messageId, isPinned }, rollbackPin);
    },
    [dispatchAction, roomCode, showError, storedChat, updateTimeline]
  );

  const sendViewOnceAck = useCallback(
    async (messageId: string) => {
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      if (!target || target.kind !== 'message' || target.senderId === participantId || target.isViewed) return;
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId
            ? { ...item, isViewed: true, viewedAt: Date.now(), attachment: undefined }
            : item
        )
      );
      const payload: EncryptedInnerPayload = {
        version: 2,
        kind: 'view_once_opened',
        messageId,
        viewerId: participantId,
      };
      const result = await sendEncryptedPayload(payload, randomId('view'), {
        recipientId: target.senderId,
      });
      if (result.sentRecipientIds.length === 0) {
        // Keep the local copy destroyed (it was opened) but tell the user
        // the sender could not be notified.
        showError('Viewed locally, but the sender could not be notified.');
      }
    },
    [participantId, sendEncryptedPayload, showError, updateTimeline]
  );

  const setDisappearingTimer = useCallback(
    async (ttlMs: number) => {
      if (!ALLOWED_TTL_MS.has(ttlMs)) return;
      const previousTtl = disappearingTtlRef.current;
      setDisappearingTtl(ttlMs);
      await dispatchAction(
        { version: 2, kind: 'disappearing_timer', ttlMs, setBy: participantId },
        () => setDisappearingTtl(previousTtl)
      );
    },
    [dispatchAction, participantId, setDisappearingTtl]
  );

  const burnRoom = useCallback(async () => {
    const previous = timelineRef.current;
    unreadReceivedRef.current.clear();
    pendingEncryptedRef.current.clear();
    pendingHistoryRef.current.clear();
    try { window.dispatchEvent(new CustomEvent('voidchat-history-cleared', { detail: roomCodeRef.current })); } catch { /* non-browser */ }
    setTimeline([
      {
        kind: 'system',
        id: randomId('sys'),
        type: 'system',
        content: 'You cleared the chat history.',
        timestamp: Date.now(),
      },
    ]);
    await dispatchAction(
      { version: 2, kind: 'burn_room', burnerId: participantId, timestamp: Date.now() },
      // Merge back: previous items plus anything that arrived meanwhile.
      () =>
        updateTimeline((prev) => {
          const previousIds = new Set(previous.map((i) => i.id));
          const arrivedMeanwhile = prev.filter((i) => !previousIds.has(i.id) && i.kind === 'message');
          return [...previous, ...arrivedMeanwhile].sort((a, b) => a.timestamp - b.timestamp);
        })
    );
  }, [dispatchAction, participantId, setTimeline, updateTimeline]);

  const blockParticipant = useCallback(
    (targetId: string) => {
      if (targetId === participantId) return;
      const next = new Set(blockedRef.current);
      next.add(targetId);
      blockedRef.current = next;
      setBlockedState(next);
      clearTypingUser(targetId);
      if (callPeerIdRef.current === targetId && callStateRef.current !== 'idle') {
        cleanupCall('ended');
      }
    },
    [cleanupCall, clearTypingUser, participantId]
  );

  const unblockParticipant = useCallback(
    (targetId: string) => {
      const next = new Set(blockedRef.current);
      next.delete(targetId);
      blockedRef.current = next;
      setBlockedState(next);
      void sendKeyExchange(targetId);
    },
    [sendKeyExchange]
  );

  const sendTyping = useCallback(
    (isTyping: boolean) => {
      if (!joinedRef.current) return;
      const now = Date.now();
      if (isTyping) {
        if (typingSentRef.current && now - lastTypingSentAtRef.current < 2000) return;
        typingSentRef.current = true;
        lastTypingSentAtRef.current = now;
      } else {
        if (!typingSentRef.current) return;
        typingSentRef.current = false;
      }
      sendFrame({ type: 'typing', roomCode, senderId: participantId, isTyping });
    },
    [participantId, roomCode, sendFrame]
  );

  const otherParticipants = participants.filter(
    (p) => p.id !== participantId && !blockedParticipantIds.has(p.id)
  );
  const missingKeyPeerIds = otherParticipants
    .map((p) => p.id)
    .filter((id) => !(crypto.peerIds as string[]).includes(id));
  // Stored (cloud) chats post over HTTP with optimistic bubble +
  // failed/retry state, so the composer must not wait for the socket:
  // typing/sending works the moment the chat opens, even while the
  // live connection is still connecting or reconnecting.
  const isReadyToSend = storedChat
    ? true
    : status === 'connected' && otherParticipants.length > 0 && missingKeyPeerIds.length === 0;

  return {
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
    unverifiedPeerIds: crypto.unverifiedPeerIds,
    hasUnverifiedPeers: crypto.hasUnverifiedPeers,
    isReadyToSend,
    missingKeyCount: missingKeyPeerIds.length,
    otherParticipantCount: otherParticipants.length,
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
  };
}
