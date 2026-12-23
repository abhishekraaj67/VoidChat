/**
 * VoidChat Protocol & Message Types
 */

/**
 * Room modes:
 * - 'private': exactly 2 participants, classic 1-on-1 pairwise E2EE.
 * - 'group': up to 10 participants, pairwise fan-out E2EE (each message is
 *   encrypted separately for every peer and routed via recipientId).
 */
export type RoomMode = 'private' | 'group';

export const ROOM_MODE_LIMITS: Record<RoomMode, number> = {
  private: 2,
  group: 10,
};

export function isRoomMode(value: unknown): value is RoomMode {
  return value === 'private' || value === 'group';
}

export function maxParticipantsForMode(mode: RoomMode): number {
  return ROOM_MODE_LIMITS[mode];
}

export interface Participant {
  id: string;
  displayName: string;
  joinedAt: number;
}

export type ClientMessage =
  | {
      type: 'join';
      roomCode: string;
      participantId: string;
      displayName: string;
      /** Session token; required for personal/saved (allowedUsers) rooms. */
      authToken?: string;
    }
  | {
      type: 'key-exchange';
      roomCode: string;
      senderId: string;
      /** When present, route this public key only to that participant. */
      recipientId?: string;
      publicKey: JsonWebKey;
    }
  | {
      type: 'message';
      roomCode: string;
      senderId: string;
      /** Group mode only: route this envelope to a single recipient. Absent = broadcast to all other participants (private mode behavior). */
      recipientId?: string;
      messageId: string;
      iv: string;
      ciphertext: string;
      timestamp: number;
      /** Monotonic per-sender sequence, bound into the AAD. Relay should
          pass it through verbatim; until it does, receivers fall back to
          the frame timestamp (which the sender also binds as seq). */
      seq?: number;
      /** Group rooms only: word-to-word text stored server-side for
          documentation (Abhishek, 2026-12-15). Private rooms never send it. */
      plainText?: string;
    }
  | {
      /** Stored-chat receipt (v1.2.60): my client received/read up to
          this message. Server stamps the verified username + time;
          read receipts are dropped server-side when either side has
          them off (reciprocal privacy). */
      type: 'stored-receipt';
      roomCode: string;
      senderId: string;
      kind: 'delivered' | 'read';
      /** Newest message id covered (receipts apply to it and older). */
      messageId: string;
    }
  | {
      type: 'typing';
      roomCode: string;
      senderId: string;
      isTyping: boolean;
    }
  | {
      type: 'leave';
      roomCode: string;
      senderId: string;
    }
  | {
      type: 'ping';
    };

