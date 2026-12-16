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
import { getWebSocketUrl, getRoomHistory, postStoredMessage } from '../services/api.ts';
import { useCryptoSession } from './useCryptoSession.ts';
import { CallState } from '../client/components/VoiceCallModal.tsx';

const MAX_TEXT_LENGTH = 2000;
const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const ALLOWED_TTL_MS = new Set([0, 30_000, 5 * 60_000, 60 * 60_000, 24 * 60 * 60_000]);

const ALLOWED_DATA_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/aac',
  'audio/x-m4a',
  'audio/m4a',
  'application/pdf',
  'text/plain',
  'application/zip',
]);

export function isSafeAttachmentUrl(url: string | undefined): boolean {
  if (!url) return false;
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url.trim());
  if (!match) return false;
  return ALLOWED_DATA_MIME.has(match[1].toLowerCase());
}

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export function formatTtlLabel(ttlMs: number): string {
  if (ttlMs <= 0) return 'Off';
  if (ttlMs < 60000) return `${Math.round(ttlMs / 1000)}s`;
  if (ttlMs < 3600000) return `${Math.round(ttlMs / 60000)}m`;
  return `${Math.round(ttlMs / 3600000)}h`;
}

export interface UseRoomSocketOptions {
  roomCode: string;
  participantId: string;
  displayName: string;
  onExpired?: () => void;
  onError?: (error: string) => void;
  /** Channels / Saved Messages: stored posts, no peer or E2EE key needed. */
  storedChat?: boolean;
}

function randomId(prefix: string): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${uuid}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanShortString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned || Array.from(cleaned).length > maxLength) return null;
  return cleaned;
}

function validMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
}

function sanitizeAttachment(value: unknown): EncryptedFileAttachment | null {
  if (!isRecord(value)) return null;
  const name = cleanShortString(value.name, 180);
  const type = typeof value.type === 'string' ? value.type.toLowerCase() : '';
  const size = value.size;
  const dataUrl = typeof value.dataUrl === 'string' ? value.dataUrl : '';
  if (!name || !ALLOWED_DATA_MIME.has(type)) return null;
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0 || size > MAX_ATTACHMENT_BYTES) {
    return null;
  }
  if (!isSafeAttachmentUrl(dataUrl)) return null;
  const mimeInUrl = /^data:([^;,]+);base64,/i.exec(dataUrl)?.[1].toLowerCase();
  // Some recorders label MP4 audio as audio/mp4 while the data URL says
  // video/mp4 (and vice versa); allow that one container equivalence.
  const equivalent =
    (type === 'audio/mp4' && mimeInUrl === 'video/mp4') ||
    (type === 'video/mp4' && mimeInUrl === 'audio/mp4');
  if (mimeInUrl !== type && !equivalent) return null;
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const decodedBytes = Math.floor((base64.length * 3) / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
  if (decodedBytes > MAX_ATTACHMENT_BYTES) return null;
  if (Math.abs(decodedBytes - size) > 2048) return null;
  return { name, size, type, dataUrl };
}

function sanitizeReply(value: unknown): ReplyReference | undefined {
  if (!isRecord(value)) return undefined;
  const id = validMessageId(value.id) ? value.id : validMessageId(value.messageId) ? value.messageId : null;
  const senderName = cleanShortString(value.senderName, 32);
  if (!id || !senderName) return undefined;
  const text = typeof value.text === 'string' ? value.text.slice(0, 300) : undefined;
  const snippet = typeof value.snippet === 'string' ? value.snippet.slice(0, 300) : undefined;
  const fileName = typeof value.fileName === 'string' ? value.fileName.slice(0, 180) : undefined;
  return {
    id,
    messageId: id,
    senderId: validMessageId(value.senderId) ? value.senderId : undefined,
    senderName,
    text,
    snippet,
    isFile: Boolean(value.isFile),
    fileName,
    isViewOnce: Boolean(value.isViewOnce),
  };
}

/**
 * Validates a decrypted inner payload and rewrites every actor field from
 * the authenticated envelope sender. Returns null for anything malformed.
 */
