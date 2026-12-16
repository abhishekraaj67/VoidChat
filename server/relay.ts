/**
 * VoidChat Server Relay — DEV ONLY (production is the Cloudflare Worker)
 *
 * Implements the server-side room management and WebSocket relay for
 * Node/Vite environments. Behaves identically to the Cloudflare RoomDurableObject:
 * - Dual mode: Private rooms max 2 participants; Group rooms max 10
 * - Forwards encrypted payloads; no auth/accounts (dev only, never deploy)
 * - Inactivity expiration (15 minutes default)
 * - Validates all frames server-side
 * - Disconnect / reconnect resilience
 */

import { IncomingMessage } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ClientMessage,
  Participant,
  ServerMessage,
  RoomInfoResponse,
  RoomMode,
  isRoomMode,
  maxParticipantsForMode,
} from '../src/types/protocol.ts';
import { generateRoomCode, normalizeRoomCode, isValidRoomCode } from '../src/utils/room-code.ts';
import { validateClientMessage } from '../worker/validation.ts';
import { SlidingWindowRateLimiter, roomCreationLimiter, joinAttemptLimiter, roomInfoLimiter } from '../worker/rate-limit.ts';

const DEFAULT_INACTIVITY_MS = 15 * 60 * 1000; // 15 mins

interface ParticipantSession {
  participant: Participant;
  ws: WebSocket;
  rateLimiter: SlidingWindowRateLimiter;
  lastTypingBroadcast: number;
  lastSeenAt: number;
}

interface RoomRecord {
  code: string;
  mode: RoomMode;
  createdAt: number;
  lastActiveAt: number;
  sessions: Map<WebSocket, ParticipantSession>;
  timer: NodeJS.Timeout | null;
}