export type ServerMessage =
  | {
      type: 'room-state';
      roomCode: string;
      mode?: RoomMode;
      maxParticipants?: number;
      participantCount: number;
      participants: Participant[];
      createdAt: number;
      expiresAt: number;
      /** Clear-history generation; bigger = history was cleared. */
      historyEpoch?: number;
      /** Stored chats: every member username (tick denominator).
          Absent in ad-hoc rooms / when membership is unknown. */
      members?: string[];
      /** My read-receipt privacy as the server enforces it. */
      readReceiptsOn?: boolean;
    }
  | {
      type: 'peer-joined';
      participant: Participant;
      participantCount: number;
      expiresAt?: number;
    }
  | {
      type: 'peer-left';
      participantId: string;
      displayName: string;
      participantCount: number;
      expiresAt?: number;
    }
  | {
      type: 'key-exchange';
      senderId: string;
      publicKey: JsonWebKey;
    }
  | {
      type: 'message';
      senderId: string;
      messageId: string;
      iv: string;
      ciphertext: string;
      timestamp: number;
      seq?: number;
      expiresAt?: number;
    }
  | {
      type: 'typing';
      senderId: string;
      isTyping: boolean;
      expiresAt?: number;
    }
  | {
      type: 'error';
      code: 'ROOM_NOT_FOUND' | 'ROOM_FULL' | 'ROOM_EXPIRED' | 'INVALID_PAYLOAD' | 'RATE_LIMITED' | 'UNAUTHORIZED' | 'SERVER_ERROR';
      message: string;
      messageId?: string;
      recipientId?: string;
    }
  | {
      type: 'pong';
      expiresAt?: number;
    }
  | {
      /** Stored channel post / Saved Messages note, broadcast live. */
      type: 'stored-message';
      messageId: string;
      senderId: string;
      senderName: string;
      text: string;
      timestamp: number;
      expiresAt?: number;
      attachment?: StoredAttachmentMeta | null;
      attachments?: StoredAttachmentMeta[];
      isVoiceNote?: boolean;
      voiceDurationSec?: number;
      historyEpoch?: number;
      /** Structured forward origin: string = forwarded from that name,
          null = new-era non-forward, absent = legacy (prefix in text). */
      forwardedFrom?: string | null;
      /** Server-derived reply quote (v1.2.56): sender/snippet read
          from the source message in this room, never client-claimed. */
      replyTo?: ReplyReference | null;
    }
  | {
      /** Stored delete/edit applied server-side, broadcast live. */
      type: 'stored-message-update';
      messageId: string;
      senderName: string;
      deleted?: boolean;
      text?: string;
      isEdited?: boolean;
      expiresAt?: number;
      /** Origin after the edit (legacy entries migrate on edit). */
      forwardedFrom?: string | null;
    }
  | {
      /** Stored pin/reaction applied server-side, broadcast live. */
      type: 'stored-message-meta';
      messageId: string;
      senderName: string;
      isPinned: boolean;
      reactions: Record<string, string[]>;
      expiresAt?: number;
    }
  | {
      /** Stored-chat receipts changed (v1.2.60), broadcast live so
          ticks update without reload. One entry per message whose
          receipts moved; sender filters to own messages. */
      type: 'stored-receipts';
      updates: Array<{
        messageId: string;
        delivered: Record<string, number>;
        read: Record<string, number>;
      }>;
      expiresAt?: number;
    }
  | {
      /** Admin/owner cleared stored history for everyone. */
      type: 'history-cleared';
      senderName: string;
      expiresAt?: number;
      historyEpoch?: number;
    }
  | {
      /** Phase 3: live poll results. */
      type: 'poll-update';
      pollId: string;
      votes: number[];
      totalVotes: number;
      /** Monotonic per-poll version: stale frames/responses are ignored. */
      version?: number;
    }
  | {
      /** Approval card decision applied server-side, broadcast live. */
      type: 'approval-update';
      approvalId: string;
      decision: { action: string; by: string; at: number; note: string } | null;
      version?: number;
    }
  | {
      type: 'room-expired';
      message: string;
    };

export interface EncryptedFileAttachment {
  name: string;
  size: number;
  type: string;
  /** Inline data URL (<=3 MB files). Empty for chunked uploads,
   *  which carry blob (own, pre-send) or streamUrl (received). */
  dataUrl: string;
  blob?: Blob;
  streamUrl?: string;
  posterDataUrl?: string;
  durationSec?: number;
  /** Chunked-upload id: retry/resume reuses it, server dedupes. */
  uploadId?: string;
  sha256?: string;
}

/** Stored attachment metadata as the server keeps it (history,
 *  broadcast). binary=true means 1 MiB chunks + Range streaming;
 *  absent means a legacy inline dataUrl attachment. */
export interface StoredAttachmentMeta {
  name: string;
  size: number;
  type: string;
  ref: string;
  chunks: number;
  binary?: boolean;
  uploadId?: string;
  poster?: string;
  durationSec?: number;
  sha256?: string;
}

export interface ReplyReference {
  id: string;
  messageId?: string;
  senderId?: string;
  senderName: string;
  text?: string;
  snippet?: string;
  isFile?: boolean;
  fileName?: string;
  isViewOnce?: boolean;
}

export type ReactionMap = Record<string, string[]>; // emoji -> array of participantIds

export type MessageDeliveryStatus = 'sending' | 'sent' | 'partial' | 'delivered' | 'read' | 'failed';