function sanitizeInnerPayload(raw: unknown, senderId: string): EncryptedV2Payload | null {
  if (!isRecord(raw)) return null;

  // Legacy payloads (pre-v2 clients): { type?: 'text'|'file', text?, attachment? }
  if (raw.version !== 2) {
    const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT_LENGTH) : undefined;
    const attachment = raw.attachment ? sanitizeAttachment(raw.attachment) : undefined;
    if (raw.attachment && !attachment) return null;
    if (!text && !attachment) return null;
    return {
      version: 2,
      kind: 'chat_message',
      messageId: '',
      text,
      attachment: attachment || undefined,
    };
  }

  switch (raw.kind) {
    case 'chat_message': {
      if (!validMessageId(raw.messageId)) return null;
      const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT_LENGTH) : undefined;
      const attachment = raw.attachment ? sanitizeAttachment(raw.attachment) : undefined;
      if (raw.attachment && !attachment) return null;
      if (!text && !attachment) return null;
      const ttlMs =
        typeof raw.ttlMs === 'number' && ALLOWED_TTL_MS.has(raw.ttlMs) ? raw.ttlMs : 0;
      const voiceDurationSec =
        typeof raw.voiceDurationSec === 'number' && Number.isFinite(raw.voiceDurationSec)
          ? Math.min(120, Math.max(0, Math.round(raw.voiceDurationSec)))
          : undefined;
      return {
        version: 2,
        kind: 'chat_message',
        messageId: raw.messageId,
        text,
        attachment: attachment || undefined,
        replyTo: sanitizeReply(raw.replyTo),
        isViewOnce: Boolean(raw.isViewOnce),
        isVoiceNote: Boolean(raw.isVoiceNote),
        voiceDurationSec,
        ttlMs,
      };
    }
    case 'reaction': {
      if (!validMessageId(raw.messageId)) return null;
      const emoji = cleanShortString(raw.emoji, 16);
      if (!emoji || (raw.action !== 'add' && raw.action !== 'remove')) return null;
      return {
        version: 2,
        kind: 'reaction',
        messageId: raw.messageId,
        emoji,
        action: raw.action,
        participantId: senderId,
      };
    }
    case 'edit': {
      if (!validMessageId(raw.messageId)) return null;
      const newText = typeof raw.newText === 'string' ? raw.newText.trim().slice(0, MAX_TEXT_LENGTH) : '';
      if (!newText) return null;
      return { version: 2, kind: 'edit', messageId: raw.messageId, newText };
    }
    case 'delete':
      if (!validMessageId(raw.messageId)) return null;
      return { version: 2, kind: 'delete', messageId: raw.messageId, deleteType: 'everyone' };
    case 'pin':
      if (!validMessageId(raw.messageId) || typeof raw.isPinned !== 'boolean') return null;
      return { version: 2, kind: 'pin', messageId: raw.messageId, isPinned: raw.isPinned };
    case 'view_once_opened':
      if (!validMessageId(raw.messageId)) return null;
      return { version: 2, kind: 'view_once_opened', messageId: raw.messageId, viewerId: senderId };
    case 'disappearing_timer':
      if (typeof raw.ttlMs !== 'number' || !ALLOWED_TTL_MS.has(raw.ttlMs)) return null;
      return { version: 2, kind: 'disappearing_timer', ttlMs: raw.ttlMs, setBy: senderId };
    case 'delivery_ack':
      if (!validMessageId(raw.messageId)) return null;
      return {
        version: 2,
        kind: 'delivery_ack',
        messageId: raw.messageId,
        deliveredTo: senderId,
        timestamp: Date.now(),
      };
    case 'read_ack':
      if (!validMessageId(raw.messageId)) return null;
      return {
        version: 2,
        kind: 'read_ack',
        messageId: raw.messageId,
        readBy: senderId,
        timestamp: Date.now(),
      };
    case 'burn_room':
      return { version: 2, kind: 'burn_room', burnerId: senderId, timestamp: Date.now() };
    case 'history_sync': {
      if (!Array.isArray(raw.messages)) return null;
      const messages: Array<{
        messageId: string;
        senderId: string;
        senderName: string;
        text: string;
        timestamp: number;
        isEdited?: boolean;
        isPinned?: boolean;
      }> = [];
      for (const entry of raw.messages.slice(0, 100)) {
        if (!isRecord(entry)) continue;
        if (!validMessageId(entry.messageId) || !validMessageId(entry.senderId)) continue;
        const senderName = cleanShortString(entry.senderName, 32);
        const text = typeof entry.text === 'string' ? entry.text.slice(0, MAX_TEXT_LENGTH) : '';
        const timestamp =
          typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) && entry.timestamp > 0
            ? entry.timestamp
            : null;
        if (!senderName || !text || !timestamp) continue;
        messages.push({
          messageId: entry.messageId,
          senderId: entry.senderId,
          senderName,
          text,
          timestamp,
          isEdited: Boolean(entry.isEdited),
          isPinned: Boolean(entry.isPinned),
        });
      }
      if (messages.length === 0) return null;
      return { version: 2, kind: 'history_sync', messages };
    }
    case 'webrtc_signal': {
      const signalType = raw.signalType;
      if (
        signalType !== 'offer' &&
        signalType !== 'answer' &&
        signalType !== 'ice_candidate' &&
        signalType !== 'hangup' &&
        signalType !== 'reject'
      ) {
        return null;
      }
      const sdp = typeof raw.sdp === 'string' && raw.sdp.length <= 100_000 ? raw.sdp : undefined;
      if ((signalType === 'offer' || signalType === 'answer') && !sdp) return null;
      let candidate: RTCIceCandidateInit | undefined;
      if (signalType === 'ice_candidate') {
        if (!isRecord(raw.candidate) || typeof raw.candidate.candidate !== 'string') return null;
        if (raw.candidate.candidate.length > 10_000) return null;
        candidate = {
          candidate: raw.candidate.candidate,
          sdpMid: typeof raw.candidate.sdpMid === 'string' ? raw.candidate.sdpMid.slice(0, 64) : null,
          sdpMLineIndex:
            typeof raw.candidate.sdpMLineIndex === 'number' ? raw.candidate.sdpMLineIndex : null,
          usernameFragment:
            typeof raw.candidate.usernameFragment === 'string'
              ? raw.candidate.usernameFragment.slice(0, 128)
              : null,
        };
      }
      return {
        version: 2,
        kind: 'webrtc_signal',
        signalType,
        callId: validMessageId(raw.callId) ? raw.callId : undefined,
        sdp,
        candidate,
        senderId,
        timestamp: Date.now(),
      };
    }
    default:
      return null;
  }
}

