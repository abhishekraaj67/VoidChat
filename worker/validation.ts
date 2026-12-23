/**
 * VoidChat Server-Side Validation Module
 *
 * Enforces zero-trust validation for all client inputs:
 * - Room codes
 * - User display names
 * - Encrypted message payloads
 * - Key exchange JWKs
 */

import { ROOM_CODE_REGEX } from '../src/utils/room-code.ts';
import { ALLOWED_ATTACHMENT_MIME_TYPES as SHARED_MIME_TYPES, validateFileType } from '../src/utils/file-types.ts';
import { ClientMessage } from '../src/types/protocol.ts';

export const MAX_USERNAME_LENGTH = 32;
export const MIN_USERNAME_LENGTH = 1;
export const MAX_CIPHERTEXT_LENGTH = Math.floor(4.5 * 1024 * 1024); // 3 MB attachment base64 + envelope
export const MAX_MESSAGE_ID_LENGTH = 64;
export const MAX_PARTICIPANT_ID_LENGTH = 64;

export const ALLOWED_ATTACHMENT_MIME_TYPES = SHARED_MIME_TYPES;
export const MAX_ATTACHMENT_SIZE_BYTES = 3 * 1024 * 1024; // 3 MB

export interface ValidationResult<T = unknown> {
  valid: boolean;
  error?: string;
  sanitized?: T;
}

/**
 * Validates that an object does not contain prototype pollution injection keys.
 */
export function isSafeObject(obj: unknown, depth = 0): boolean {
  if (depth > 20) return false;
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) {
    return obj.every((item) => (typeof item === 'object' && item !== null ? isSafeObject(item, depth + 1) : true));
  }
  if (
    Object.prototype.hasOwnProperty.call(obj, '__proto__') ||
    Object.prototype.hasOwnProperty.call(obj, 'constructor') ||
    Object.prototype.hasOwnProperty.call(obj, 'prototype')
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return false;
    }
    const val = (obj as Record<string, unknown>)[key];
    if (typeof val === 'object' && val !== null) {
      if (!isSafeObject(val, depth + 1)) return false;
    }
  }
  return true;
}

/**
 * Validates allowed attachment MIME types.
 */
export function isAllowedAttachmentMime(type: string | undefined): boolean {
  if (!type || typeof type !== 'string') return false;
  return ALLOWED_ATTACHMENT_MIME_TYPES.includes(type.trim().toLowerCase());
}

/**
 * Validates and normalizes room code.
 */
export function validateRoomCode(code: unknown): ValidationResult<string> {
  if (typeof code !== 'string') {
    return { valid: false, error: 'Room code must be a string' };
  }
  const cleanCode = code.trim().toUpperCase();
  if (!ROOM_CODE_REGEX.test(cleanCode)) {
    return {
      valid: false,
      error: 'Invalid room code format. Must be 6-8 characters without ambiguous characters.',
    };
  }
  return { valid: true, sanitized: cleanCode };
}

/**
 * Validates and sanitizes a user display name.
 * Disallows control characters and excessive length.
 */
export function validateUsername(name: unknown): ValidationResult<string> {
  if (typeof name !== 'string') {
    return { valid: false, error: 'Display name must be a string' };
  }

  // Strip non-printable/control characters
  const cleaned = name.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();

  if (cleaned.length < MIN_USERNAME_LENGTH) {
    return { valid: false, error: 'Display name cannot be empty' };
  }
  if (Array.from(cleaned).length > MAX_USERNAME_LENGTH) {
    return { valid: false, error: `Display name cannot exceed ${MAX_USERNAME_LENGTH} characters` };
  }

  return { valid: true, sanitized: cleaned };
}

const PARTICIPANT_ID_REGEX = /^[A-Za-z0-9_-]+$/;

/**
 * Validates a participant/sender/recipient ID without truncating it.
 * Truncation could make two different IDs collide and let one socket
 * replace another participant's session.
 */
export function validateParticipantId(id: unknown): ValidationResult<string> {
  if (
    typeof id !== 'string' ||
    !id ||
    id.length > MAX_PARTICIPANT_ID_LENGTH ||
    !PARTICIPANT_ID_REGEX.test(id)
  ) {
    return { valid: false, error: 'Invalid participantId' };
  }
  return { valid: true, sanitized: id };
}