export class VoidChatRelayServer {
  private rooms: Map<string, RoomRecord> = new Map();
  public wss: WebSocketServer;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 }); // same 8MB frame cap as worker
    this.setupWss();
    // Prune half-open sessions even when no new frame arrives to trigger it.
    this.sweepTimer = setInterval(() => {
      for (const room of this.rooms.values()) this.pruneStaleSessions(room);
    }, 30_000);
    this.sweepTimer.unref?.();
  }

  /**
   * HTTP handler for REST endpoints:
   * - POST /api/rooms
   * - GET /api/rooms/:code/info
   */
  public handleHttpRequest(
    req: IncomingMessage,
    clientIp: string,
    onResponse: (statusCode: number, headers: Record<string, string>, body: string) => void
  ): boolean {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      const rateCheck = roomCreationLimiter.check(clientIp);
      if (!rateCheck.allowed) {
        onResponse(
          429,
          { 'Content-Type': 'application/json', 'Retry-After': Math.ceil(rateCheck.retryAfterMs / 1000).toString() },
          JSON.stringify({ error: 'Too many rooms created. Please wait.' })
        );
        return true;
      }

      // Room mode from JSON body {mode}: missing/invalid JSON defaults to
      // 'private' (backward compatible); an explicitly invalid mode is 400.
      const chunks: Buffer[] = [];
      let bodyBytes = 0;
      let bodyTooLarge = false;
      req.on('data', (chunk: Buffer) => {
        bodyBytes += chunk.length;
        if (bodyBytes > 64 * 1024) {
          bodyTooLarge = true;
          return;
        }
        chunks.push(chunk);
      });
      req.on('error', () => {
        onResponse(400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Invalid request body' }));
      });
      req.on('end', () => {
        if (bodyTooLarge) {
          onResponse(413, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Request body too large' }));
          return;
        }
        let mode: RoomMode = 'private';
        const rawBody = Buffer.concat(chunks).toString('utf8').trim();
        if (rawBody) {
          try {
            const parsed = JSON.parse(rawBody) as { mode?: unknown };
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              onResponse(400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Invalid JSON body' }));
              return;
            }
            if (parsed.mode !== undefined) {
              if (!isRoomMode(parsed.mode)) {
                onResponse(
                  400,
                  { 'Content-Type': 'application/json' },
                  JSON.stringify({ error: "Invalid room mode. Use 'private' or 'group'." })
                );
                return;
              }
              mode = parsed.mode;
            }
          } catch {
            onResponse(400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Invalid JSON body' }));
            return;
          }
        }
        let room: RoomRecord | null = null;
        for (let attempt = 0; attempt < 5 && !room; attempt += 1) {
          try {
            room = this.createRoom(undefined, mode);
          } catch {
            // Generated-code collision: retry with a fresh code.
          }
        }
        if (!room) {
          onResponse(503, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Could not allocate a room code. Please retry.' }));
          return;
        }
        onResponse(
          201,
          { 'Content-Type': 'application/json' },
          JSON.stringify({
            roomCode: room.code,
            mode: room.mode,
            maxParticipants: maxParticipantsForMode(room.mode),
            createdAt: room.createdAt,
            expiresInMinutes: 15,
          })
        );
      });
      return true;
    }

    const infoMatch = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)\/info$/);
    if (infoMatch && req.method === 'GET') {
      const roomCode = normalizeRoomCode(infoMatch[1]);
      if (!isValidRoomCode(roomCode)) {
        onResponse(400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Invalid room code format' }));
        return true;
      }

      const rateCheck = roomInfoLimiter.check(clientIp);
      if (!rateCheck.allowed) {
        onResponse(429, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Too many attempts. Please wait.' }));
        return true;
      }

      const room = this.rooms.get(roomCode);
      if (!room || this.isRoomExpired(room)) {
        if (room) this.expireRoom(room.code);
        onResponse(404, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Room not found or expired' }));
        return true;
      }
      this.pruneStaleSessions(room);

      const maxParticipants = maxParticipantsForMode(room.mode);
      const info: RoomInfoResponse = {
        roomCode: room.code,
        mode: room.mode,
        participantCount: room.sessions.size,
        maxParticipants,
        isFull: room.sessions.size >= maxParticipants,
        isExpired: false,
        createdAt: room.createdAt,
        expiresAt: room.lastActiveAt + DEFAULT_INACTIVITY_MS,
      };

      onResponse(200, { 'Content-Type': 'application/json' }, JSON.stringify(info));
      return true;
    }

    return false;
  }

  /**
   * Creates an active ephemeral room.
   */
  public createRoom(specifiedCode?: string, mode: RoomMode = 'private'): RoomRecord {
    const normalizedCode = specifiedCode ? normalizeRoomCode(specifiedCode) : '';
    if (specifiedCode && !isValidRoomCode(normalizedCode)) {
      throw new Error('Invalid room code');
    }
    const code = normalizedCode || generateRoomCode();
    const existing = this.rooms.get(code);
    if (existing && !this.isRoomExpired(existing)) {
      // Never overwrite a live room or orphan its participants.
      throw new Error('Room code already in use');
    }
    if (existing) this.expireRoom(code);

    const now = Date.now();
    const room: RoomRecord = {
      code,
      mode,
      createdAt: now,
      lastActiveAt: now,
      sessions: new Map(),
      timer: null,
    };

    this.scheduleExpiration(room);
    this.rooms.set(code, room);
    return room;
  }

  public getRoom(code: string): RoomRecord | undefined {
    return this.rooms.get(normalizeRoomCode(code));
  }

  private isRoomExpired(room: RoomRecord): boolean {
    return Date.now() - room.lastActiveAt >= DEFAULT_INACTIVITY_MS;
  }

  private expiresAt(room: RoomRecord): number {
    return room.lastActiveAt + DEFAULT_INACTIVITY_MS;
  }

  private touchRoom(room: RoomRecord): void {
    room.lastActiveAt = Date.now();
    this.scheduleExpiration(room);
  }

  private scheduleExpiration(room: RoomRecord): void {
    if (room.timer) {
      clearTimeout(room.timer);
    }

    const delay = Math.max(0, this.expiresAt(room) - Date.now());
    room.timer = setTimeout(() => {
      this.expireRoom(room.code);
    }, delay);
    room.timer.unref?.();
  }

  private expireRoom(roomCode: string): void {
    const room = this.rooms.get(roomCode);
    if (!room) return;
    if (!this.isRoomExpired(room)) {
      this.scheduleExpiration(room);
      return;
    }

    const expiredMsg: ServerMessage = {
      type: 'room-expired',
      message: 'This room has expired due to 15 minutes of inactivity.',
    };

    for (const [ws] of room.sessions.entries()) {
      try {
        ws.send(JSON.stringify(expiredMsg));
        ws.close(4000, 'Room expired');
      } catch {
        // ignore
      }
    }

    room.sessions.clear();
    if (room.timer) clearTimeout(room.timer);
    this.rooms.delete(roomCode);
  }

  private pruneStaleSessions(room: RoomRecord, exceptWs?: WebSocket): void {
    const cutoff = Date.now() - 90_000;
    for (const [ws, session] of Array.from(room.sessions.entries())) {
      if (ws === exceptWs || session.lastSeenAt > cutoff) continue;
      room.sessions.delete(ws);
      try { ws.close(4001, 'Session timed out'); } catch { /* ignore */ }
      this.broadcast(room, {
        type: 'peer-left',
        participantId: session.participant.id,
        displayName: session.participant.displayName,
        participantCount: room.sessions.size,
        expiresAt: this.expiresAt(room),
      });
    }
  }

  private setupWss(): void {
    this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
      const match = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)\/ws$/);

      if (!match) {
        ws.close(4004, 'Invalid endpoint');
        return;
      }

      const roomCode = normalizeRoomCode(match[1]);
      if (!isValidRoomCode(roomCode)) {
        ws.close(4000, 'Invalid room code');
        return;
      }

      const joinRate = joinAttemptLimiter.check(req.socket.remoteAddress || '127.0.0.1');
      if (!joinRate.allowed) {
        try {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'RATE_LIMITED',
            message: 'Too many join attempts. Please wait a moment.',
          }));
        } catch { /* ignore */ }
        ws.close(4029, 'Too many join attempts');
        return;
      }

      const room = this.rooms.get(roomCode);
      if (!room || this.isRoomExpired(room)) {
        if (room) this.expireRoom(roomCode);
        try {
          ws.send(JSON.stringify({
            type: 'error',
            code: room ? 'ROOM_EXPIRED' : 'ROOM_NOT_FOUND',
            message: room
              ? 'This room has expired due to inactivity.'
              : 'This room does not exist or has expired.',
          }));
        } catch { /* ignore */ }
        ws.close(4004, 'Room not found or expired');
        return;
      }

      ws.on('message', (raw: Buffer | string) => {
        try {
          const rawStr = raw.toString();
          // 1. Max frame size limit (8 MB)
          if (rawStr.length > 8 * 1024 * 1024) {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'INVALID_PAYLOAD',
              message: 'Message frame exceeds maximum size limit (8MB)',
            }));
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(rawStr);
          } catch {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'INVALID_PAYLOAD',
              message: 'Malformed JSON payload',
            }));
            return;
          }

          const validation = validateClientMessage(parsed);
          if (!validation.valid || !validation.sanitized) {
            const rawMessageId =
              parsed && typeof parsed === 'object' && 'messageId' in parsed
                ? (parsed as { messageId?: unknown }).messageId
                : undefined;
            ws.send(JSON.stringify({
              type: 'error',
              code: 'INVALID_PAYLOAD',
              message: validation.error || 'Invalid message payload',
              ...(typeof rawMessageId === 'string' ? { messageId: rawMessageId } : {}),
            }));
            return;
          }

          const currentRoom = this.rooms.get(roomCode);
          if (!currentRoom || this.isRoomExpired(currentRoom)) {
            if (currentRoom) this.expireRoom(roomCode);
            ws.send(JSON.stringify({
              type: 'error',
              code: currentRoom ? 'ROOM_EXPIRED' : 'ROOM_NOT_FOUND',
              message: 'This room does not exist or has expired.',
            }));
            ws.close(4004, 'Room not found or expired');
            return;
          }

          this.handleClientMessage(currentRoom, ws, validation.sanitized);
        } catch (err) {
          try {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'SERVER_ERROR',
              message: 'Failed to process message',
            }));
          } catch {
            // ignore
          }
        }
      });

      const handleClose = () => {
        const currentRoom = this.rooms.get(roomCode);
        if (!currentRoom) return;

        const session = currentRoom.sessions.get(ws);
        if (session) {
          currentRoom.sessions.delete(ws);
          this.broadcast(currentRoom, {
            type: 'peer-left',
            participantId: session.participant.id,
            displayName: session.participant.displayName,
            participantCount: currentRoom.sessions.size,
            expiresAt: this.expiresAt(currentRoom),
          });
        }
      };

      ws.on('close', handleClose);
      ws.on('error', handleClose);
    });
  }

  private handleClientMessage(room: RoomRecord, ws: WebSocket, msg: ClientMessage): boolean {
    if (msg.type !== 'ping' && msg.roomCode !== room.code) {
      ws.send(JSON.stringify({
        type: 'error',
        code: 'INVALID_PAYLOAD',
        message: 'Room code does not match this room.',
        ...(msg.type === 'message' ? { messageId: msg.messageId } : {}),
      }));
      return false;
    }
    const existingSession = room.sessions.get(ws);
    if (existingSession) existingSession.lastSeenAt = Date.now();
    this.pruneStaleSessions(room, ws);

    switch (msg.type) {
      case 'ping':
        try {
          ws.send(JSON.stringify({ type: 'pong', expiresAt: this.expiresAt(room) }));
        } catch {
          // ignore
        }
        return false; // Keepalive pongs do not reset room inactivity timer

      case 'join': {
        const alreadyJoined = room.sessions.get(ws);
        if (alreadyJoined) {
          if (alreadyJoined.participant.id !== msg.participantId) {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'UNAUTHORIZED',
              message: 'This connection has already joined as another participant.',
            }));
            return false;
          }
          ws.send(JSON.stringify({
            type: 'room-state',
            roomCode: room.code,
            mode: room.mode,
            maxParticipants: maxParticipantsForMode(room.mode),
            participantCount: room.sessions.size,
            participants: Array.from(room.sessions.values()).map((entry) => entry.participant),
            createdAt: room.createdAt,
            expiresAt: this.expiresAt(room),
          } satisfies ServerMessage));
          return false;
        }

        // If reconnecting before old zombie socket timed out, gracefully close & prune old socket
        for (const [oldWs, s] of room.sessions.entries()) {
          if (s.participant.id === msg.participantId && oldWs !== ws) {
            try {
              oldWs.close(1000, 'Reconnected from new socket');
            } catch {
              // ignore
            }
            room.sessions.delete(oldWs);
          }
        }

        const maxParticipants = maxParticipantsForMode(room.mode);
        if (room.sessions.size >= maxParticipants && !room.sessions.has(ws)) {
          const err: ServerMessage = {
            type: 'error',
            code: 'ROOM_FULL',
            message: `This ${room.mode} room already has ${maxParticipants} participants.`,
          };
          ws.send(JSON.stringify(err));
          ws.close(4003, 'Room full');
          return false;
        }

        const participant: Participant = {
          id: msg.participantId,
          displayName: msg.displayName,
          joinedAt: Date.now(),
        };

        const session: ParticipantSession = {
          participant,
          ws,
          rateLimiter: new SlidingWindowRateLimiter({
            windowMs: 10 * 1000,
            // 30 messages/10s budget, scaled for group fan-out envelopes.
            maxRequests: 30 * (maxParticipantsForMode(room.mode) - 1),
          }),
          lastTypingBroadcast: 0,
          lastSeenAt: Date.now(),
        };

        room.sessions.set(ws, session);
        this.touchRoom(room);

        // 1. Send current room state to joining participant
        const participants = Array.from(room.sessions.values()).map((s) => s.participant);
        const stateMsg: ServerMessage = {
          type: 'room-state',
          roomCode: room.code,
          mode: room.mode,
          maxParticipants: maxParticipantsForMode(room.mode),
          participantCount: room.sessions.size,
          participants,
          createdAt: room.createdAt,
          expiresAt: this.expiresAt(room),
        };
        ws.send(JSON.stringify(stateMsg));

        // 2. Notify existing peer about the new participant
        this.broadcastExcept(room, ws, {
          type: 'peer-joined',
          participant,
          participantCount: room.sessions.size,
          expiresAt: this.expiresAt(room),
        });
        return true;
      }

      case 'key-exchange': {
        const session = room.sessions.get(ws);
        if (!session) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'Must join room before key exchange',
          }));
          return false;
        }

        if (msg.senderId !== session.participant.id) {
          ws.send(JSON.stringify({ type: 'error', code: 'UNAUTHORIZED', message: 'senderId does not match this connection.' }));
          return false;
        }
        const keyFrame: ServerMessage = {
          type: 'key-exchange',
          senderId: session.participant.id,
          publicKey: msg.publicKey,
        };
        if (msg.recipientId) {
          const target = Array.from(room.sessions.entries()).find(
            ([peerWs, peerSession]) => peerWs !== ws && peerSession.participant.id === msg.recipientId
          );
          if (!target) {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message: 'Key-exchange recipient is not in this room.',
              recipientId: msg.recipientId,
            }));
            return false;
          }
          target[0].send(JSON.stringify(keyFrame));
        } else {
          this.broadcastExcept(room, ws, keyFrame);
        }
        this.touchRoom(room);
        return true;
      }

      case 'message': {
        const session = room.sessions.get(ws);
        if (!session) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'Must join room before messaging',
          }));
          return false;
        }

        if (msg.senderId !== session.participant.id) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'senderId does not match this connection.',
            messageId: msg.messageId,
          }));
          return false;
        }
        if (room.mode === 'group' && !msg.recipientId) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'INVALID_PAYLOAD',
            message: 'Group messages must name a recipientId.',
            messageId: msg.messageId,
          }));
          return false;
        }
        if (room.mode === 'private' && msg.recipientId) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'INVALID_PAYLOAD',
            message: 'Private-room messages must not name a recipientId.',
            messageId: msg.messageId,
            recipientId: msg.recipientId,
          }));
          return false;
        }

        const rateCheck = session.rateLimiter.check(session.participant.id);
        if (!rateCheck.allowed) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'RATE_LIMITED',
            message: 'Message rate limit exceeded. Please wait a moment.',
            messageId: msg.messageId,
            ...(msg.recipientId ? { recipientId: msg.recipientId } : {}),
          }));
          return false;
        }

        // Forward encrypted ciphertext verbatim. Group-mode fan-out
        // envelopes carry recipientId and go only to that participant;
        // envelopes without recipientId broadcast to all other
        // participants (private-mode behavior, unchanged).
        this.touchRoom(room);
        const envelope: ServerMessage = {
          type: 'message',
          senderId: session.participant.id,
          messageId: msg.messageId,
          iv: msg.iv,
          ciphertext: msg.ciphertext,
          timestamp: msg.timestamp,
          expiresAt: this.expiresAt(room),
        };
        if (msg.recipientId) {
          const target = Array.from(room.sessions.entries()).find(
            ([peerWs, peerSession]) => peerWs !== ws && peerSession.participant.id === msg.recipientId
          );
          if (!target) {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message: 'Message recipient is not in this room.',
              messageId: msg.messageId,
              recipientId: msg.recipientId,
            }));
            return false;
          }
          target[0].send(JSON.stringify(envelope));
        } else {
          if (room.sessions.size < 2) {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message: 'No peer is connected to receive this message.',
              messageId: msg.messageId,
            }));
            return false;
          }
          this.broadcastExcept(room, ws, envelope);
        }
        return true;
      }

      case 'typing': {
        const session = room.sessions.get(ws);
        if (!session || msg.senderId !== session.participant.id) return false;

        const now = Date.now();
        if (msg.isTyping && now - session.lastTypingBroadcast < 1000) return false;
        if (msg.isTyping) session.lastTypingBroadcast = now;

        this.broadcastExcept(room, ws, {
          type: 'typing',
          senderId: session.participant.id,
          isTyping: msg.isTyping,
          expiresAt: this.expiresAt(room),
        });
        return false;
      }

      case 'leave': {
        const session = room.sessions.get(ws);
        if (session && msg.senderId === session.participant.id) {
          room.sessions.delete(ws);
          this.broadcast(room, {
            type: 'peer-left',
            participantId: session.participant.id,
            displayName: session.participant.displayName,
            participantCount: room.sessions.size,
            expiresAt: this.expiresAt(room),
          });
          try {
            ws.close(1000, 'User left');
          } catch {
            // ignore
          }
        }
        return false;
      }

      default:
        return false;
    }
  }

  private broadcast(room: RoomRecord, message: ServerMessage): void {
    this.broadcastExcept(room, null, message);
  }

  private broadcastExcept(room: RoomRecord, excludedWs: WebSocket | null, message: ServerMessage): void {
    const payload = JSON.stringify(message);
    const dead: Array<[WebSocket, ParticipantSession]> = [];
    for (const [ws, session] of Array.from(room.sessions.entries())) {
      if (ws === excludedWs) continue;
      try {
        ws.send(payload);
      } catch {
        dead.push([ws, session]);
      }
    }
    for (const [ws, session] of dead) {
      if (!room.sessions.delete(ws)) continue;
      this.broadcast(room, {
        type: 'peer-left',
        participantId: session.participant.id,
        displayName: session.participant.displayName,
        participantCount: room.sessions.size,
        expiresAt: this.expiresAt(room),
      });
    }
  }

  /**
   * Destroys all rooms, clears timers, and closes WebSocket server.
   */
  public destroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const room of this.rooms.values()) {
      if (room.timer) clearTimeout(room.timer);
      for (const [ws] of room.sessions.entries()) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      room.sessions.clear();
    }
    this.rooms.clear();
    this.wss.close();
  }
}