export interface ChatMessage {
  id: string;
  kind?: 'message';
  senderId: string;
  senderName: string;
  text?: string;
  attachment?: EncryptedFileAttachment;
  /** Stored attachment metadata while its data is still downloading. */
  pendingAttachment?: StoredAttachmentMeta;
  /** Bundle: every file of a multi-file message (attachment = first). */
  attachments?: EncryptedFileAttachment[];
  pendingAttachments?: StoredAttachmentMeta[];
  /** Own chunked upload in flight (progress + pause/resume/cancel). */
  uploadProgress?: { sentBytes: number; totalBytes: number; state: 'uploading' | 'paused' | 'failed' };
  attachmentLoadFailed?: boolean;
  messageType?: 'text' | 'file';
  timestamp: number;
  isOwn?: boolean;
  /** Arrived via peer history_sync: sender attribution is unverified. */
  isUnverifiedHistory?: boolean;
  status?: MessageDeliveryStatus;
  replyTo?: ReplyReference;
  reactions?: ReactionMap;
  isEdited?: boolean;
  isDeleted?: boolean;
  isViewOnce?: boolean;
  isViewed?: boolean;
  viewedAt?: number;
  isVoiceNote?: boolean;
  voiceDurationSec?: number;
  isPinned?: boolean;
  expiresAt?: number;
  /** Clear-history generation this message belongs to. */
  historyEpoch?: number;
  /** Structured forward origin (tri-state, see message-text.ts):
      string = forwarded from that name, null = new-era non-forward
      (typed [[FWD: in text is literal), undefined = legacy message
      whose origin, if any, is the old [[FWD:name]] text prefix. */
  forwardedFrom?: string | null;
  ttlMs?: number;
  /** Group-mode delivery tracking: who should receive / has acked. */
  recipientIds?: string[];
  deliveredBy?: string[];
  readBy?: string[];
  failedRecipientIds?: string[];
  /** Stored-chat receipts (v1.2.60): username -> server timestamp.
      Read implies delivered. Encrypted rooms fill the same maps from
      pairwise acks (participant id -> ack time) for Message info. */
  receipts?: { delivered: Record<string, number>; read: Record<string, number> };
  /** Tick denominator: other members (usernames / participant ids). */
  receiptOthers?: string[];
}

export type EncryptedV2Payload =
  | {
      version: 2;
      kind: 'chat_message';
      messageId: string;
      text?: string;
      attachment?: EncryptedFileAttachment;
      replyTo?: ReplyReference;
      isViewOnce?: boolean;
      isVoiceNote?: boolean;
      voiceDurationSec?: number;
      ttlMs?: number;
      expiresAt?: number;
    }
  | {
      version: 2;
      kind: 'reaction';
      messageId: string;
      emoji: string;
      action: 'add' | 'remove';
      participantId: string;
    }
  | {
      version: 2;
      kind: 'edit';
      messageId: string;
      newText: string;
    }
  | {
      version: 2;
      kind: 'delete';
      messageId: string;
      deleteType: 'everyone';
    }
  | {
      version: 2;
      kind: 'pin';
      messageId: string;
      isPinned: boolean;
    }
  | {
      version: 2;
      kind: 'view_once_opened';
      messageId: string;
      viewerId: string;
    }
  | {
      version: 2;
      kind: 'disappearing_timer';
      ttlMs: number;
      setBy: string;
    }
  | {
      version: 2;
      kind: 'delivery_ack';
      messageId: string;
      deliveredTo: string;
      timestamp: number;
    }
  | {
      version: 2;
      kind: 'read_ack';
      messageId: string;
      readBy: string;
      timestamp: number;
    }
  | {
      version: 2;
      kind: 'burn_room';
      burnerId: string;
      timestamp: number;
    }
  | {
      version: 2;
      kind: 'history_sync';
      /** Sender's clear-history generation; stale syncs are dropped. */
      historyEpoch?: number;
      /** Previous text messages, sent encrypted to a late joiner by the
          oldest existing participant. Sender attribution inside is
          unverified (the syncing peer could forge it). */
      messages: Array<{
        messageId: string;
        senderId: string;
        senderName: string;
        text: string;
        timestamp: number;
        isEdited?: boolean;
        isPinned?: boolean;
        historyEpoch?: number;
        forwardedFrom?: string | null;
      }>;
    }
  | {
      version: 2;
      kind: 'webrtc_signal';
      signalType: 'offer' | 'answer' | 'ice_candidate' | 'hangup' | 'reject';
      callId?: string;
      sdp?: string;
      candidate?: RTCIceCandidateInit;
      senderId: string;
      timestamp: number;
    };

export interface EncryptedLegacyPayload {
  type?: 'text' | 'file';
  text?: string;
  attachment?: EncryptedFileAttachment;
}

export type EncryptedInnerPayload = EncryptedV2Payload | EncryptedLegacyPayload;

export interface SystemNotification {
  id: string;
  type: 'system';
  content: string;
  timestamp: number;
}

export type TimelineItem =
  | ({ kind: 'message' } & ChatMessage)
  | ({ kind: 'system' } & SystemNotification);

export interface RoomInfoResponse {
  roomCode: string;
  mode?: RoomMode;
  participantCount: number;
  maxParticipants: number;
  isFull: boolean;
  isExpired: boolean;
  createdAt: number;
  expiresAt: number;
}