/**
 * Validates a public key JWK object received during ephemeral key exchange.
 */
export function validatePublicKeyJwk(jwk: unknown): ValidationResult<JsonWebKey> {
  if (!jwk || typeof jwk !== 'object') {
    return { valid: false, error: 'Public key must be a valid object' };
  }

  const key = jwk as Record<string, unknown>;
  if (key.kty !== 'EC') {
    return { valid: false, error: 'Invalid key type: expected EC' };
  }
  if (key.crv !== 'P-256') {
    return { valid: false, error: 'Invalid curve: expected P-256' };
  }
  // P-256 coordinates are 32 bytes each: exactly 43 unpadded base64url chars.
  const coordinateRegex = /^[A-Za-z0-9_-]{43}$/;
  if (
    typeof key.x !== 'string' ||
    typeof key.y !== 'string' ||
    !coordinateRegex.test(key.x) ||
    !coordinateRegex.test(key.y)
  ) {
    return { valid: false, error: 'Invalid coordinate parameters in public key' };
  }

  return {
    valid: true,
    sanitized: {
      kty: 'EC',
      crv: 'P-256',
      x: key.x,
      y: key.y,
    },
  };
}

/**
 * Validates an encrypted message envelope sent over the WebSocket relay.
 */
export function validateMessagePayload(payload: unknown): ValidationResult<{
  messageId: string;
  iv: string;
  ciphertext: string;
  timestamp: number;
  seq?: number;
}> {
  if (!isSafeObject(payload)) {
    return { valid: false, error: 'Message payload must be a valid safe object' };
  }

  const p = payload as Record<string, unknown>;

  // messageId
  if (
    typeof p.messageId !== 'string' ||
    !p.messageId ||
    p.messageId.length > MAX_MESSAGE_ID_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(p.messageId)
  ) {
    return { valid: false, error: 'Invalid messageId' };
  }

  // iv - 12 bytes encoded in Base64 is exactly 16 characters, no padding
  if (typeof p.iv !== 'string' || !/^[A-Za-z0-9+/]{16}$/.test(p.iv)) {
    return { valid: false, error: 'Invalid IV format or length' };
  }

  // ciphertext - canonical Base64; AES-GCM output includes a 16-byte tag
  if (typeof p.ciphertext !== 'string' || !p.ciphertext) {
    return { valid: false, error: 'Missing ciphertext' };
  }
  if (p.ciphertext.length > MAX_CIPHERTEXT_LENGTH) {
    return { valid: false, error: `Ciphertext exceeds max size limit of ${MAX_CIPHERTEXT_LENGTH} bytes` };
  }
  if (
    p.ciphertext.length < 24 ||
    p.ciphertext.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(p.ciphertext)
  ) {
    return { valid: false, error: 'Invalid ciphertext encoding' };
  }

  // timestamp
  const now = Date.now();
  if (typeof p.timestamp !== 'number' || !Number.isFinite(p.timestamp)) {
    return { valid: false, error: 'Invalid message timestamp' };
  }
  const ts = Math.trunc(p.timestamp);
  // Allow small clock skew (within 10 minutes in past or future)
  if (Math.abs(now - ts) > 10 * 60 * 1000) {
    return { valid: false, error: 'Message timestamp skew too large' };
  }

  return {
    valid: true,
    sanitized: {
      messageId: p.messageId,
      iv: p.iv,
      ciphertext: p.ciphertext,
      timestamp: ts,
      ...(typeof p.seq === 'number' && Number.isSafeInteger(p.seq) && p.seq >= 0
        ? { seq: p.seq }
        : {}),
    },
  };
}

/**
 * Validates any incoming raw client message against the VoidChat WebSocket protocol.
 */