interface SendResult {
  ok: boolean;
  sentRecipientIds: string[];
  failedRecipientIds: string[];
  recipientIds: string[];
}

type MessageFrame = Extract<ServerMessage, { type: 'message' }>;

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

  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const seenOrderRef = useRef<string[]>([]);
  const pendingEncryptedRef = useRef<Map<string, Array<{ frame: MessageFrame; attempts: number }>>>(new Map());
  const inboundQueueRef = useRef<Promise<void>>(Promise.resolve());
  const unreadReceivedRef = useRef<Map<string, string>>(new Map());
  const pendingHistoryRef = useRef<Set<string>>(new Set());
  const typingUsersRef = useRef<Map<string, { name: string; timer: ReturnType<typeof setTimeout> }>>(new Map());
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

  const crypto = useCryptoSession();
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
    const next = updater(timelineRef.current);
    timelineRef.current = next;
    setTimelineState(next);
    return next;
  }, []);

  const setTimeline = useCallback(
    (next: TimelineItem[]) => {
      timelineRef.current = next;
      setTimelineState(next);
    },
    []
  );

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
    if (seenOrderRef.current.length > 2000) {
      const oldest = seenOrderRef.current.splice(0, seenOrderRef.current.length - 2000);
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

      const aad: AadMetadata = {
        version: 2,
        roomCode,
        senderId: participantId,
        messageId,
        type: 'message',
      };
      const payloadString = JSON.stringify(payload);
      const timestamp = opts?.timestamp ?? Date.now();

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
                    // Group: word-to-word server storage for documentation.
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
                  };
            return { recipientId, frame };
          })
        );
      } catch {
        return { ok: false, sentRecipientIds: [], failedRecipientIds: recipientIds, recipientIds };
      }

      const sentRecipientIds: string[] = [];
      const failedRecipientIds: string[] = [...missing];
      for (const { recipientId, frame } of envelopes) {
        if (sendFrame(frame)) sentRecipientIds.push(recipientId);
        else failedRecipientIds.push(recipientId);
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
        }));
      if (messages.length === 0) return;
      await sendEncryptedPayload(
        { version: 2, kind: 'history_sync', messages },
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
  }, [cleanupCall, createPeerConnection, flushIceQueue, sendCallSignal, showError]);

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
        } else {
          iceQueueRef.current.push(payload.candidate);
        }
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
    if (recipients.length > 0 && recipients.every((id) => read.has(id))) status = 'read';
    else if (recipients.length > 0 && recipients.every((id) => delivered.has(id))) status = 'delivered';
    else if (failed.length > 0 && failed.length >= recipients.length && recipients.length > 0) status = 'failed';
    else if (failed.length > 0) status = 'partial';
    else if (status === 'sending' || status === 'failed' || status === 'partial') status = 'sent';
    return { ...message, status, failedRecipientIds: failed } as T;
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
            ttlMs,
            expiresAt: ttlMs > 0 ? receivedAt + ttlMs : undefined,
          };
          updateTimeline((prev) => [...prev, message]);
          setPeerLastSeen(receivedAt);
          await sendAck('delivery_ack', messageId, senderId);
          if (isDocumentActive()) {
            await sendAck('read_ack', messageId, senderId);
          } else {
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
                ? { ...item, text: payload.newText, isEdited: true }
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
              return recomputeDeliveryStatus({ ...item, deliveredBy, readBy });
            })
          );
          return;
        }
        case 'burn_room': {
          unreadReceivedRef.current.clear();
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
          // Late-joiner history: merge previous text messages we do not
          // already have, in original timestamp order. Duplicates (if more
          // than one participant sends) are dropped by messageId.
          const existingIds = new Set(
            timelineRef.current.filter((i) => i.kind === 'message').map((i) => i.id)
          );
          const fresh: TimelineItem[] = payload.messages
            .filter((m) => !existingIds.has(m.messageId))
            .map((m) => ({
              kind: 'message' as const,
              id: m.messageId,
              senderId: m.senderId,
              senderName: m.senderName,
              text: m.text,
              messageType: 'text' as const,
              timestamp: m.timestamp,
              isOwn: m.senderId === participantId,
              status: 'sent' as const,
              reactions: {},
              isEdited: m.isEdited,
              isPinned: m.isPinned,
            }));
          if (fresh.length > 0) {
            for (const m of fresh) markSeen(m.id);
            updateTimeline((prev) =>
              [...prev, ...fresh].sort((a, b) => a.timestamp - b.timestamp)
            );
            addSystem(`Previous chat loaded (${fresh.length} messages).`);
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
          setRoomMode(frame.mode || 'private');
          setMaxParticipants(frame.maxParticipants || (frame.mode === 'group' ? 10 : 2));
          setParticipants(frame.participants || []);
          updateExpiresAt(frame.expiresAt);
          joinedRef.current = true;
          reconnectAttemptsRef.current = 0;
          setStatus('connected');
          setErrorBannerState(null);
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
            addSystem(`${frame.participant.displayName} joined the room.`);
            pendingHistoryRef.current.add(frame.participant.id);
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
          addSystem(`${frame.displayName} left the room.`);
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
          updateExpiresAt(frame.expiresAt);
          if (frame.senderId === participantId) return;
          if (timelineRef.current.some((i) => i.kind === 'message' && i.id === frame.messageId)) return;
          updateTimeline((prev) => [...prev, {
            kind: 'message' as const, id: frame.messageId, senderId: frame.senderId,
            senderName: frame.senderName || 'Unknown', text: frame.text,
            messageType: 'text' as const, timestamp: frame.timestamp,
            isOwn: false, status: 'sent' as const, reactions: {},
          }].sort((a, b) => a.timestamp - b.timestamp));
          return;
        }
        case 'poll-update': {
          window.dispatchEvent(new CustomEvent('teamchat-poll-update', { detail: frame }));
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
          if (
            frame.code === 'ROOM_NOT_FOUND' ||
            frame.code === 'ROOM_EXPIRED' ||
            frame.code === 'ROOM_FULL'
          ) {
            terminalRef.current = true;
            joinedRef.current = false;
            setStatus('disconnected');
            showError(frame.message, true);
            if (frame.code !== 'ROOM_FULL') onExpiredRef.current?.();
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
      cleanupCall,
      clearTypingUser,
      participantId,
      processMessageFrame,
      recomputeDeliveryStatus,
      refreshTypingLabel,
      sendHistoryTo,
      sendKeyExchange,
      setParticipants,
      setRoomMode,
      setStatus,
      showError,
      updateExpiresAt,
      updateTimeline,
    ]
  );

  const enqueueServerFrame = useCallback(
    (frame: ServerMessage) => {
      inboundQueueRef.current = inboundQueueRef.current
        .then(() => processServerFrame(frame))
        .catch(() => undefined);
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
      sendFrame({ type: 'join', roomCode, participantId, displayName });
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
      let frame: ServerMessage;
      try {
        frame = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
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
      if (event.code === 4003 || event.code === 4004) {
        terminalRef.current = true;
        setStatus('disconnected');
        return;
      }
      setStatus('reconnecting');
      reconnectAttemptsRef.current += 1;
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
  }, [displayName, enqueueServerFrame, participantId, roomCode, sendFrame, setStatus, showError, stopHeartbeat, updateExpiresAt]);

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
  }, [cleanupCall, participantId, roomCode, sendFrame, setStatus, stopHeartbeat]);

  useEffect(() => {
    manualLeaveRef.current = false;
    terminalRef.current = false;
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
    };
    // connect identity changes only when room/participant/name change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode, participantId, displayName]);

  // Telegram-style: load stored group history so old chats can be read.
  useEffect(() => {
    let cancelled = false;
    void getRoomHistory(roomCode).then((history) => {
      if (cancelled || history.length === 0) return;
      const existingIds = new Set(timelineRef.current.filter((i) => i.kind === 'message').map((i) => i.id));
      const fresh: TimelineItem[] = history
        .filter((m) => m.plainText && !existingIds.has(m.messageId))
        .map((m) => ({
          kind: 'message' as const,
          id: m.messageId,
          senderId: m.senderId,
          senderName: m.senderName || 'Unknown',
          text: m.plainText as string,
          messageType: 'text' as const,
          timestamp: m.timestamp,
          isOwn: m.senderName === displayName,
          status: 'sent' as const,
          reactions: {},
        }));
      if (fresh.length > 0) {
        updateTimeline((prev) => [...prev, ...fresh].sort((a, b) => a.timestamp - b.timestamp));
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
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
    };
    document.addEventListener('visibilitychange', flushReadAcks);
    window.addEventListener('focus', flushReadAcks);
    return () => {
      document.removeEventListener('visibilitychange', flushReadAcks);
      window.removeEventListener('focus', flushReadAcks);
    };
  }, [isDocumentActive, sendAck]);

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

  const sendMessage = useCallback(
    async (
      text: string,
      file?: EncryptedFileAttachment,
      replyTo?: ReplyReference,
      isViewOnce?: boolean,
      isVoiceNote?: boolean,
      voiceDurationSec?: number
    ): Promise<boolean> => {
      const trimmed = (text || '').slice(0, MAX_TEXT_LENGTH);
      if (!trimmed.trim() && !file) return false;
      if (file && !sanitizeAttachment(file)) {
        showError('That attachment type or size is not supported.');
        return false;
      }
      if (storedChat) {
        // Channel post/comment or Saved Messages note: stored server-side,
        // works with nobody else online. Text only in Phase 2.
        if (!trimmed.trim()) { showError('Only text posts in channels for now.'); return false; }
        const messageId = randomId('msg');
        const timestamp = Date.now();
        updateTimeline((prev) => [...prev, {
          kind: 'message', id: messageId, senderId: participantId, senderName: displayName,
          text: trimmed, messageType: 'text', timestamp, isOwn: true, status: 'sending',
          replyTo, reactions: {}, recipientIds: [], deliveredBy: [], readBy: [], failedRecipientIds: [],
        }]);
        try {
          await postStoredMessage(roomCode, { messageId, senderId: participantId, senderName: displayName, text: trimmed, timestamp });
          updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId ? { ...i, status: 'sent' as const } : i));
          return true;
        } catch {
          updateTimeline((prev) => prev.map((i) => i.kind === 'message' && i.id === messageId ? { ...i, status: 'failed' as const } : i));
          showError('Could not post. Check the connection and try again.');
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

      const messageId = randomId('msg');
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
      updateTimeline((prev) => [...prev, optimistic]);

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
    [displayName, participantId, recomputeDeliveryStatus, roomCode, sendEncryptedPayload, showError, storedChat, updateTimeline]
  );

  const retrySendMessage = useCallback(
    async (messageId: string): Promise<boolean> => {
      const message = timelineRef.current.find(
        (item): item is TimelineItem & ChatMessage =>
          item.kind === 'message' && item.id === messageId && item.senderId === participantId
      );
      if (!message || (message.status !== 'failed' && message.status !== 'partial')) return false;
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
    [participantId, recomputeDeliveryStatus, sendEncryptedPayload, showError, updateTimeline]
  );

  const sendReaction = useCallback(
    async (messageId: string, emoji: string) => {
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      if (!target || target.kind !== 'message') return;
      const alreadyMine = (target.reactions?.[emoji] || []).includes(participantId);
      const action = alreadyMine ? 'remove' : 'add';
      const previous = timelineRef.current;
      updateTimeline((prev) =>
        prev.map((item) => {
          if (item.kind !== 'message' || item.id !== messageId) return item;
          const reactions: Record<string, string[]> = {};
          for (const [key, ids] of Object.entries(item.reactions || {}) as Array<[string, string[]]>) {
            const filtered = ids.filter((id) => id !== participantId);
            if (filtered.length > 0) reactions[key] = filtered;
          }
          if (action === 'add') reactions[emoji] = [...(reactions[emoji] || []), participantId];
          return { ...item, reactions };
        })
      );
      await dispatchAction(
        { version: 2, kind: 'reaction', messageId, emoji, action, participantId },
        () => setTimeline(previous)
      );
    },
    [dispatchAction, participantId, setTimeline, updateTimeline]
  );

  const sendEdit = useCallback(
    async (messageId: string, newText: string) => {
      const trimmed = newText.trim().slice(0, MAX_TEXT_LENGTH);
      if (!trimmed) return;
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      if (!target || target.kind !== 'message' || target.senderId !== participantId || target.isDeleted) return;
      const previous = timelineRef.current;
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId
            ? { ...item, text: trimmed, isEdited: true }
            : item
        )
      );
      await dispatchAction({ version: 2, kind: 'edit', messageId, newText: trimmed }, () =>
        setTimeline(previous)
      );
    },
    [dispatchAction, participantId, setTimeline, updateTimeline]
  );

  const sendDelete = useCallback(
    async (messageId: string, deleteType: 'me' | 'everyone') => {
      if (deleteType === 'me') {
        updateTimeline((prev) => prev.filter((item) => !(item.kind === 'message' && item.id === messageId)));
        return;
      }
      const target = timelineRef.current.find((item) => item.kind === 'message' && item.id === messageId);
      if (!target || target.kind !== 'message' || target.senderId !== participantId) return;
      const previous = timelineRef.current;
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId
            ? { ...item, isDeleted: true, text: undefined, attachment: undefined, replyTo: undefined, reactions: {}, isPinned: false }
            : item
        )
      );
      await dispatchAction(
        { version: 2, kind: 'delete', messageId, deleteType: 'everyone' },
        () => setTimeline(previous)
      );
    },
    [dispatchAction, participantId, setTimeline, updateTimeline]
  );

  const sendPin = useCallback(
    async (messageId: string, isPinned: boolean) => {
      const previous = timelineRef.current;
      updateTimeline((prev) =>
        prev.map((item) =>
          item.kind === 'message' && item.id === messageId ? { ...item, isPinned } : item
        )
      );
      await dispatchAction({ version: 2, kind: 'pin', messageId, isPinned }, () =>
        setTimeline(previous)
      );
    },
    [dispatchAction, setTimeline, updateTimeline]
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
      () => setTimeline(previous)
    );
  }, [dispatchAction, participantId, setTimeline]);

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
  const isReadyToSend = storedChat
    ? status === 'connected'
    : status === 'connected' && otherParticipants.length > 0 && missingKeyPeerIds.length === 0;

  return {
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
    missingKeyCount: missingKeyPeerIds.length,
    otherParticipantCount: otherParticipants.length,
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
  };
}
