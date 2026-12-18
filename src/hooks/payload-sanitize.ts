/**
 * Inbound payload sanitization for useRoomSocket (extracted for SRP):
 * validates decrypted inner payloads and rewrites every actor field from
 * the authenticated envelope sender.
 */

import {
  EncryptedFileAttachment,
  ReplyReference,
  EncryptedV2Payload,
} from '../types/protocol.ts';
import { normalizeForwardedFrom } from '../utils/message-text.ts';

export const MAX_TEXT_LENGTH = 2000;
export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
export const ALLOWED_TTL_MS = new Set([0, 30_000, 5 * 60_000, 60 * 60_000, 24 * 60 * 60_000]);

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

export function randomId(prefix: string): string {
  // CSPRNG only — Math.random IDs are predictable and collide-prone.
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${hex}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function cleanShortString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned || Array.from(cleaned).length > maxLength) return null;
  return cleaned;
}

export function validMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
}

export function sanitizeAttachment(value: unknown): EncryptedFileAttachment | null {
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

export function sanitizeReply(value: unknown): ReplyReference | undefined {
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
export function sanitizeInnerPayload(raw: unknown, senderId: string): EncryptedV2Payload | null {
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
        historyEpoch?: number;
        forwardedFrom?: string | null;
      }> = [];
      const epochOf = (v: unknown) =>
        typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? v : undefined;
      for (const entry of raw.messages.slice(0, 100)) {
        if (!isRecord(entry)) continue;
        if (!validMessageId(entry.messageId) || !validMessageId(entry.senderId)) continue;
        const senderName = cleanShortString(entry.senderName, 32);
        const text = typeof entry.text === 'string' ? entry.text.slice(0, MAX_TEXT_LENGTH) : '';
        // Future timestamps would pin a fake message at the timeline
        // end (and in the inbox preview) forever: reject beyond skew.
        const timestamp =
          typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) && entry.timestamp > 0
            && entry.timestamp <= Date.now() + 5 * 60_000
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
          historyEpoch: epochOf(entry.historyEpoch),
          // Attribution is unverified in sync either way; keep the
          // tri-state so a synced typed marker stays literal text.
          forwardedFrom: normalizeForwardedFrom(entry.forwardedFrom),
        });
      }
      if (messages.length === 0) return null;
      return { version: 2, kind: 'history_sync', historyEpoch: epochOf(raw.historyEpoch), messages };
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