export function validateClientMessage(raw: unknown): ValidationResult<ClientMessage> {
  if (!isSafeObject(raw)) {
    return { valid: false, error: 'Message must be a valid safe object' };
  }

  const msg = raw as Record<string, unknown>;
  if (typeof msg.type !== 'string') {
    return { valid: false, error: 'Message type must be specified' };
  }

  switch (msg.type) {
    case 'ping':
      return { valid: true, sanitized: { type: 'ping' } };

    case 'join': {
      const roomCheck = validateRoomCode(msg.roomCode);
      if (!roomCheck.valid) return { valid: false, error: roomCheck.error };

      const nameCheck = validateUsername(msg.displayName);
      if (!nameCheck.valid) return { valid: false, error: nameCheck.error };

      const participantCheck = validateParticipantId(msg.participantId);
      if (!participantCheck.valid) return { valid: false, error: participantCheck.error };

      return {
        valid: true,
        sanitized: {
          type: 'join',
          roomCode: roomCheck.sanitized!,
          participantId: participantCheck.sanitized!,
          displayName: nameCheck.sanitized!,
          authToken: typeof msg.authToken === 'string' && msg.authToken.length <= 200 ? msg.authToken : undefined,
        },
      };
    }

    case 'key-exchange': {
      const roomCheck = validateRoomCode(msg.roomCode);
      if (!roomCheck.valid) return { valid: false, error: roomCheck.error };

      const keyCheck = validatePublicKeyJwk(msg.publicKey);
      if (!keyCheck.valid) return { valid: false, error: keyCheck.error };

      const senderCheck = validateParticipantId(msg.senderId);
      if (!senderCheck.valid) return { valid: false, error: 'Invalid or missing senderId' };

      let recipientId: string | undefined;
      if (msg.recipientId !== undefined) {
        const recipientCheck = validateParticipantId(msg.recipientId);
        if (!recipientCheck.valid) return { valid: false, error: 'Invalid recipientId' };
        if (recipientCheck.sanitized === senderCheck.sanitized) {
          return { valid: false, error: 'recipientId must not equal senderId' };
        }
        recipientId = recipientCheck.sanitized;
      }

      return {
        valid: true,
        sanitized: {
          type: 'key-exchange',
          roomCode: roomCheck.sanitized!,
          senderId: senderCheck.sanitized!,
          ...(recipientId ? { recipientId } : {}),
          publicKey: keyCheck.sanitized!,
        },
      };
    }

    case 'message': {
      const roomCheck = validateRoomCode(msg.roomCode);
      if (!roomCheck.valid) return { valid: false, error: roomCheck.error };

      const payloadCheck = validateMessagePayload(msg);
      if (!payloadCheck.valid) return { valid: false, error: payloadCheck.error };

      const senderCheck = validateParticipantId(msg.senderId);
      if (!senderCheck.valid) return { valid: false, error: 'Invalid or missing senderId' };

      // Optional group-mode routing target. Absent = broadcast (private mode).
      let recipientId: string | undefined;
      if (msg.recipientId !== undefined) {
        const recipientCheck = validateParticipantId(msg.recipientId);
        if (!recipientCheck.valid) return { valid: false, error: 'Invalid recipientId' };
        if (recipientCheck.sanitized === senderCheck.sanitized) {
          return { valid: false, error: 'recipientId must not equal senderId' };
        }
        recipientId = recipientCheck.sanitized;
      }

      return {
        valid: true,
        sanitized: {
          type: 'message',
          roomCode: roomCheck.sanitized!,
          senderId: senderCheck.sanitized!,
          ...(recipientId ? { recipientId } : {}),
          messageId: payloadCheck.sanitized!.messageId,
          iv: payloadCheck.sanitized!.iv,
          ciphertext: payloadCheck.sanitized!.ciphertext,
          timestamp: payloadCheck.sanitized!.timestamp,
          ...(payloadCheck.sanitized!.seq !== undefined ? { seq: payloadCheck.sanitized!.seq } : {}),
          ...(typeof msg.plainText === 'string' && msg.plainText.length <= 8000
            ? { plainText: msg.plainText }
            : {}),
        },
      };
    }

    case 'stored-receipt': {
      const roomCheck = validateRoomCode(msg.roomCode);
      if (!roomCheck.valid) return { valid: false, error: roomCheck.error };
      const senderCheck = validateParticipantId(msg.senderId);
      if (!senderCheck.valid) return { valid: false, error: 'Invalid or missing senderId' };
      if (msg.kind !== 'delivered' && msg.kind !== 'read') {
        return { valid: false, error: 'Invalid receipt kind' };
      }
      if (typeof msg.messageId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(msg.messageId)) {
        return { valid: false, error: 'Invalid messageId' };
      }
      return {
        valid: true,
        sanitized: {
          type: 'stored-receipt',
          roomCode: roomCheck.sanitized!,
          senderId: senderCheck.sanitized!,
          kind: msg.kind,
          messageId: msg.messageId,
        },
      };
    }

    case 'typing': {
      const roomCheck = validateRoomCode(msg.roomCode);
      if (!roomCheck.valid) return { valid: false, error: roomCheck.error };

      const senderCheck = validateParticipantId(msg.senderId);
      if (!senderCheck.valid) return { valid: false, error: 'Invalid or missing senderId' };
      if (typeof msg.isTyping !== 'boolean') {
        return { valid: false, error: 'isTyping must be a boolean' };
      }

      return {
        valid: true,
        sanitized: {
          type: 'typing',
          roomCode: roomCheck.sanitized!,
          senderId: senderCheck.sanitized!,
          isTyping: msg.isTyping,
        },
      };
    }

    case 'leave': {
      const roomCheck = validateRoomCode(msg.roomCode);
      if (!roomCheck.valid) return { valid: false, error: roomCheck.error };

      const senderCheck = validateParticipantId(msg.senderId);
      if (!senderCheck.valid) return { valid: false, error: 'Invalid or missing senderId' };

      return {
        valid: true,
        sanitized: {
          type: 'leave',
          roomCode: roomCheck.sanitized!,
          senderId: senderCheck.sanitized!,
        },
      };
    }

    default:
      return { valid: false, error: `Unknown message type: ${String(msg.type)}` };
  }
}

/** Strict server-side check for a stored /post attachment data URL.
 *  Client gates are bypassable by direct API calls, so /post must
 *  re-verify: allowlisted MIME, base64 payload, decoded size cap,
 *  and a size claim that matches the payload. */
export function validateStoredAttachment(
  att: Record<string, unknown>,
): { ok: true; name: string; size: number; type: string } | { ok: false; status: number; error: string } {
  const dataUrl = typeof att.dataUrl === 'string' ? att.dataUrl : '';
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!m) return { ok: false, status: 400, error: 'Attachment must be a base64 data URL' };
  const mime = m[1].toLowerCase();
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.includes(mime)) {
    return { ok: false, status: 400, error: 'Attachment type not allowed' };
  }
  const claimed = typeof att.type === 'string' ? att.type.toLowerCase() : '';
  const equivalent = (mime === 'audio/mp4' && claimed === 'video/mp4') || (mime === 'video/mp4' && claimed === 'audio/mp4');
  if (claimed && claimed !== mime && !equivalent) {
    return { ok: false, status: 400, error: 'Attachment type mismatch' };
  }
  const b64 = m[2];
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  const decoded = Math.floor(b64.length / 4) * 3 - padding;
  if (decoded <= 0) return { ok: false, status: 400, error: 'Attachment is empty' };
  if (decoded > MAX_ATTACHMENT_SIZE_BYTES) return { ok: false, status: 413, error: `Attachment is ${(decoded / (1024 * 1024)).toFixed(1)} MB \u2014 over the 3 MB inline limit. Big files (video up to 50 MB, other files up to 25 MB) send through the chunked upload in cloud chats.` };
  const size = typeof att.size === 'number' ? att.size : NaN;
  if (!Number.isFinite(size) || Math.abs(decoded - size) > 2048) {
    return { ok: false, status: 400, error: 'Attachment size mismatch' };
  }
  const name = (typeof att.name === 'string' ? att.name : 'file')
    .replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 180) || 'file';
  // Signature check on the real bytes: extension + MIME + signature
  // must agree, so a renamed executable cannot ride in as .mp4/.md.
  let head: Uint8Array;
  try {
    const bin = atob(b64.slice(0, 1024));
    head = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch { return { ok: false, status: 400, error: 'Attachment payload is not valid base64' }; }
  const verdict = validateFileType(name, mime, head);
  if (!verdict.ok) return { ok: false, status: 400, error: verdict.error };
  return { ok: true, name, size: decoded, type: verdict.mime };
}
