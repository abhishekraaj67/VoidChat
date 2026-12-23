/**
 * VoidChat Room Durable Object
 *
 * Implements an isolated, temporary, encrypted real-time relay for a single room.
 *
 * Key Guarantees:
 * - Dual mode: Private rooms allow exactly 2 participants; Group rooms allow up to 10
 * - Zero-knowledge relay: receives and forwards ciphertext only; never decrypts
 * - Automated inactivity expiration (default 15 minutes) via Durable Object Alarms
 * - Server-side validation of every frame
 * - Per-participant rate limiting against message flooding
 */

import {
  ClientMessage,
  Participant,
  ServerMessage,
  RoomInfoResponse,
  RoomMode,
  isRoomMode,
  maxParticipantsForMode,
} from '../src/types/protocol.ts';
import { validateClientMessage, validateStoredAttachment } from './validation.ts';
import { buildForward, hasTypedApprovalMarker, hasTypedForwardMarker, hasTypedPollMarker, normalizeForwardedFrom, parsePrefixes, replySnippet, sanitizeForwardedFrom, searchableText } from '../src/utils/message-text.ts';
import { SlidingWindowRateLimiter } from './rate-limit.ts';
import { DurableObjectState } from './types.ts';
import { ensureDataEpoch } from './data-epoch.ts';
import { toAttachment, fromAttachment } from './session-attachment.ts';
import { sanitizeReceipts, mergeReceipts, type ReceiptMap } from '../src/utils/receipts.ts';
import { maxStoredBytes, overLimitError, validateFileType, UPLOAD_CHUNK_BYTES } from '../src/utils/file-types.ts';
import {
  chunkCount, expectedChunkBytes, parseRange, sha256Hex, manifestHash,
  receivedBytes, UPLOAD_TTL_MS, UPLOAD_READY_TTL_MS, CHUNK_WRITES_PER_MIN,
  type UploadRecord,
} from './uploads.ts';

function safeDecode(v: string): string { try { return decodeURIComponent(v); } catch { return v; } }

/** Opaque history cursor for one stored entry (sender+message identity). */
function historyCursor(e: Record<string, unknown>): string {
  return `${String(e.senderId)}:${String(e.recipientId ?? '')}:${String(e.messageId)}`;
}

// Cloudflare Workers WebSocket extensions
interface CFWebSocket extends WebSocket {
  accept(): void;
  // WebSocket Hibernation surface (prep v1.2.10, not yet called).
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
}

declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string);
}

declare class WebSocketPair {
  0: CFWebSocket;
  1: CFWebSocket;
  [key: number]: CFWebSocket;
}

const DEFAULT_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes

interface ParticipantSession {
  participant: Participant;
  /** Verified account username (token), when presented at join. */
  verifiedUsername?: string;
  /** False in onlyAdminsPost groups / channels for non-owner members. */
  canPost: boolean;
  ws: CFWebSocket | WebSocket;
  rateLimiter: SlidingWindowRateLimiter;
  lastTypingBroadcast: number;
  keyExchangeAt: number[];
  receiptAt: number[];
  lastTypingStopBroadcast: number;
  lastSeenAt: number;
}

export class RoomDurableObject {
  private state: DurableObjectState;
  private env: Record<string, unknown>;
  private roomCode: string = '';
  private mode: RoomMode = 'private';
  private createdAt: number = 0;
  private lastActiveAt: number = 0;
  private sessions: Map<CFWebSocket | WebSocket, ParticipantSession> = new Map();
  /** Cookie token per socket, this DO lifetime only. Never persisted
   *  (credential) and never in the hibernation attachment: after a
   *  wake, joins rely on the authToken the client sends in the join
   *  frame; already-joined sessions rebuild from the attachment. */
  private cookieTokens: Map<WebSocket, string> = new Map();
  private inactivityTimeoutMs: number = DEFAULT_INACTIVITY_TIMEOUT_MS;
  private lastPersistedAt: number = 0;
  /** Personal/Saved rooms: only these usernames may read/post/join. */
  private allowedUsers: string[] | null = null;
  /** Persistent chats (personal/saved/group/channel) never expire;
   *  only ad-hoc code rooms are ephemeral (15-min inactivity wipe). */
  private persistent: boolean = false;
  /** Clear-history generation (v1.2.24): bumped on every clear, stamped
   *  on every stored entry, surfaced in room-state/history/broadcasts.
   *  A peer that was offline during a clear learns the new epoch on
   *  reconnect and drops its stale timeline/preview instead of
   *  resurrecting cleared messages (also via peer history_sync). */
  private historyEpoch: number = 0;
  private lastPostSender: string = '';
  private epochOf(e: Record<string, unknown>): number {
    const v = e.historyEpoch;
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0;
  }
  /** Serializes chatlog/poll read-modify-write so parallel frames cannot lose entries. */
  private writeQueue: Promise<unknown> = Promise.resolve();
  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.catch(() => undefined);
    return run;
  }
  /** Serializes joins: auth awaits must not let concurrent joins both
   *  pass capacity, duplicate a participantId, or kick a live socket
   *  before the newcomer is verified. */
  private joinQueue: Promise<unknown> = Promise.resolve();
  private enqueueJoin<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.joinQueue.then(fn, fn);
    this.joinQueue = run.catch(() => undefined);
    return run;
  }
  /** One entry per identity: an account with two sockets (tab + PWA)
   *  is one participant everywhere the list/count is shown. */
  private participantList(): Participant[] {
    const seen = new Set<string>();
    const out: Participant[] = [];
    for (const entry of this.sessions.values()) {
      const key = entry.verifiedUsername
        ? `u:${entry.verifiedUsername.toLowerCase()}` : `p:${entry.participant.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry.participant);
    }
    return out;
  }
  private userAllowed(username: string | null): boolean {
    if (!this.allowedUsers) return true;
    return Boolean(username) && this.allowedUsers.includes((username as string).toLowerCase());
  }

  /** Personal-chat block state, cached 5s (memory only — never in the
   *  hibernation attachment, where it would go stale). The HTTP gate
   *  froze writes after a block, but an already-open socket kept
   *  relaying live E2E frames and a blocked peer could fresh-join with
   *  the deterministic P-code. This closes the WS side. */
  private blockCache: { aBlockedB: boolean; bBlockedA: boolean; at: number } | null = null;
  private blockInflight: Promise<'clear' | 'blocked-by-peer' | 'blocked-by-sender' | 'unknown'> | null = null;
  private async personalBlockState(sender: string): Promise<'clear' | 'blocked-by-peer' | 'blocked-by-sender' | 'unknown'> {
    const users = this.allowedUsers;
    if (!/^P[0-9A-F]{11}$/.test(this.roomCode) || !users || users.length !== 2 || users[0] === users[1]) return 'clear';
    const me = sender.toLowerCase();
    if (me !== users[0] && me !== users[1]) return 'unknown';
    const verdict = (c: { aBlockedB: boolean; bBlockedA: boolean }) => {
      const iBlockedPeer = me === users[0] ? c.aBlockedB : c.bBlockedA;
      const peerBlockedMe = me === users[0] ? c.bBlockedA : c.aBlockedB;
      return peerBlockedMe ? 'blocked-by-peer' as const : iBlockedPeer ? 'blocked-by-sender' as const : 'clear' as const;
    };
    if (this.blockCache && Date.now() - this.blockCache.at < 5000) return verdict(this.blockCache);
    if (this.blockInflight) {
      // Single-flight is keyed to the pair, not the sender: wait, then
      // re-derive direction from the fresh cache for THIS sender.
      await this.blockInflight.catch(() => 'unknown' as const);
      return this.blockCache && Date.now() - this.blockCache.at < 5000 ? verdict(this.blockCache) : 'unknown';
    }
    const lookup = (async (): Promise<'clear' | 'blocked-by-peer' | 'blocked-by-sender' | 'unknown'> => {
      try {
        const envNs = this.env as { ACCOUNTS?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } }; AUTH_DO?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } } };
        const accounts = envNs.ACCOUNTS ?? envNs.AUTH_DO;
        if (!accounts) return 'unknown';
        const stub = accounts.get(accounts.idFromName('accounts'));
        const blockedOf = async (u: string): Promise<string[]> => {
          const res = await stub.fetch(new Request(`https://do/exists?u=${encodeURIComponent(u)}`));
          if (!res.ok) throw new Error(`exists ${res.status}`);
          const ex = (await res.json()) as { blocked?: unknown };
          return Array.isArray(ex.blocked) ? ex.blocked.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase()) : [];
        };
        const [aBlocked, bBlocked] = await Promise.all([blockedOf(users[0]), blockedOf(users[1])]);
        this.blockCache = { aBlockedB: aBlocked.includes(users[1]), bBlockedA: bBlocked.includes(users[0]), at: Date.now() };
        return verdict(this.blockCache);
      } catch (err) {
        console.error(JSON.stringify({ level: 'error', event: 'ws_block_gate_failed', error: String(err) }));
        return 'unknown';
      }
    })();
    this.blockInflight = lookup;
    try { return await lookup; } finally { if (this.blockInflight === lookup) this.blockInflight = null; }
  }

  /** Delivery/read receipts (v1.2.60). Stored chats only: each stored
   *  entry carries receipts {delivered:{user:at}, read:{user:at}}.
   *  Semantics: double tick = EVERY other member delivered, blue =
   *  EVERY other member read (Message info shows the per-member list).
   *  Read receipts are reciprocal: if the reader OR the sender has
   *  them off, the read stamp is never recorded (delivered still is).
   *  Receipts are stripped from history for everyone except the
   *  message's own sender. */
  private membersCache: { members: string[]; at: number } | null = null;
  private receiptsOnCache = new Map<string, { on: boolean; at: number }>();
  /** Bot webhook fan-out (v1.2.62): stored chats only, best-effort —
   *  a webhook problem must never fail the message itself. The Auth
   *  DO enqueues per subscribed bot and delivers via its alarm
   *  (seconds), with signed payloads and backoff retries. Encrypted
   *  ad-hoc rooms emit nothing: the server has no plaintext there. */
  private async emitBotEvent(
    type: string, data: Record<string, unknown>, dedupeKey?: string,
  ): Promise<void> {
    if (!this.persistent || !this.roomCode) return;
    try {
      const stub = this.accountsStub();
      if (!stub) return;
      await stub.fetch(new Request('https://do/bot-event', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomCode: this.roomCode, type, data, dedupeKey }),
      }));
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', event: 'bot_event_failed', error: String(err) }));
    }
  }
  /** Chunk-write budget per account in this room (v1.2.63). */
  private chunkLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: CHUNK_WRITES_PER_MIN });
  /** Quota ledger call (auth DO). Null stub = local/test wiring with
   *  no accounts binding: quota is skipped there, never in prod
   *  where the binding always exists. Throws on transport failure. */
  private async quotaCall(action: string, username: string, uploadId: string, bytes: number): Promise<{ status: number; error?: string } | null> {
    const stub = this.accountsStub();
    if (!stub) return null;
    const res = await stub.fetch(new Request('https://do/quota', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, username, uploadId, bytes }),
    }));
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    return { status: res.status, error: typeof data.error === 'string' ? data.error : undefined };
  }
  private quotaFireAndForget(action: string, username: string, uploadId: string, bytes: number): void {
    void this.quotaCall(action, username, uploadId, bytes).catch((err) => {
      console.error(JSON.stringify({ level: 'error', event: 'quota_call_failed', action, error: String(err) }));
    });
  }
  /** Delete every stored chunk + meta for one attachment meta. */
  private async deleteAttachmentData(att: { ref?: unknown; chunks?: unknown } | null | undefined): Promise<void> {
    if (!att || typeof att.ref !== 'string' || typeof att.chunks !== 'number') return;
    const keys = Array.from({ length: Math.min(Math.max(0, att.chunks), 128) }, (_, i) => `att:${att.ref}:${i}`);
    if (keys.length) await this.state.storage.delete(keys);
    await this.state.storage.delete(`attmeta:${att.ref}`);
  }
  /** All attachment metas on an entry (bundle array, else single). */
  private entryAttachments(e: Record<string, unknown>): Array<Record<string, unknown>> {
    if (Array.isArray(e.attachments)) {
      return e.attachments.filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object');
    }
    const att = e.attachment as Record<string, unknown> | null | undefined;
    return att && typeof att === 'object' ? [att] : [];
  }
  /** Expired open/ready uploads: chunks die, quota reservation freed. */
  private async cleanupExpiredUploads(): Promise<void> {
    const rows = await this.state.storage.list<UploadRecord>({ prefix: 'upl:' });
    const now = Date.now();
    for (const [key, rec] of rows.entries()) {
      if (!rec || rec.state === 'posted' || rec.expiresAt > now) continue;
      await this.deleteAttachmentData({ ref: rec.ref, chunks: rec.chunks });
      await this.state.storage.delete(key);
      this.quotaFireAndForget('release', rec.owner, rec.id, rec.size);
    }
  }
  private accountsStub(): { fetch(r: Request): Promise<Response> } | null {
    const envNs = this.env as { ACCOUNTS?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } }; AUTH_DO?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } } };
    const accounts = envNs.ACCOUNTS ?? envNs.AUTH_DO;
    return accounts ? accounts.get(accounts.idFromName('accounts')) : null;
  }
  /** Every member username of this stored chat (tick denominator).
   *  Personal/Saved: allowedUsers. Group/channel: accounts DO.
   *  Ad-hoc rooms: [] (pairwise acks cover those). Cached 30s. */
  private async roomMembers(): Promise<string[]> {
    if (this.allowedUsers) return [...this.allowedUsers];
    if (!this.persistent) return [];
    if (this.membersCache && Date.now() - this.membersCache.at < 30_000) return this.membersCache.members;
    try {
      const stub = this.accountsStub();
      if (!stub) return this.membersCache?.members || [];
      const res = await stub.fetch(new Request(
        `https://do/room-members?roomCode=${encodeURIComponent(this.roomCode)}`));
      if (!res.ok) return this.membersCache?.members || [];
      const data = (await res.json().catch(() => null)) as { known?: unknown; members?: unknown } | null;
      const members = Array.isArray(data?.members)
        ? data.members.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase()).slice(0, 1000)
        : [];
      this.membersCache = { members, at: Date.now() };
      return members;
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', event: 'room_members_failed', error: String(err) }));
      return this.membersCache?.members || [];
    }
  }
  /** Read-receipt privacy for one user (default on), cached 30s.
   *  Lookup failure assumes ON only for the sender-side check the
   *  caller makes with a verified identity; see applyReceipts. */
  private async readReceiptsOn(username: string): Promise<boolean> {
    const key = username.toLowerCase();
    const cached = this.receiptsOnCache.get(key);
    if (cached && Date.now() - cached.at < 30_000) return cached.on;
    try {
      const stub = this.accountsStub();
      if (!stub) return true;
      const res = await stub.fetch(new Request(`https://do/exists?u=${encodeURIComponent(key)}`));
      if (!res.ok) return cached?.on ?? true;
      const data = (await res.json().catch(() => null)) as { readReceipts?: unknown } | null;
      const on = data?.readReceipts !== false;
      if (this.receiptsOnCache.size > 2000) this.receiptsOnCache.clear();
      this.receiptsOnCache.set(key, { on, at: Date.now() });
      return on;
    } catch {
      return cached?.on ?? true;
    }
  }
  /** History entry as `username` may see it: no iv/ciphertext ever,
   *  receipts only on own messages. */
  private stripEntry(e: Record<string, unknown>, username: string): Record<string, unknown> {
    const { iv: _iv, ciphertext: _ct, ...rest } = e;
    const sender = (typeof e.senderName === 'string' && e.senderName ? e.senderName : String(e.senderId ?? '')).toLowerCase();
    if (sender !== username.toLowerCase()) delete rest.receipts;
    else if (rest.receipts !== undefined) rest.receipts = sanitizeReceipts(rest.receipts);
    return rest;
  }
  /**
   * Stamp `kind` receipts from `username` on every stored message up
   * to and including `upToMessageId` (WhatsApp cursor semantics: the
   * client names the newest message it received/saw; older ones are
   * covered too). Own messages and deleted tombstones are skipped.
   * Serialized in the write queue; broadcasts one stored-receipts
   * frame with only the messages that actually moved.
   */
  private async applyReceipts(
    username: string,
    kind: 'delivered' | 'read',
    upToMessageId: string,
    beforeTs = 0,
  ): Promise<{ status: number; updated: number }> {
    // Cursor resolution: explicit message id, or (reply-implies-read,
    // v1.2.64) every message stored before `beforeTs` — posting a
    // reply proves the poster received and read what came before, so
    // older messages get their true delivered/read stamps even if the
    // receipt frame was lost or predates ticks.
    const cursorIndex = (log: Record<string, unknown>[]): number => {
      if (upToMessageId) return log.findIndex((e) => String(e.messageId) === upToMessageId);
      for (let i = log.length - 1; i >= 0; i -= 1) {
        const ts = typeof log[i].timestamp === 'number' ? log[i].timestamp as number : 0;
        if (ts < beforeTs) return i;
      }
      return -1;
    };
    if (!this.persistent) return { status: 400, updated: 0 };
    const me = username.toLowerCase();
    // Reciprocal privacy, reader side: receipts off => my reads are
    // never recorded. Delivered still stamps (WhatsApp behaviour).
    const readerOn = kind === 'read' ? await this.readReceiptsOn(me) : true;
    const effectiveKind = kind === 'read' && !readerOn ? 'delivered' : kind;
    // Sender side is checked per message (a group has many senders).
    // Resolve privacy BEFORE the write queue so an accounts round-trip
    // never stalls room writes; the queue re-reads the log itself.
    const senderOnCache = new Map<string, boolean>();
    if (effectiveKind === 'read' && !beforeTs) {
      const peek = await this.readChatlog();
      const idx = cursorIndex(peek);
      if (idx < 0) return { status: 404, updated: 0 };
      const senders = new Set<string>();
      for (const e of peek.slice(Math.max(0, idx - 199), idx + 1)) {
        const sender = (typeof e.senderName === 'string' && e.senderName
          ? e.senderName : String(e.senderId ?? '')).toLowerCase();
        if (sender && sender !== me) senders.add(sender);
      }
      await Promise.all([...senders].map(async (sender) => {
        senderOnCache.set(sender, await this.readReceiptsOn(sender));
      }));
    }
    const senderOn = (sender: string): boolean =>
      effectiveKind !== 'read' || senderOnCache.get(sender) !== false;
    const now = Date.now();
    const updates: Array<{ messageId: string; delivered: Record<string, number>; read: Record<string, number> }> = [];
    const result = await this.enqueueWrite(async () => {
      const log = beforeTs
        ? (await this.readChatlogPage(202, ''))?.messages ?? await this.readChatlog()
        : await this.readChatlog();
      const cursorIdx = cursorIndex(log);
      if (cursorIdx < 0) return { status: 404, updated: 0 };
      // Newest 200 messages up to the cursor: a receipt frame must
      // not rewrite unbounded history (older ticks stay as they were).
      const window = log.slice(Math.max(0, cursorIdx - 199), cursorIdx + 1);
      if (effectiveKind === 'read' && beforeTs) {
        // Reply-implied stamps skip the pre-queue peek (one scan
        // total, sender-change only): resolve sender privacy here.
        const senders = new Set<string>();
        for (const e of window) {
          const sender = (typeof e.senderName === 'string' && e.senderName
            ? e.senderName : String(e.senderId ?? '')).toLowerCase();
          if (sender && sender !== me && !senderOnCache.has(sender)) senders.add(sender);
        }
        await Promise.all([...senders].map(async (sender) => {
          senderOnCache.set(sender, await this.readReceiptsOn(sender));
        }));
      }
      const index = await this.ensureMsgIndex();
      const keysByMessageId = new Map<string, string[]>();
      for (const [dedupe, key] of index.entries()) {
        const id = dedupe.slice(dedupe.lastIndexOf(':') + 1);
        const list = keysByMessageId.get(id) || [];
        list.push(key);
        keysByMessageId.set(id, list);
      }
      const legacy = await this.state.storage.get<Record<string, unknown>[]>('chatlog');
      let legacyChanged = false;
      let updated = 0;
      for (const entry of window) {
        if (entry.deleted === true) continue;
        const sender = (typeof entry.senderName === 'string' && entry.senderName
          ? entry.senderName : String(entry.senderId ?? '')).toLowerCase();
        if (!sender || sender === me) continue;
        const current = sanitizeReceipts(entry.receipts);
        if (current[effectiveKind][me] !== undefined) continue;
        if (!senderOn(sender)) {
          // Sender has receipts off: record delivered only.
          if (current.delivered[me] !== undefined) continue;
          const merged = mergeReceipts(current, { delivered: { [me]: now } });
          if (!merged.changed) continue;
          legacyChanged = await this.persistReceipts(entry, merged.receipts, keysByMessageId, legacy || null) || legacyChanged;
          updates.push({ messageId: String(entry.messageId), delivered: { [me]: now }, read: {} });
          updated += 1;
          continue;
        }
        const merged = mergeReceipts(current, { [effectiveKind]: { [me]: now } });
        if (!merged.changed) continue;
        legacyChanged = await this.persistReceipts(entry, merged.receipts, keysByMessageId, legacy || null) || legacyChanged;
        updates.push({
          messageId: String(entry.messageId),
          delivered: { [me]: merged.receipts.delivered[me] },
          read: effectiveKind === 'read' ? { [me]: now } : {},
        });
        updated += 1;
      }
      if (legacyChanged && legacy) await this.state.storage.put('chatlog', legacy);
      return { status: 200, updated };
    });
    if (updates.length) {
      this.broadcast({ type: 'stored-receipts', updates, expiresAt: this.expiresAt() });
      await this.emitBotEvent(
        effectiveKind === 'read' ? 'message.read' : 'message.delivered',
        { actor: me, updates },
        `${me}:${effectiveKind}:${upToMessageId}:${updates.map((u) => u.messageId).join(',')}`,
      );
    }
    return result;
  }
  /** Fetching the newest history page means this account's app now
   *  holds those messages: stamp delivered (never read — opening the
   *  chat list/preview is not reading). Fire-and-forget so history
   *  latency does not wait on the write queue; the broadcast updates
   *  the sender's ticks live. Scroll-up pages (before cursor) skip. */
  private stampDeliveredOnHistory(
    username: string, messages: Record<string, unknown>[], before: string,
  ): void {
    if (!this.persistent || !username || before) return;
    const me = username.toLowerCase();
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const e = messages[i];
      const sender = (typeof e.senderName === 'string' && e.senderName
        ? e.senderName : String(e.senderId ?? '')).toLowerCase();
      if (e.deleted === true || !sender || sender === me) continue;
      const id = String(e.messageId || '');
      if (!id) return;
      void this.applyReceipts(me, 'delivered', id).catch((err) => {
        console.error(JSON.stringify({ level: 'error', event: 'history_delivered_stamp_failed', error: String(err) }));
      });
      return;
    }
  }
  /** Write receipts onto every stored copy of one entry (msg: keys +
   *  legacy array), same fan-out rule as edit/delete/meta. */
  private async persistReceipts(
    entry: Record<string, unknown>,
    receipts: ReceiptMap,
    keysByMessageId: Map<string, string[]>,
    legacy: Record<string, unknown>[] | null,
  ): Promise<boolean> {
    const messageId = String(entry.messageId);
    entry.receipts = receipts;
    for (const key of keysByMessageId.get(messageId) || []) {
      const copy = await this.state.storage.get<Record<string, unknown>>(key);
      if (!copy || String(copy.messageId) !== messageId) continue;
      copy.receipts = receipts;
      await this.state.storage.put(key, copy);
    }
    let legacyChanged = false;
    if (legacy?.length) {
      for (const e of legacy) {
        if (String(e.messageId) === messageId) { e.receipts = receipts; legacyChanged = true; }
      }
    }
    return legacyChanged;
  }

  /** Server-scheduled messages (v1.2.37): stored chats only. The item
   *  lives in this room DO under sched:<id> and the DO alarm fires it,
   *  so it sends at its time even with the sender's app closed (the
   *  old client queue only fired while the chat was open). Persistent
   *  rooms never expire, so their alarm was free; ephemeral ad-hoc
   *  rooms keep the client queue (their alarm is the expiry wipe). */
  private async listScheduled(): Promise<Array<{ id: string; senderName: string; text: string; at: number; createdAt: number; attempts: number }>> {
    const rows = await this.state.storage.list({ prefix: 'sched:' });
    const items: Array<{ id: string; senderName: string; text: string; at: number; createdAt: number; attempts: number }> = [];
    for (const v of rows.values()) {
      const it = v as { id?: unknown; senderName?: unknown; text?: unknown; at?: unknown; createdAt?: unknown; attempts?: unknown };
      if (typeof it?.id === 'string' && typeof it.senderName === 'string' && typeof it.text === 'string'
        && typeof it.at === 'number' && Number.isFinite(it.at)) {
        items.push({
          id: it.id, senderName: it.senderName, text: it.text, at: it.at,
          createdAt: typeof it.createdAt === 'number' ? it.createdAt : 0,
          attempts: typeof it.attempts === 'number' && Number.isFinite(it.attempts) ? Math.max(0, Math.floor(it.attempts)) : 0,
        });
      }
    }
    return items.sort((a, b) => a.at - b.at);
  }

  /** Point the DO alarm at the next thing that must happen: the
   *  earliest scheduled message, or the ephemeral expiry, whichever
   *  is sooner. No candidates = no alarm. */
  private async armAlarm(): Promise<void> {
    const items = await this.listScheduled();
    const candidates: number[] = [];
    if (items.length) candidates.push(items[0].at);
    const uploads = await this.state.storage.list<UploadRecord>({ prefix: 'upl:' });
    for (const rec of uploads.values()) {
      if (rec && rec.state !== 'posted' && rec.expiresAt) candidates.push(rec.expiresAt);
    }
    if (!this.persistent && this.isInitialized()) candidates.push(this.expiresAt());
    if (!candidates.length) {
      await this.state.storage.deleteAlarm().catch(() => undefined);
      return;
    }
    await this.state.storage.setAlarm(Math.min(...candidates));
  }

  /** May this scheduled item post now? 'drop' = sender lost the right
   *  to post here (removed/banned/blocked/onlyAdminsPost) — the item
   *  dies silently, exactly like a live post would be refused.
   *  'retry' = the check itself could not run (accounts DO down). */
  private async scheduledPostGate(senderName: string): Promise<'ok' | 'drop' | 'retry'> {
    if (!this.userAllowed(senderName)) return 'drop';
    const block = await this.personalBlockState(senderName);
    if (block !== 'clear') return block === 'unknown' ? 'retry' : 'drop';
    if (!this.allowedUsers && this.persistent) {
      // Group/channel: membership lives in the accounts DO. Re-check
      // at fire time so a member removed after scheduling cannot post.
      try {
        const envNs = this.env as { ACCOUNTS?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } }; AUTH_DO?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } } };
        const accounts = envNs.ACCOUNTS ?? envNs.AUTH_DO;
        if (!accounts) return 'retry';
        const stub = accounts.get(accounts.idFromName('accounts'));
        const res = await stub.fetch(new Request(
          `https://do/room-access?roomCode=${encodeURIComponent(this.roomCode)}&u=${encodeURIComponent(senderName)}`));
        if (!res.ok) return 'retry';
        const access = (await res.json().catch(() => null)) as { known?: unknown; allowed?: unknown; canPost?: unknown } | null;
        if (!access || typeof access.known !== 'boolean') return 'retry';
        if (access.known && (access.allowed !== true || access.canPost !== true)) return 'drop';
      } catch (err) {
        console.error(JSON.stringify({ level: 'error', event: 'scheduled_gate_failed', error: String(err) }));
        return 'retry';
      }
    }
    return 'ok';
  }

  /** Fire every due scheduled item. Returns true when a retry was
   *  deferred (alarm re-armed by the caller via armAlarm). */
  private async fireDueScheduled(): Promise<void> {
    const now = Date.now();
    for (const item of await this.listScheduled()) {
      if (item.at > now) break;
      // The gate fetch leaves this DO (accounts round-trip), so a
      // cancel or clear-history can land while it is in flight.
      // The claim below therefore re-reads the item inside the
      // write queue: if it is gone, the cancel/clear won and the
      // message must not post (v1.2.45 — before, the stale copy
      // posted anyway and the cancel's ok was a lie).
      const gate = await this.scheduledPostGate(item.senderName);
      const claim = await this.enqueueWrite(async () => {
        const fresh = (await this.listScheduled()).find((i) => i.id === item.id);
        if (!fresh || fresh.senderName !== item.senderName) return null;
        if (gate === 'retry' && fresh.attempts < 5) {
          await this.state.storage.put(`sched:${fresh.id}`, { ...fresh, attempts: fresh.attempts + 1, at: now + 60_000 });
          return null;
        }
        // Delete first: a crash after this point loses the message
        // rather than posting it twice (the chatlog dedupe below is
        // the second guard, keyed on sender+id like /post retries).
        await this.state.storage.delete(`sched:${fresh.id}`);
        // Epoch captured inside the claim: a clear after this point
        // bumps it and appendChatlog's guard drops the post.
        return gate === 'ok' ? { item: fresh, epoch: this.historyEpoch } : null;
      });
      if (!claim) continue;
      const { item: due, epoch } = claim;
      const timestamp = Date.now();
      let stored = false;
      try {
        stored = await this.appendChatlog({
          messageId: due.id, clientMessageId: due.id,
          senderId: due.senderName, senderName: due.senderName, recipientId: null,
          iv: null, ciphertext: null, plainText: due.text, timestamp, storedAt: timestamp,
          forwardedFrom: null, attachment: null, isVoiceNote: false,
        }, epoch);
      } catch (err) {
        console.error(JSON.stringify({ level: 'error', event: 'scheduled_store_failed', error: String(err) }));
        continue;
      }
      if (!stored) {
        // A live post with the same id landed after scheduling, so the
        // chatlog dedupe dropped this copy. Never silent in logs.
        console.error(JSON.stringify({ level: 'error', event: 'scheduled_duplicate_dropped', roomCode: this.roomCode }));
      }
      if (stored) {
        this.lastActiveAt = timestamp;
        this.broadcast({ type: 'stored-message', messageId: due.id, senderId: due.senderName, senderName: due.senderName, text: due.text, timestamp, forwardedFrom: null, attachment: null, isVoiceNote: false, expiresAt: this.expiresAt(), historyEpoch: epoch });
        await this.emitBotEvent('message.created', {
          message: { id: due.id, sender: due.senderName, text: due.text, timestamp, attachment: null },
        }, due.id);
      }
    }
  }

  /** In-memory dedupe index (dedupe -> storage key), built once per DO
   *  lifetime inside the write queue. The DO is the sole writer and all
   *  appends are serialized, so this stays exact; eviction/restart
   *  rebuilds it with one list scan. Replaces a full msg: list (values
   *  included, up to ~1000 entries) on every single message. */
  private msgIndex: Map<string, string> | null = null;
  private async ensureMsgIndex(): Promise<Map<string, string>> {
    if (!this.msgIndex) {
      const existing = await this.state.storage.list({ prefix: 'msg:' });
      this.msgIndex = new Map();
      for (const k of existing.keys()) this.msgIndex.set(k.slice(20), k); // strip `msg:<15-digit ts>:`
    }
    return this.msgIndex;
  }
  /** True when this sender+messageId is already stored (retry check). */
  private async hasStoredMessage(dedupe: string): Promise<boolean> {
    return this.enqueueWrite(async () => (await this.ensureMsgIndex()).has(dedupe));
  }

  /** Append one history entry as its own key (no giant-value rewrite).
   *  Entry size is capped: oversized ciphertext/plainText are not stored. */
  /** True when stored, false when this sender+messageId already exists. */
  private async appendChatlog(entry: Record<string, unknown>, capturedEpoch: number = this.historyEpoch): Promise<boolean> {
    const capped: Record<string, unknown> = { ...entry };
    if (typeof capped.plainText === 'string') capped.plainText = capped.plainText.slice(0, 2000);
    if (typeof capped.ciphertext === 'string' && capped.ciphertext.length > 65536) capped.ciphertext = null;
    const dedupe = `${String(capped.senderId)}:${String(capped.recipientId ?? '')}:${String(capped.messageId)}`;
    const key = `msg:${String(capped.storedAt).padStart(15, '0')}:${dedupe}`;
    return this.enqueueWrite(async () => {
      // A clear landed while this message was in flight (relay/chunk
      // writes happen outside the queue): storing it now would
      // resurrect cleared history on reload. Drop it.
      if (capturedEpoch < this.historyEpoch) return false;
      capped.historyEpoch = capturedEpoch;
      const index = await this.ensureMsgIndex();
      if (index.has(dedupe)) return false; // duplicate
      await this.state.storage.put(key, capped);
      index.set(dedupe, key);
      if (index.size > 1100) { // prune oldest beyond the 1000 cap
        const keys = [...index.values()].sort();
        for (const k of keys.slice(0, index.size - 1000)) {
          // Delete the pruned message's attachment chunks too —
          // otherwise att: keys leak forever in persistent rooms.
          const old = await this.state.storage.get<Record<string, unknown>>(k);
          await this.state.storage.delete(k);
          if (old) for (const att of this.entryAttachments(old)) await this.deleteAttachmentData(att);
          index.delete(k.slice(20));
        }
      }
      return true;
    });
  }

  private async readChatlog(): Promise<Record<string, unknown>[]> {
    const [legacy, perMessage] = await Promise.all([
      this.state.storage.get<Record<string, unknown>[]>('chatlog'),
      this.state.storage.list<Record<string, unknown>>({ prefix: 'msg:' }),
    ]);
    const seen = new Set<string>();
    const merged: Record<string, unknown>[] = [];
    for (const e of [...(legacy || []), ...[...perMessage.entries()].sort().map(([, v]) => v)]) {
      const dedupe = `${String(e.senderId)}:${String(e.recipientId ?? '')}:${String(e.messageId)}`;
      if (this.epochOf(e) < this.historyEpoch) continue; // cleared generation
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      merged.push(e);
    }
    return merged.slice(-1000);
  }

  /** Keyed page read: one reverse list of limit+1 keys instead of
   *  loading the whole (<=1000) chatlog to slice 50 out of it on every
   *  chat open / scroll-up. Keys are msg:<15-digit ts>:<dedupe>, so key
   *  order is chronological; the cursor carries the oldest page key
   *  (opaque to the client) and list `end` is exclusive, so the cursor
   *  entry itself is never repeated. Returns null when the merged
   *  legacy path must run instead: a legacy `chatlog` array exists
   *  (merge/dedupe semantics), or the cursor is a pre-1.2.4 dedupe
   *  cursor whose key we cannot know without a full scan. */
  private async readChatlogPage(
    limit: number,
    before: string,
  ): Promise<{ messages: Record<string, unknown>[]; hasMore: boolean; nextCursor: string | null } | null> {
    const legacy = await this.state.storage.get<Record<string, unknown>[]>('chatlog');
    if (legacy?.length) return null;
    let end: string | undefined;
    if (before) {
      if (!before.startsWith('k:')) return null; // old dedupe cursor
      try { end = decodeURIComponent(before.slice(2)); } catch { end = undefined; }
      // A forged/garbled key must not widen the read beyond msg: or
      // jump the window: anything that is not a msg: key behaves like
      // the old unknown-cursor rule (newest page, never empty thread).
      if (!end || !end.startsWith('msg:')) end = undefined;
    }
    // Filter cleared-generation entries (race leftovers; clear deletes
    // physically, so this loop normally runs once): keep fetching
    // older batches until limit+1 VISIBLE entries or exhaustion, so
    // hasMore/nextCursor stay honest.
    const visibleDesc: Array<[string, Record<string, unknown>]> = [];
    let cursorEnd = end;
    let exhausted = false;
    for (let batch = 0; batch < 20 && visibleDesc.length <= limit && !exhausted; batch += 1) {
      const want = limit + 1 - visibleDesc.length + 50;
      const entries = await this.state.storage.list<Record<string, unknown>>({
        prefix: 'msg:', reverse: true, limit: want, ...(cursorEnd ? { end: cursorEnd } : {}),
      });
      const desc = [...entries.entries()];
      if (desc.length < want) exhausted = true;
      if (!desc.length) break;
      cursorEnd = desc[desc.length - 1][0];
      for (const [k, e] of desc) {
        if (this.epochOf(e) >= this.historyEpoch) visibleDesc.push([k, e]);
      }
    }
    const hasMore = visibleDesc.length > limit;
    const page = visibleDesc.slice(0, limit).reverse();
    const messages = page.map(([, e]) => {
      const { iv: _iv, ciphertext: _ct, ...rest } = e;
      return rest;
    });
    return {
      messages, hasMore,
      nextCursor: hasMore && page.length ? `k:${encodeURIComponent(page[0][0])}` : null,
    };
  }


  /** Stored delete/edit: mutate the chatlog entry in place (tombstone for
   *  delete, so a retried /post with the same id cannot resurrect it and
   *  attachment chunks are dropped). Owner-only: senderName/senderId must
   *  match the verified username. Returns a status for the HTTP layer. */
  private async mutateStoredMessage(
    username: string,
    messageId: string,
    action: 'delete' | 'edit',
    newText: string,
  ): Promise<{ status: number; error?: string; forwardedFrom?: string | null }> {
    return this.enqueueWrite(async () => {
      const owner = (e: Record<string, unknown>) => {
        const name = typeof e.senderName === 'string' && e.senderName ? e.senderName : null;
        // senderName is the verified username on stored paths; senderId
        // is client-chosen, so it only counts for legacy nameless rows.
        return (name ?? String(e.senderId ?? '')).toLowerCase() === username.toLowerCase();
      };
      const apply = async (e: Record<string, unknown>): Promise<{ status: number; error?: string } | null> => {
        if (e.deleted === true) {
          return action === 'delete' ? { status: 200 } : { status: 410, error: 'Message was deleted' };
        }
        if (action === 'edit') {
          if (typeof e.plainText === 'string' && hasTypedPollMarker(e.plainText)) {
            return { status: 400, error: 'Polls cannot be edited' };
          }
          if (typeof e.plainText === 'string' && hasTypedApprovalMarker(e.plainText)) {
            return { status: 400, error: 'Approval cards cannot be edited' };
          }
          // Legacy entry (no structured field): migrate its origin on
          // edit — the editor sends body-only text now, so without this
          // the forwarded-from label would vanish. New-era entries keep
          // their field; a legacy non-forward becomes explicit null.
          if (e.forwardedFrom === undefined) {
            e.forwardedFrom = typeof e.plainText === 'string'
              ? sanitizeForwardedFrom(parsePrefixes(e.plainText).forwardedFrom)
              : null;
          }
          e.plainText = newText;
          e.isEdited = true;
          e.editedAt = Date.now();
        } else {
          for (const att of this.entryAttachments(e)) {
            await this.deleteAttachmentData(att);
            // Deleting a posted file refunds its account quota once
            // (idempotent by uploadId in the ledger). Legacy dataUrl
            // files carry uploadId too since v1.2.63; older ones do
            // not and simply never counted.
            if (typeof att.uploadId === 'string' && typeof att.size === 'number') {
              this.quotaFireAndForget('refund', username, att.uploadId, att.size);
            }
          }
          e.attachments = null;
          e.deleted = true;
          e.deletedAt = Date.now();
          e.plainText = null;
          e.forwardedFrom = null;
          e.replyTo = null;
          e.attachment = null;
          e.iv = null;
          e.ciphertext = null;
          e.isVoiceNote = false;
          delete e.voiceDurationSec;
          e.isPinned = false;
          delete e.receipts;
          delete e.pinnedBy;
          delete e.pinnedAt;
          e.reactions = {};
        }
        return null; // mutated, caller persists
      };
      // Mutate EVERY copy (WS fan-out stored one entry per recipient,
      // legacy array may duplicate a msg: entry and wins the merge) —
      // leaving one plainText copy would resurrect the message.
      let sawForeign = false;
      let mutated = false;
      let resultForwardedFrom: string | null | undefined;
      let early: { status: number; error?: string } | null = null;
      const index = await this.ensureMsgIndex();
      for (const [dedupe, key] of index.entries()) {
        if (!dedupe.endsWith(`:${messageId}`)) continue;
        const entry = await this.state.storage.get<Record<string, unknown>>(key);
        if (!entry || String(entry.messageId) !== messageId) continue;
        if (this.epochOf(entry) < this.historyEpoch) continue; // cleared: 404
        if (!owner(entry)) { sawForeign = true; continue; }
        const r = await apply(entry);
        if (r) { early = early ?? r; continue; }
        resultForwardedFrom = typeof entry.forwardedFrom === 'string' ? entry.forwardedFrom : null;
        await this.state.storage.put(key, entry);
        mutated = true;
      }
      const legacy = await this.state.storage.get<Record<string, unknown>[]>('chatlog');
      if (legacy?.length) {
        let legacyMutated = false;
        for (const entry of legacy) {
          if (String(entry.messageId) !== messageId) continue;
          if (this.epochOf(entry) < this.historyEpoch) continue;
          if (!owner(entry)) { sawForeign = true; continue; }
          const r = await apply(entry);
          if (r) { early = early ?? r; continue; }
          resultForwardedFrom = typeof entry.forwardedFrom === 'string' ? entry.forwardedFrom : null;
          legacyMutated = true;
          mutated = true;
        }
        if (legacyMutated) await this.state.storage.put('chatlog', legacy);
      }
      if (mutated) return { status: 200, forwardedFrom: resultForwardedFrom };
      if (early) return early;
      return sawForeign
        ? { status: 403, error: 'Only the sender can change this message' }
        : { status: 404, error: 'Message not found' };
    });
  }

  /** Stored pin/reaction (v1.2.16): meta lives on the chatlog entry
   *  itself (every fan-out copy + legacy), so it survives reload and
   *  reaches offline members — same model as stored edit/delete, but
   *  any member may pin/react (Telegram behaviour), not just sender.
   *  Reactions are keyed by lowercase verified username, one per user. */
  private async mutateStoredMeta(
    username: string,
    messageId: string,
    apply: (e: Record<string, unknown>) => boolean,
    pinCap = false,
  ): Promise<{ status: number; error?: string; changed: boolean; isPinned: boolean; reactions: Record<string, string[]> }> {
    return this.enqueueWrite(async () => {
      if (pinCap) {
        // /pinned returns the last 100; pinning past that silently
        // hid the oldest pin while isPinned stayed true. Cap inside
        // the write queue so concurrent pins cannot both pass.
        const seen = new Set<string>(); let pinnedCount = 0; let targetPinned = false;
        for (const e of await this.readChatlog()) {
          const id = String(e.messageId ?? '');
          if (!id || seen.has(id)) continue;
          seen.add(id);
          if (e.deleted === true || e.isPinned !== true) continue;
          pinnedCount += 1;
          if (id === messageId) targetPinned = true;
        }
        if (!targetPinned && pinnedCount >= 100) {
          return { status: 429, error: 'Pin limit reached (100) — unpin something first', changed: false, isPinned: false, reactions: {} };
        }
      }
      let found = false;
      let deleted = false;
      let changed = false;
      let isPinned = false;
      let reactions: Record<string, string[]> = {};
      const run = async (e: Record<string, unknown>, persist: () => Promise<void>) => {
        if (String(e.messageId) !== messageId) return;
        if (this.epochOf(e) < this.historyEpoch) return; // cleared: 404
        found = true;
        if (e.deleted === true) { deleted = true; return; }
        if (apply(e)) { changed = true; await persist(); }
        isPinned = e.isPinned === true;
        reactions = (e.reactions && typeof e.reactions === 'object')
          ? e.reactions as Record<string, string[]> : {};
      };
      const index = await this.ensureMsgIndex();
      for (const [dedupe, key] of index.entries()) {
        if (!dedupe.endsWith(`:${messageId}`)) continue;
        const entry = await this.state.storage.get<Record<string, unknown>>(key);
        if (entry) await run(entry, () => this.state.storage.put(key, entry));
      }
      const legacy = await this.state.storage.get<Record<string, unknown>[]>('chatlog');
      if (legacy?.length) {
        let legacyChanged = false;
        for (const entry of legacy) {
          await run(entry, async () => { legacyChanged = true; });
        }
        if (legacyChanged) await this.state.storage.put('chatlog', legacy);
      }
      if (!found) return { status: 404, error: 'Message not found', changed: false, isPinned: false, reactions: {} };
      if (deleted && !changed) return { status: 410, error: 'Message was deleted', changed: false, isPinned: false, reactions: {} };
      void username;
      return { status: 200, changed, isPinned, reactions };
    });
  }

  /** Delete-for-me tombstones (v1.2.16): per-user hidden message ids,
   *  filtered out of that user's history only. Capped, oldest pruned. */
  private async hiddenForMe(username: string): Promise<Set<string>> {
    const prefix = `delme:${username.toLowerCase()}:`;
    const keys = await this.state.storage.list({ prefix });
    return new Set([...keys.keys()].map((k) => k.slice(prefix.length)));
  }

  /** Wipe stored history. 'bump' = a real clear (new epoch first, so a
   *  crash mid-wipe still hides the old generation); 'reset' = fresh
   *  room reuse (epoch back to 0 with the new room). */
  private async clearStoredHistory(mode: 'bump' | 'reset' = 'bump'): Promise<number> {
    if (mode === 'bump') {
      this.historyEpoch += 1;
      await this.state.storage.put('historyEpoch', this.historyEpoch);
    } else {
      this.historyEpoch = 0;
      await this.state.storage.delete('historyEpoch');
    }
    this.msgIndex = null;
    await this.state.storage.delete('chatlog');
    await this.state.storage.delete('polls');
    await this.state.storage.delete('approvals');
    const msgs = await this.state.storage.list({ prefix: 'msg:' });
    for (const k of msgs.keys()) await this.state.storage.delete(k);
    const atts = await this.state.storage.list({ prefix: 'att:' });
    for (const k of atts.keys()) await this.state.storage.delete(k);
    const attmeta = await this.state.storage.list({ prefix: 'attmeta:' });
    for (const k of attmeta.keys()) await this.state.storage.delete(k);
    const uploads = await this.state.storage.list<UploadRecord>({ prefix: 'upl:' });
    for (const [k, rec] of uploads.entries()) {
      await this.state.storage.delete(k);
      if (rec && rec.state !== 'posted') {
        this.quotaFireAndForget('release', rec.owner, rec.id, rec.size);
      }
    }
    const delme = await this.state.storage.list({ prefix: 'delme:' });
    for (const k of delme.keys()) await this.state.storage.delete(k);
    // Pending scheduled messages die with the history they belonged
    // to — a clear must not leave a message that posts afterwards.
    const sched = await this.state.storage.list({ prefix: 'sched:' });
    for (const k of sched.keys()) await this.state.storage.delete(k);
    return this.historyEpoch;
  }

  constructor(state: DurableObjectState, env: Record<string, unknown>) {
    this.state = state;
    this.env = env;

    const timeoutEnv = Number(env.INACTIVITY_TIMEOUT_MS);
    if (!isNaN(timeoutEnv) && timeoutEnv > 0) {
      this.inactivityTimeoutMs = timeoutEnv;
    }

    // Hibernation auto-response: the client's 25s heartbeat is the
    // exact bytes {"type":"ping"}; answer {"type":"pong"} without
    // waking the DO. Pong carries no expiresAt (static response) —
    // the client ignores a missing value and keeps the last deadline
    // from join/message frames; expiry is enforced by the alarm.
    try {
      const pair = typeof WebSocketRequestResponsePair !== 'undefined'
        ? new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}')
        : ({ request: '{"type":"ping"}', response: '{"type":"pong"}' } as unknown);
      this.state.setWebSocketAutoResponse?.(pair);
    } catch { /* older runtime: ping frames wake the DO as before */ }

    // Restore persistent metadata if available
    this.state.blockConcurrencyWhile(async () => {
      await ensureDataEpoch(this.state.storage);
      const stored = await this.state.storage.get<{
        roomCode: string;
        mode?: RoomMode;
        createdAt: number;
        lastActiveAt: number;
        allowedUsers?: string[];
        persistent?: boolean;
      }>('meta');

      if (stored) {
        this.roomCode = stored.roomCode;
        // Rooms created before dual-mode have no stored mode: they are private.
        this.mode = isRoomMode(stored.mode) ? stored.mode : 'private';
        this.createdAt = stored.createdAt;
        this.allowedUsers = stored.allowedUsers?.length ? stored.allowedUsers : null;
        this.persistent = stored.persistent === true || Boolean(this.allowedUsers);
        this.lastActiveAt = stored.lastActiveAt;
        this.lastPersistedAt = stored.lastActiveAt;

        // Activity updates are persisted throttled, but every activity moves
        // the alarm. Recover the true last-activity time from the alarm so a
        // restarted DO does not expire an active room early.
        const alarmAt = await this.state.storage.getAlarm().catch(() => null);
        // Persistent rooms: the alarm is a scheduled-message time
        // (v1.2.37), not an expiry — never derive activity from it.
        if (!this.persistent && alarmAt && alarmAt - this.inactivityTimeoutMs > this.lastActiveAt) {
          this.lastActiveAt = alarmAt - this.inactivityTimeoutMs;
        }
      }
      const epoch = await this.state.storage.get<number>('historyEpoch');
      this.historyEpoch = typeof epoch === 'number' && Number.isInteger(epoch) && epoch >= 0 ? epoch : 0;
      // Hibernation wake: rebuild sessions from socket attachments so
      // broadcast/evict/info/alarm see hibernated peers.
      if (this.isInitialized() && !this.isExpired()) this.ensureSessions();
    });
  }

  /**
   * HTTP Entry point for the Durable Object:
   * Handles:
   * - GET /ws (WebSocket upgrade)
   * - GET /info (Room metadata for join check)
   * - POST /init (Room initialization on creation)
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Belt-and-braces wake rebuild (constructor already ran it):
    // merge-only, so evict/info/init see hibernated peers.
    if (this.isInitialized() && !this.isExpired()) this.ensureSessions();

    if (url.pathname === '/init' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { roomCode?: string; mode?: unknown; allowedUsers?: unknown; persistent?: unknown };
      const requestedCode = body.roomCode || url.searchParams.get('code') || '';
      const allowedUsers = Array.isArray(body.allowedUsers)
        ? body.allowedUsers.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase()).slice(0, 10)
        : null;
      // Existing personal/saved room created before allowedUsers existed:
      // bind it now instead of leaving it open.
      if (this.isInitialized() && !this.isExpired() && (body.persistent === true || allowedUsers?.length) && (!this.allowedUsers || !this.persistent)) {
        if (allowedUsers?.length && this.allowedUsers) {
          const sameSet = [...this.allowedUsers].sort().join(':') === [...allowedUsers].sort().join(':');
          if (!sameSet) {
            return new Response(JSON.stringify({ error: 'Room bound to other users', conflict: true }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
        } else if (allowedUsers?.length && !this.allowedUsers) {
          // Adopting an unbound (legacy/squatted) room as a private
          // personal/saved chat: planted history and live anonymous
          // sessions must not carry into the private chat.
          await this.clearStoredHistory();
          this.allowedUsers = allowedUsers;
          if (isRoomMode(body.mode)) this.mode = body.mode;
          for (const [sWs, s] of [...this.sessions.entries()]) {
            if (!this.userAllowed(s.verifiedUsername || null)) {
              this.sessions.delete(sWs);
              try { sWs.close(4003, 'Unauthorized'); } catch { /* already gone */ }
            }
          }
        }
        this.persistent = true;
        await this.persistMeta();
        await this.armAlarm(); // keep any scheduled-message alarm
        return new Response(JSON.stringify({ success: true, bound: true }), { headers: { 'Content-Type': 'application/json' } });
      }

      // Already bound to a different pair (hash collision / wrong
      // bind): conflict, so personal/saved open fails instead of
      // handing out someone else's room as a plain re-open 409.
      if (this.isInitialized() && !this.isExpired() && allowedUsers?.length && this.allowedUsers
        && [...this.allowedUsers].sort().join(':') !== [...allowedUsers].sort().join(':')) {
        return new Response(JSON.stringify({ error: 'Room bound to other users', conflict: true }), { status: 409, headers: { 'Content-Type': 'application/json' } });
      }

      // A generated code can collide with a live room. Never overwrite that
      // room's mode/metadata or orphan its participants; the Worker retries
      // with a fresh code on 409.
      this.pruneStaleSessions();
      if (this.isInitialized() && !this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Room code already in use' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (this.sessions.size > 0) {
        return new Response(JSON.stringify({ error: 'Room code already in use' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Expired/new room must not inherit the previous room's history.
      await this.clearStoredHistory('reset');
      this.roomCode = requestedCode;
      this.allowedUsers = allowedUsers?.length ? allowedUsers : null;
      this.persistent = body.persistent === true || Boolean(this.allowedUsers);
      this.mode = isRoomMode(body.mode) ? body.mode : 'private';
      this.createdAt = Date.now();
      this.lastActiveAt = this.createdAt;
      this.lastPersistedAt = this.createdAt;

      await this.persistMeta();
      if (!this.persistent) await this.state.storage.setAlarm(this.lastActiveAt + this.inactivityTimeoutMs);
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Internal only (worker, after admin remove/ban): close the
    // removed user's live sockets now — membership checks alone
    // would let an already-connected socket keep posting. 4003 is
    // terminal on the client (no reconnect loop).
    if (url.pathname === '/evict' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { username?: unknown };
      const target = typeof body.username === 'string' ? body.username.toLowerCase() : '';
      let closed = 0;
      if (target) {
        for (const [ws, session] of [...this.sessions.entries()]) {
          if ((session.verifiedUsername || '').toLowerCase() === target) {
            this.sessions.delete(ws);
            this.broadcast({
              type: 'peer-left',
              participantId: session.participant.id,
              displayName: session.participant.displayName,
              participantCount: this.participantList().length,
              expiresAt: this.expiresAt(),
            });
            try { ws.close(4003, 'Removed from group'); } catch { /* already gone */ }
            closed += 1;
          }
        }
      }
      return new Response(JSON.stringify({ ok: true, closed }), { headers: { 'Content-Type': 'application/json' } });
    }

    if (url.pathname === '/allowed-users') {
      // Internal only: the worker calls this on the DO stub to find a
      // personal chat's peer for the block gate. It is deliberately not
      // in the public /api/rooms/:code/<action> allowlist.
      return new Response(JSON.stringify({ allowedUsers: this.allowedUsers || [] }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/info') {
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(
          JSON.stringify({ error: 'Room not found or expired' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }
      this.pruneStaleSessions();
      const maxParticipants = maxParticipantsForMode(this.mode);
      const info: RoomInfoResponse = {
        roomCode: this.roomCode,
        mode: this.mode,
        participantCount: this.participantList().length,
        maxParticipants,
        isFull: this.participantList().length >= maxParticipants,
        isExpired: false,
        createdAt: this.createdAt,
        expiresAt: this.expiresAt(),
      };
      return new Response(JSON.stringify(info), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/history') {
      // Stored history (owner decision 2026-12-15): auth + membership are
      // enforced by the worker (X-Username) and allowedUsers here.
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Room not found or expired' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      if (!this.userAllowed(request.headers.get('X-Username'))) {
        return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      // Optional cursor pagination: ?limit=50&before=<cursor>. Without
      // params the full (<=1000) history is returned, as before.
      const limitRaw = Number(url.searchParams.get('limit'));
      if (Number.isInteger(limitRaw) && limitRaw > 0) {
        const limit = Math.min(limitRaw, 500);
        const keyed = await this.readChatlogPage(limit, url.searchParams.get('before') || '');
        if (keyed) {
          const me = request.headers.get('X-Username') || '';
          this.stampDeliveredOnHistory(me, keyed.messages, url.searchParams.get('before') || '');
          const hidden = await this.hiddenForMe(me);
          const visible = (hidden.size
            ? keyed.messages.filter((m) => !hidden.has(String(m.messageId)))
            : keyed.messages).map((m) => this.stripEntry(m, me));
          return new Response(JSON.stringify({
            roomCode: this.roomCode, count: visible.length, messages: visible, historyEpoch: this.historyEpoch,
            hasMore: keyed.hasMore, nextCursor: keyed.nextCursor,
            members: await this.roomMembers(),
            readReceiptsOn: me ? await this.readReceiptsOn(me) : true,
          }), { headers: { 'Content-Type': 'application/json' } });
        }
      }
      const log = await this.readChatlog();
      this.stampDeliveredOnHistory(request.headers.get('X-Username') || '', log, url.searchParams.get('before') || '');
      // Never ship iv/ciphertext: the client renders plainText only, and
      // ciphertext entries could add megabytes to every room open.
      const hiddenFull = await this.hiddenForMe(request.headers.get('X-Username') || '');
      const meFull = request.headers.get('X-Username') || '';
      const stripped = log
        .filter((e) => !hiddenFull.has(String(e.messageId)))
        .map((e) => this.stripEntry(e, meFull));
      if (Number.isInteger(limitRaw) && limitRaw > 0) {
        const limit = Math.min(limitRaw, 500);
        const before = url.searchParams.get('before') || '';
        let end = stripped.length;
        if (before) {
          const idx = stripped.findIndex((e) => historyCursor(e) === before);
          // Unknown cursor (pruned): return the newest page rather than
          // an empty one, so the client never loses the thread.
          if (idx >= 0) end = idx;
        }
        const page = stripped.slice(Math.max(0, end - limit), end);
        const hasMore = end - page.length > 0;
        return new Response(JSON.stringify({
          roomCode: this.roomCode, count: page.length, messages: page, historyEpoch: this.historyEpoch,
          hasMore, nextCursor: hasMore && page.length ? historyCursor(page[0]) : null,
          members: await this.roomMembers(),
          readReceiptsOn: meFull ? await this.readReceiptsOn(meFull) : true,
        }), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ roomCode: this.roomCode, count: stripped.length, messages: stripped, historyEpoch: this.historyEpoch, members: await this.roomMembers(), readReceiptsOn: meFull ? await this.readReceiptsOn(meFull) : true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/receipts' && request.method === 'POST') {
      // Delivery/read receipts (v1.2.60): HTTP twin of the WS
      // stored-receipt frame, for clients whose socket is down.
      // Worker gate verified login + membership; allowedUsers here.
      if (!this.isInitialized() || this.isExpired() || !this.persistent) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(username)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const b = (await request.json().catch(() => ({}))) as { kind?: unknown; messageId?: unknown };
      if ((b.kind !== 'delivered' && b.kind !== 'read')
        || typeof b.messageId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(b.messageId)) {
        return new Response(JSON.stringify({ error: 'Invalid receipt' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (await this.personalBlockState(username) !== 'clear') {
        return new Response(JSON.stringify({ error: 'Chat unavailable' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      const result = await this.applyReceipts(username, b.kind, b.messageId);
      return new Response(JSON.stringify({ ok: result.status === 200, updated: result.updated }),
        { status: result.status, headers: { 'Content-Type': 'application/json' } });
    }

    if (url.pathname === '/search' && request.method === 'GET') {
      // Server-side full-history + attachment search (v1.2.68).
      // Cloud chats only: encrypted rooms keep local-only search and
      // say so. Spoiler-safe: matching and snippets run on
      // searchableText(), which strips spoiler content, so a hidden
      // word can neither match nor leak in a preview.
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Room not found or expired' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      if (!this.persistent) {
        return new Response(JSON.stringify({ error: 'Search in encrypted rooms stays on your device.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const me = request.headers.get('X-Username') || '';
      if (!this.userAllowed(me)) {
        return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      if (!q) {
        return new Response(JSON.stringify({ error: 'Type something to search for.' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const limitRaw = Number(url.searchParams.get('limit'));
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : 30;
      const needle = q.toLowerCase();
      const hidden = await this.hiddenForMe(me);
      const seen = new Set<string>();
      const results: Array<Record<string, unknown>> = [];
      let total = 0;
      const log = await this.readChatlog();
      for (let i = log.length - 1; i >= 0; i -= 1) {
        const e = log[i];
        const id = String(e.messageId ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (e.deleted === true || hidden.has(id)) continue;
        const visible = searchableText(
          typeof e.plainText === 'string' ? e.plainText : '',
          normalizeForwardedFrom(e.forwardedFrom) || undefined,
        );
        const atts = Array.isArray(e.attachments) && e.attachments.length
          ? e.attachments as Array<Record<string, unknown>>
          : (e.attachment && typeof e.attachment === 'object' ? [e.attachment as Record<string, unknown>] : []);
        const attNames = atts.map((a) => String(a.name || '')).filter(Boolean);
        const textHit = visible.toLowerCase().includes(needle);
        const attHit = attNames.find((n) => n.toLowerCase().includes(needle));
        if (!textHit && !attHit) continue;
        total += 1;
        if (results.length >= limit) continue;
        let snippet: string;
        if (textHit) {
          const idx = visible.toLowerCase().indexOf(needle);
          const start = Math.max(0, idx - 60);
          snippet = `${start > 0 ? '\u2026' : ''}${visible.slice(start, idx + needle.length + 80).trim()}${idx + needle.length + 80 < visible.length ? '\u2026' : ''}`;
        } else {
          snippet = `File: ${attHit}`;
        }
        results.push({
          messageId: id,
          senderName: typeof e.senderName === 'string' ? e.senderName : 'Unknown',
          timestamp: typeof e.timestamp === 'number' ? e.timestamp : 0,
          snippet,
          attachmentNames: attNames,
        });
      }
      return new Response(JSON.stringify({ results, total }), { headers: { 'Content-Type': 'application/json' } });
    }

    if (url.pathname === '/pinned' && request.method === 'GET') {
      // All pinned messages in the room (v1.2.22): the pinned bar used
      // to see only the loaded timeline page, so an older pin was
      // invisible until the user scrolled up to it. Same gates as
      // /history: worker membership + allowedUsers here; delete-for-me
      // tombstones and deleted messages never surface.
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Room not found or expired' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      if (!this.userAllowed(request.headers.get('X-Username'))) {
        return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      const hidden = await this.hiddenForMe(request.headers.get('X-Username') || '');
      const seen = new Set<string>();
      const pinned: Record<string, unknown>[] = [];
      for (const e of await this.readChatlog()) {
        const id = String(e.messageId ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (e.isPinned !== true || e.deleted === true || hidden.has(id)) continue;
        pinned.push(this.stripEntry(e, request.headers.get('X-Username') || ''));
      }
      pinned.sort((a, b) => Number(a.timestamp ?? 0) - Number(b.timestamp ?? 0));
      const capped = pinned.slice(-100);
      return new Response(JSON.stringify({ roomCode: this.roomCode, count: capped.length, messages: capped, historyEpoch: this.historyEpoch }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Server-scheduled messages (v1.2.37): create/list/cancel own
    // pending items in this stored chat. The worker gate has already
    // verified login + membership + canPost; allowedUsers is checked
    // again here, and membership is re-checked at fire time.
    if ((url.pathname === '/schedule' || url.pathname === '/scheduled' || url.pathname === '/schedule-cancel')) {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (!this.isInitialized() || this.isExpired()) return json({ error: 'Chat not open' }, 404);
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return json({ error: 'Login required' }, 401);
      if (!this.userAllowed(username)) return json({ error: 'Not a member of this chat' }, 403);
      if (url.pathname === '/scheduled' && request.method === 'GET') {
        const mine = (await this.listScheduled())
          .filter((i) => i.senderName.toLowerCase() === username.toLowerCase())
          .map((i) => ({ id: i.id, text: i.text, at: i.at }));
        return json({ scheduled: mine });
      }
      if (url.pathname === '/schedule-cancel' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as { id?: unknown };
        const id = typeof b.id === 'string' ? b.id : '';
        // Same queue as the fire-time claim (v1.2.45): cancel either
        // lands before the claim (message never posts) or after it
        // (item already claimed, honest 404) — never in between.
        return this.enqueueWrite(async () => {
          const item = (await this.listScheduled()).find((i) => i.id === id);
          // Only the owner can cancel; someone else's item reads as absent.
          if (!item || item.senderName.toLowerCase() !== username.toLowerCase()) return json({ error: 'Scheduled message not found' }, 404);
          await this.state.storage.delete(`sched:${id}`);
          await this.armAlarm();
          return json({ ok: true, id });
        });
      }
      if (url.pathname === '/schedule' && request.method === 'POST') {
        if (!this.persistent) {
          return json({ error: 'Server scheduling is only for stored chats', code: 'not-stored' }, 400);
        }
        const b = (await request.json().catch(() => ({}))) as { id?: unknown; text?: unknown; at?: unknown };
        const id = typeof b.id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.id) ? b.id : '';
        if (!id) return json({ error: 'Bad scheduled id' }, 400);
        const text = typeof b.text === 'string' ? b.text.trim() : '';
        if (!text) return json({ error: 'Text required' }, 400);
        if (text.length > 2000) return json({ error: 'Message too long (2000 characters max)' }, 413);
        if (hasTypedPollMarker(text) || hasTypedApprovalMarker(text) || hasTypedForwardMarker(text)) {
          return json({ error: 'That marker cannot be scheduled' }, 400);
        }
        const at = typeof b.at === 'number' && Number.isFinite(b.at) ? Math.floor(b.at) : NaN;
        const now = Date.now();
        if (!Number.isFinite(at) || at < now + 5_000) return json({ error: 'Pick a future time' }, 400);
        if (at > now + 31 * 24 * 60 * 60 * 1000) return json({ error: 'Schedule at most 31 days ahead' }, 400);
        // Check-then-put inside the write queue (v1.2.45): parallel
        // creates cannot pass the caps together or overwrite another
        // user's item by racing the same id.
        return this.enqueueWrite(async () => {
          const existing = await this.listScheduled();
          const dupe = existing.find((i) => i.id === id);
          if (dupe) {
            // Idempotent retry of the same create (same owner only).
            if (dupe.senderName.toLowerCase() !== username.toLowerCase()) return json({ error: 'Bad scheduled id' }, 400);
            return json({ ok: true, id, at: dupe.at, duplicate: true });
          }
          // An id already in this chat's history (same sender) would
          // dedupe-drop at fire time: the item would vanish silently
          // and the message never post. Refuse up front with 409 so
          // the client can mint a fresh id instead of losing the text.
          const index = await this.ensureMsgIndex();
          const meLower = username.toLowerCase();
          for (const dedupe of index.keys()) {
            const parts = dedupe.split(':');
            if (parts.length >= 3 && parts[0].toLowerCase() === meLower && parts.slice(2).join(':') === id) {
              return json({ error: 'That message id is already used in this chat', code: 'id-used' }, 409);
            }
          }
          if (existing.filter((i) => i.senderName.toLowerCase() === username.toLowerCase()).length >= 20) {
            return json({ error: 'Too many scheduled messages in this chat (20 max)' }, 429);
          }
          if (existing.length >= 100) return json({ error: 'Too many scheduled messages in this chat' }, 429);
          await this.state.storage.put(`sched:${id}`, { id, senderName: username, text, at, createdAt: now, attempts: 0 });
          await this.armAlarm();
          return json({ ok: true, id, at });
        });
      }
      return json({ error: 'Method not allowed' }, 405);
    }

    // Server-verified forward source (v1.2.38): the worker asks the
    // SOURCE room for the message instead of trusting the client's
    // claimed text/origin. Only a member can read it, deleted/hidden/
    // cleared/ciphertext-only entries never forward, and the origin is
    // derived here from the stored entry (re-forward keeps the first
    // sender). Internal only: reachable solely through the worker's
    // /api/forward, which sets X-Username from the verified session.
    if (url.pathname === '/forward-source' && request.method === 'POST') {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (!this.isInitialized() || this.isExpired()) return json({ error: 'Chat not open' }, 404);
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return json({ error: 'Login required' }, 401);
      if (!this.userAllowed(username)) return json({ error: 'Not a member of this chat' }, 403);
      const b = (await request.json().catch(() => ({}))) as { messageId?: unknown };
      const messageId = typeof b.messageId === 'string' ? b.messageId : '';
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(messageId)) return json({ error: 'Bad message id' }, 400);
      const hidden = await this.hiddenForMe(username);
      if (hidden.has(messageId)) return json({ error: 'Message not found' }, 404);
      const entry = (await this.readChatlog()).find((e) => String(e.messageId) === messageId);
      if (!entry || entry.deleted === true || this.epochOf(entry) < this.historyEpoch) {
        return json({ error: 'Message not found' }, 404);
      }
      const plain = typeof entry.plainText === 'string' ? entry.plainText : '';
      if (!plain.trim()) return json({ error: 'Only text messages can be forwarded right now.' }, 400);
      const senderName = typeof entry.senderName === 'string' ? entry.senderName : '';
      const fwd = buildForward(senderName, plain, normalizeForwardedFrom(entry.forwardedFrom));
      if (!fwd) return json({ error: 'This message cannot be forwarded as text.' }, 400);
      return json({ text: fwd.body, forwardedFrom: fwd.forwardedFrom });
    }

    if (url.pathname === '/post' && request.method === 'POST') {
      const postEpoch = this.historyEpoch; // capture before chunk writes
      // Stored post for channels / Saved Messages (Phase 2): owner posts and
      // subscriber comments work with nobody else online. Text is stored
      // word-to-word in chatlog (same as group plainText) and broadcast live.
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const senderName = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!senderName) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(senderName)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const b = (await request.json().catch(() => ({}))) as { messageId?: unknown; text?: unknown; attachment?: unknown; attachments?: unknown; isVoiceNote?: unknown; voiceDurationSec?: unknown; forwardedFrom?: unknown; isViewOnce?: unknown; replyToId?: unknown };
      // Stored chats keep media in history, so view-once cannot be
      // honoured here. Reject loudly: silently storing a permanent
      // copy of a photo the sender marked view-once is a privacy lie.
      if (b.isViewOnce === true) {
        return new Response(JSON.stringify({ error: 'View once is not available in stored chats' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const rawText = typeof b.text === 'string' ? b.text.trim() : '';
      if (rawText.length > 2000) return new Response(JSON.stringify({ error: 'Message too long (2000 characters max)' }), { status: 413, headers: { 'Content-Type': 'application/json' } });
      const text = rawText;
      // Marker spoofing: [[POLL:id]] is created only by the server
      // (/poll below); a user-typed one would render as a fake poll
      // card. Anchored + case-sensitive to match the renderer exactly,
      // so discussing the marker mid-text stays allowed.
      if (hasTypedPollMarker(text)) {
        return new Response(JSON.stringify({ error: 'Polls are created with the poll button' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (hasTypedApprovalMarker(text)) {
        return new Response(JSON.stringify({ error: 'Approval cards are created with the approval button' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      // Structured forward origin: the only way a new message gets a
      // "Forwarded from" label. A typed [[FWD:name]] prefix is rejected
      // like the poll marker, so plain text cannot spoof attribution.
      // Since v1.2.38 the origin itself is server-verified too: a
      // forwardedFrom claim is accepted only with the worker's
      // X-Forward-Verified header, which the worker sets solely after
      // reading the source message from its own room DO (/api/forward).
      // Client requests never carry that header — the worker builds a
      // fresh internal request — so a direct API claim is rejected.
      if (hasTypedForwardMarker(text)) {
        return new Response(JSON.stringify({ error: 'Forwarded messages are created with the forward button' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      let forwardedFrom: string | null = null;
      if (b.forwardedFrom !== undefined && b.forwardedFrom !== null) {
        if (request.headers.get('X-Forward-Verified') !== '1') {
          return new Response(JSON.stringify({ error: 'Forwarded messages are created with the forward button' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        forwardedFrom = sanitizeForwardedFrom(b.forwardedFrom);
        if (!forwardedFrom) {
          return new Response(JSON.stringify({ error: 'Invalid forwardedFrom' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
      }
      // Cloud storage: file/voice/photo stored server-side in chunks so it
      // delivers with nobody online (Telegram cloud model). One message
      // may carry a bundle (attachments[], v1.2.64 UI; server accepts
      // it from v1.2.63): each item is either a legacy inline dataUrl
      // (<=3 MB) or a completed chunked upload named by uploadId.
      type AttItem =
        | { kind: 'legacy'; dataUrl: string; checked: { name: string; size: number; type: string } }
        | { kind: 'upload'; uploadId: string };
      const rawAtts: unknown[] = Array.isArray(b.attachments) ? b.attachments.slice(0, 11)
        : (b.attachment ? [b.attachment] : []);
      if (rawAtts.length > 10) {
        return new Response(JSON.stringify({ error: 'At most 10 files per message' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const attItems: AttItem[] = [];
      for (const raw of rawAtts) {
        const att = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : null;
        if (!att) return new Response(JSON.stringify({ error: 'Bad attachment' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        if (typeof att.uploadId === 'string' && att.uploadId) {
          if (!/^[A-Za-z0-9_-]{8,80}$/.test(att.uploadId)) {
            return new Response(JSON.stringify({ error: 'Bad upload id' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
          }
          if (attItems.some((i) => i.kind === 'upload' && i.uploadId === att.uploadId)) {
            return new Response(JSON.stringify({ error: 'Same file twice in one message' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
          }
          attItems.push({ kind: 'upload', uploadId: att.uploadId });
          continue;
        }
        // Attachment present but invalid = hard 400/413, never silently
        // store text-only or an unchecked payload (direct-API bypass).
        const v = validateStoredAttachment(att);
        if (!v.ok) return new Response(JSON.stringify({ error: v.error }), { status: v.status, headers: { 'Content-Type': 'application/json' } });
        attItems.push({ kind: 'legacy', dataUrl: String(att.dataUrl), checked: v });
      }
      // Reply quote (v1.2.56): client names only the source message
      // in THIS room; sender/snippet are derived server-side from
      // the stored entry (forward anti-spoof pattern), so a quote
      // cannot be faked. Before, stored posts dropped replyTo
      // entirely — only the sender's optimistic bubble showed it.
      // Unknown/deleted source = post without a quote, never a
      // failed send for a message deleted a second ago.
      let replyTo: { id: string; messageId: string; senderName: string; snippet: string; isFile: boolean; fileName?: string } | null = null;
      if (b.replyToId !== undefined && b.replyToId !== null && b.replyToId !== '') {
        if (typeof b.replyToId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(b.replyToId)) {
          return new Response(JSON.stringify({ error: 'Invalid reply target' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        const src = (await this.readChatlog()).find((e) => String(e.messageId) === b.replyToId && e.deleted !== true && this.epochOf(e) >= this.historyEpoch);
        if (src) {
          const srcAtt = (src.attachment && typeof src.attachment === 'object') ? src.attachment as { name?: unknown } : null;
          const fileName = srcAtt && typeof srcAtt.name === 'string' ? srcAtt.name.slice(0, 180) : undefined;
          replyTo = {
            id: b.replyToId, messageId: b.replyToId,
            senderName: (typeof src.senderName === 'string' && src.senderName ? src.senderName : 'Unknown').slice(0, 60),
            snippet: replySnippet(typeof src.plainText === 'string' ? src.plainText : '', normalizeForwardedFrom(src.forwardedFrom)) || (fileName ? `[File] ${fileName}` : '[Media]'),
            isFile: Boolean(srcAtt), fileName,
          };
        }
      }
      if (!text && !attItems.length) {
        return new Response(JSON.stringify({ error: 'Text or file required' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      // Adopt a well-formed client messageId as the stored id: the
      // sender's optimistic timeline entry already carries it, so the
      // broadcast echo dedupes instead of duplicating, and a retried
      // post is idempotent. Dedupe keys include the verified sender,
      // so one user cannot squat another's ids. Ordering still uses
      // the server timestamp below, never client time.
      const clientId = typeof b.messageId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.messageId) ? b.messageId : null;
      const messageId = clientId || `post-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      const timestamp = Date.now();
      if (clientId) {
        // Retry of an already-stored post: answer success without
        // re-storing attachment chunks or re-broadcasting.
        if (await this.hasStoredMessage(`${senderName}::${messageId}`)) {
          return new Response(JSON.stringify({ ok: true, messageId, duplicate: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }
      await this.touchActivity();
      type AttMeta = { name: string; size: number; type: string; ref: string; chunks: number;
        binary?: boolean; uploadId?: string; poster?: string; durationSec?: number; sha256?: string };
      const attachmentsMeta: AttMeta[] = [];
      const claimedUploads: string[] = [];
      const legacyQuotaIds: Array<{ id: string; size: number }> = [];
      const rollbackAtts = async () => {
        for (const meta of attachmentsMeta) {
          if (meta.binary) continue; // upload chunks stay for the retry
          await this.deleteAttachmentData(meta).catch(() => {});
        }
        for (const id of claimedUploads) {
          await this.enqueueWrite(async () => {
            const rec = await this.state.storage.get<UploadRecord>(`upl:${id}`);
            if (rec && rec.state === 'posted') {
              rec.state = 'ready';
              rec.expiresAt = Date.now() + UPLOAD_READY_TTL_MS;
              await this.state.storage.put(`upl:${id}`, rec);
            }
          }).catch(() => {});
        }
        for (const q of legacyQuotaIds) this.quotaFireAndForget('release', senderName, q.id, q.size);
      };
      for (const [idx, item] of attItems.entries()) {
        if (item.kind === 'upload') {
          // Claim inside the write queue: two posts racing one
          // uploadId cannot both consume it.
          const claim = await this.enqueueWrite(async (): Promise<{ meta?: AttMeta; status?: number; error?: string }> => {
            const rec = await this.state.storage.get<UploadRecord>(`upl:${item.uploadId}`);
            if (!rec) return { status: 404, error: 'Upload not found \u2014 send the file again' };
            if (rec.owner !== senderName.toLowerCase()) return { status: 403, error: 'Not your upload' };
            if (rec.state === 'posted') return { status: 409, error: 'This file was already sent' };
            if (rec.state !== 'ready') return { status: 409, error: 'Upload not finished yet' };
            rec.state = 'posted';
            await this.state.storage.put(`upl:${item.uploadId}`, rec);
            return { meta: {
              name: rec.name, size: rec.size, type: rec.type, ref: rec.ref,
              chunks: rec.chunks, binary: true, uploadId: rec.id,
              poster: rec.poster, durationSec: rec.durationSec, sha256: rec.sha256,
            } };
          });
          if (!claim.meta) {
            await rollbackAtts();
            return new Response(JSON.stringify({ error: claim.error || 'Upload failed' }), { status: claim.status || 400, headers: { 'Content-Type': 'application/json' } });
          }
          claimedUploads.push(item.uploadId);
          attachmentsMeta.push(claim.meta);
          continue;
        }
        // Legacy inline file: quota reserve first (same ledger as
        // chunked uploads, keyed by message so a retry dedupes).
        const quotaId = `legacy:${this.roomCode}:${messageId}:${idx}`;
        let quota: { status: number; error?: string } | null;
        try { quota = await this.quotaCall('reserve', senderName, quotaId, item.checked.size); }
        catch (err) {
          console.error(JSON.stringify({ level: 'error', event: 'quota_reserve_failed', error: String(err) }));
          await rollbackAtts();
          return new Response(JSON.stringify({ error: 'Could not store attachment. Retry.' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        }
        if (quota && quota.status !== 200) {
          await rollbackAtts();
          return new Response(JSON.stringify({ error: quota.error || 'Upload not allowed' }), { status: quota.status, headers: { 'Content-Type': 'application/json' } });
        }
        legacyQuotaIds.push({ id: quotaId, size: item.checked.size });
        const ref = `att-${timestamp}-${crypto.randomUUID().slice(0, 12)}`;
        const CHUNK = 400_000;
        const chunks = Math.ceil(item.dataUrl.length / CHUNK);
        try {
          for (let i = 0; i < chunks; i += 1) {
            await this.state.storage.put(`att:${ref}:${i}`, item.dataUrl.slice(i * CHUNK, (i + 1) * CHUNK));
          }
        } catch (err) {
          for (let i = 0; i < chunks; i += 1) await this.state.storage.delete(`att:${ref}:${i}`).catch(() => {});
          console.error(JSON.stringify({ level: 'error', event: 'attachment_store_failed', error: String(err) }));
          await rollbackAtts();
          return new Response(JSON.stringify({ error: 'Could not store attachment. Retry.' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
        }
        attachmentsMeta.push({
          name: item.checked.name, size: item.checked.size,
          type: item.checked.type, ref, chunks, uploadId: quotaId,
        });
      }
      const attachmentMeta: AttMeta | null = attachmentsMeta[0] || null;
      let stored = true;
      try {
        stored = await this.appendChatlog({
          messageId, clientMessageId: typeof b.messageId === 'string' ? b.messageId.slice(0, 80) : null,
          senderId: senderName, senderName, recipientId: null, iv: null, ciphertext: null,
          plainText: text, timestamp, storedAt: timestamp,
          // Always stamped (string|null) on new entries: absence of the
          // key is exactly how clients recognize legacy prefix entries.
          forwardedFrom,
          replyTo,
          attachment: attachmentMeta,
          ...(attachmentsMeta.length > 1 ? { attachments: attachmentsMeta } : {}),
          isVoiceNote: b.isVoiceNote === true,
          voiceDurationSec: typeof b.voiceDurationSec === 'number' && Number.isFinite(b.voiceDurationSec) ? Math.min(3600, Math.max(0, b.voiceDurationSec)) : undefined,
        }, postEpoch);
      } catch (err) {
        console.error(JSON.stringify({ level: 'error', event: 'chatlog_store_failed', error: String(err) }));
        await rollbackAtts();
        return new Response(JSON.stringify({ error: 'Could not store message. Retry.' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      if (!stored) {
        // Concurrent retry won the append (or a clear dropped this
        // epoch): do not leak chunks, and uploads return to ready so
        // the sender can repost them instead of re-uploading.
        await rollbackAtts();
        return new Response(JSON.stringify({ ok: true, messageId, duplicate: true }), { headers: { 'Content-Type': 'application/json' } });
      }
      // Posted: upload records die, quota reservations commit.
      for (const id of claimedUploads) {
        await this.state.storage.delete(`upl:${id}`).catch(() => {});
        const meta = attachmentsMeta.find((m) => m.uploadId === id);
        this.quotaFireAndForget('commit', senderName, id, meta?.size || 0);
      }
      for (const q of legacyQuotaIds) this.quotaFireAndForget('commit', senderName, q.id, q.size);
      // Reply-implies-read (v1.2.64): posting proves the sender
      // received + read earlier messages; stamp them (privacy rules
      // inside applyReceipts still apply) so ticks tell the truth
      // even when a receipt frame was lost. Fire-and-forget.
      if (this.persistent && this.lastPostSender !== senderName.toLowerCase()
        && !(this.allowedUsers && this.allowedUsers.length < 2)) {
        // Only a sender change can imply new reads; repeat posts by
        // the same person would re-scan for nothing.
        void this.applyReceipts(senderName, 'read', '', timestamp).catch((err) => {
          console.error(JSON.stringify({ level: 'error', event: 'implied_receipt_failed', error: String(err) }));
        });
      }
      this.lastPostSender = senderName.toLowerCase();
      this.broadcast({ type: 'stored-message', messageId, senderId: senderName, senderName, text, timestamp, forwardedFrom, replyTo, attachment: attachmentMeta, ...(attachmentsMeta.length > 1 ? { attachments: attachmentsMeta } : {}), isVoiceNote: b.isVoiceNote === true, voiceDurationSec: typeof b.voiceDurationSec === 'number' && Number.isFinite(b.voiceDurationSec) ? Math.min(3600, Math.max(0, b.voiceDurationSec)) : undefined, expiresAt: this.expiresAt(), historyEpoch: postEpoch });
      await this.emitBotEvent('message.created', {
        message: {
          id: messageId, sender: senderName, text, timestamp, forwardedFrom, replyTo,
          attachment: attachmentMeta
            ? { name: attachmentMeta.name, size: attachmentMeta.size, type: attachmentMeta.type } : null,
          isVoiceNote: b.isVoiceNote === true,
        },
      }, messageId);
      return new Response(JSON.stringify({ ok: true, messageId, timestamp, attachment: attachmentMeta, ...(attachmentsMeta.length > 1 ? { attachments: attachmentsMeta } : {}), historyEpoch: postEpoch, forwardedFrom, replyTo }), { headers: { 'Content-Type': 'application/json' } });
    }


    if ((url.pathname === '/delete-message' || url.pathname === '/edit-message') && request.method === 'POST') {
      // Stored delete-for-everyone / edit (Telegram cloud model): the
      // chatlog entry itself changes, so the change survives reload and
      // reaches members who were offline. Live sockets get a broadcast.
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(username)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const b = (await request.json().catch(() => ({}))) as { messageId?: unknown; text?: unknown };
      const messageId = typeof b.messageId === 'string' ? b.messageId.slice(0, 120) : '';
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(messageId)) {
        return new Response(JSON.stringify({ error: 'Bad message id' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const action = url.pathname === '/delete-message' ? 'delete' as const : 'edit' as const;
      const newText = typeof b.text === 'string' ? b.text.trim() : '';
      if (action === 'edit' && newText.length > 2000) return new Response(JSON.stringify({ error: 'Message too long (2000 characters max)' }), { status: 413, headers: { 'Content-Type': 'application/json' } });
      if (action === 'edit' && hasTypedPollMarker(newText)) {
        return new Response(JSON.stringify({ error: 'Polls are created with the poll button' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (action === 'edit' && hasTypedApprovalMarker(newText)) {
        return new Response(JSON.stringify({ error: 'Approval cards are created with the approval button' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (action === 'edit' && hasTypedForwardMarker(newText)) {
        return new Response(JSON.stringify({ error: 'Forwarded messages are created with the forward button' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (action === 'edit' && !newText) {
        return new Response(JSON.stringify({ error: 'Text required' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const result = await this.mutateStoredMessage(username, messageId, action, newText);
      if (result.status !== 200) {
        return new Response(JSON.stringify({ error: result.error || 'Could not update message' }), { status: result.status, headers: { 'Content-Type': 'application/json' } });
      }
      await this.touchActivity();
      this.broadcast({
        type: 'stored-message-update', messageId, senderName: username,
        ...(action === 'delete' ? { deleted: true } : { text: newText, isEdited: true }),
        forwardedFrom: result.forwardedFrom ?? null,
        expiresAt: this.expiresAt(),
      });
      await this.emitBotEvent(
        action === 'delete' ? 'message.deleted' : 'message.edited',
        { messageId, sender: username, ...(action === 'edit' ? { text: newText } : {}) },
        action === 'delete' ? messageId : `${messageId}:${newText.slice(0, 120)}`,
      );
      return new Response(JSON.stringify({ ok: true, messageId }), { headers: { 'Content-Type': 'application/json' } });
    }

    if ((url.pathname === '/pin' || url.pathname === '/react' || url.pathname === '/delete-for-me') && request.method === 'POST') {
      // Stored pin/reaction/delete-for-me (v1.2.16): persisted on the
      // chatlog entry / per-user tombstone, broadcast live. Membership
      // is enforced by the worker gate + allowedUsers here; channel
      // pin owner-only is enforced in the worker (kind known there).
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(username)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const b = (await request.json().catch(() => ({}))) as { messageId?: unknown; isPinned?: unknown; emoji?: unknown; action?: unknown };
      const messageId = typeof b.messageId === 'string' ? b.messageId.slice(0, 120) : '';
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(messageId)) {
        return new Response(JSON.stringify({ error: 'Bad message id' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.pathname === '/delete-for-me') {
        await this.enqueueWrite(async () => {
          const prefix = `delme:${username.toLowerCase()}:`;
          await this.state.storage.put(`${prefix}${messageId}`, Date.now());
          const keys = await this.state.storage.list({ prefix });
          if (keys.size > 1000) {
            const sorted = [...keys.entries()].sort((a, c) => Number(a[1]) - Number(c[1]));
            await this.state.storage.delete(sorted.slice(0, keys.size - 1000).map(([k]) => k));
          }
        });
        return new Response(JSON.stringify({ ok: true, messageId }), { headers: { 'Content-Type': 'application/json' } });
      }
      let apply: (e: Record<string, unknown>) => boolean;
      if (url.pathname === '/pin') {
        if (typeof b.isPinned !== 'boolean') {
          return new Response(JSON.stringify({ error: 'isPinned required' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        const want = b.isPinned;
        apply = (e) => {
          if ((e.isPinned === true) === want) return false;
          e.isPinned = want;
          if (want) { e.pinnedBy = username; e.pinnedAt = Date.now(); }
          else { delete e.pinnedBy; delete e.pinnedAt; }
          return true;
        };
      } else {
        const REACTION_EMOJIS = ['\u2764\uFE0F', '\u{1F44D}', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F525}'];
        const emoji = typeof b.emoji === 'string' ? b.emoji : '';
        if (!REACTION_EMOJIS.includes(emoji) || (b.action !== 'add' && b.action !== 'remove')) {
          return new Response(JSON.stringify({ error: 'Bad reaction' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        const me = username.toLowerCase();
        const add = b.action === 'add';
        apply = (e) => {
          const cur = (e.reactions && typeof e.reactions === 'object' && !Array.isArray(e.reactions))
            ? e.reactions as Record<string, unknown> : {};
          const next: Record<string, string[]> = {};
          let total = 0;
          for (const [k, ids] of Object.entries(cur)) {
            if (!REACTION_EMOJIS.includes(k) || !Array.isArray(ids)) continue;
            const kept = ids.filter((id): id is string => typeof id === 'string' && id.toLowerCase() !== me).slice(0, 1000);
            if (kept.length) { next[k] = kept; total += kept.length; }
          }
          if (add) {
            if (total >= 1000) return false;
            next[emoji] = [...(next[emoji] || []), me];
          }
          if (JSON.stringify(cur) === JSON.stringify(next)) return false;
          e.reactions = next;
          return true;
        };
      }
      const result = await this.mutateStoredMeta(username, messageId, apply, url.pathname === '/pin' && b.isPinned === true);
      if (result.status !== 200) {
        return new Response(JSON.stringify({ error: result.error || 'Could not update message' }), { status: result.status, headers: { 'Content-Type': 'application/json' } });
      }
      if (result.changed) {
        await this.touchActivity();
        this.broadcast({
          type: 'stored-message-meta', messageId, senderName: username,
          isPinned: result.isPinned, reactions: result.reactions,
          expiresAt: this.expiresAt(),
        });
      }
      return new Response(JSON.stringify({ ok: true, messageId, isPinned: result.isPinned, reactions: result.reactions }), { headers: { 'Content-Type': 'application/json' } });
    }

    if (url.pathname === '/clear-history' && request.method === 'POST') {
      // Clear chat history / Delete chat (Telegram pattern): worker
      // gates group/channel to admin/owner; personal/saved rooms are
      // gated by allowedUsers here. History + attachments die for all.
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(username)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const epoch = await this.enqueueWrite(async () => this.clearStoredHistory('bump'));
      await this.touchActivity();
      await this.armAlarm(); // scheduled items were wiped with history
      this.broadcast({ type: 'history-cleared', senderName: username, expiresAt: this.expiresAt(), historyEpoch: epoch });
      return new Response(JSON.stringify({ ok: true, historyEpoch: epoch }), { headers: { 'Content-Type': 'application/json' } });
    }

    // Chunked/resumable uploads (v1.2.63, cloud chats only): init
    // reserves account quota and returns which chunks the server
    // already has, so a dropped network resumes instead of restarting
    // from zero. Chunks are 1 MiB binary values (DO value cap 2 MB);
    // complete verifies every chunk hash + the file signature, then
    // /post consumes the uploadId. Encrypted code rooms never see
    // this: their files stay end-to-end encrypted at the 3 MB limit.
    if (url.pathname.startsWith('/upload-')) {
      const jsonRes = (body: Record<string, unknown>, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (!this.isInitialized() || this.isExpired()) return jsonRes({ error: 'Chat not open' }, 404);
      if (!this.persistent) {
        return jsonRes({ error: 'Big files need a cloud chat (personal, group, channel or Saved). Encrypted code rooms keep the 3 MB limit so files stay end-to-end encrypted.' }, 400);
      }
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return jsonRes({ error: 'Login required' }, 401);
      if (!this.userAllowed(username)) return jsonRes({ error: 'Not a member of this chat' }, 403);
      const me = username.toLowerCase();

      if (url.pathname === '/upload-init' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as {
          uploadId?: unknown; name?: unknown; size?: unknown; type?: unknown;
          headBase64?: unknown; poster?: unknown; durationSec?: unknown;
        };
        const uploadId = typeof b.uploadId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.uploadId) ? b.uploadId : '';
        const size = typeof b.size === 'number' && Number.isFinite(b.size) ? Math.floor(b.size) : 0;
        const name = (typeof b.name === 'string' ? b.name : 'file')
          .replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 180) || 'file';
        const declared = typeof b.type === 'string' ? b.type.toLowerCase().slice(0, 80) : '';
        if (!uploadId) return jsonRes({ error: 'Bad upload id' }, 400);
        if (size <= 0) return jsonRes({ error: `"${name}" is empty (0 bytes), so there is nothing to send.` }, 400);
        const limit = maxStoredBytes(name, declared);
        if (size > limit) return jsonRes({ error: overLimitError(name, size, limit) }, 413);
        // Signature check up front on the real first bytes: a renamed
        // executable is refused before 50 MB travels, not after.
        let head: Uint8Array;
        try {
          const bin = atob(typeof b.headBase64 === 'string' ? b.headBase64.slice(0, 8192) : '');
          head = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        } catch { return jsonRes({ error: 'Upload head is not valid base64' }, 400); }
        const verdict = validateFileType(name, declared, head);
        if (!verdict.ok) return jsonRes({ error: verdict.error }, 400);
        const poster = typeof b.poster === 'string' && b.poster.length <= 160_000
          && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.poster) ? b.poster : undefined;
        const durationSec = typeof b.durationSec === 'number' && Number.isFinite(b.durationSec)
          ? Math.min(86_400, Math.max(0, Math.round(b.durationSec))) : undefined;
        const existing = await this.state.storage.get<UploadRecord>(`upl:${uploadId}`);
        if (existing) {
          if (existing.owner !== me) return jsonRes({ error: 'Upload id already used' }, 409);
          if (existing.size !== size || existing.name !== name) {
            return jsonRes({ error: 'Upload id already used for a different file' }, 409);
          }
          if (existing.state === 'posted') return jsonRes({ error: 'This file was already sent' }, 409);
          // Resume: refresh poster/duration + expiry, report chunks held.
          existing.poster = poster ?? existing.poster;
          existing.durationSec = durationSec ?? existing.durationSec;
          existing.expiresAt = Date.now() + (existing.state === 'ready' ? UPLOAD_READY_TTL_MS : UPLOAD_TTL_MS);
          await this.state.storage.put(`upl:${uploadId}`, existing);
          await this.armAlarm();
          return jsonRes({
            ok: true, uploadId, ref: existing.ref, chunkSize: existing.chunkSize,
            chunks: existing.chunks, received: existing.received,
            receivedBytes: receivedBytes(existing), state: existing.state, resumed: true,
          });
        }
        let quota: { status: number; error?: string } | null;
        try { quota = await this.quotaCall('reserve', me, uploadId, size); }
        catch (err) {
          console.error(JSON.stringify({ level: 'error', event: 'quota_reserve_failed', error: String(err) }));
          return jsonRes({ error: 'Could not start the upload. Retry.' }, 503);
        }
        if (quota && quota.status !== 200) {
          return jsonRes({ error: quota.error || 'Upload not allowed' }, quota.status);
        }
        const chunks = chunkCount(size);
        const rec: UploadRecord = {
          id: uploadId,
          ref: `att-${Date.now()}-${crypto.randomUUID().slice(0, 12)}`,
          owner: me, name, size, type: verdict.mime,
          chunkSize: UPLOAD_CHUNK_BYTES, chunks,
          received: Array.from({ length: chunks }, () => false),
          chunkHashes: Array.from({ length: chunks }, () => null),
          state: 'open', poster, durationSec,
          createdAt: Date.now(), expiresAt: Date.now() + UPLOAD_TTL_MS,
        };
        await this.state.storage.put(`upl:${uploadId}`, rec);
        await this.armAlarm();
        return jsonRes({
          ok: true, uploadId, ref: rec.ref, chunkSize: rec.chunkSize,
          chunks, received: rec.received, receivedBytes: 0, state: 'open',
        });
      }

      if (url.pathname === '/upload-chunk' && request.method === 'POST') {
        const uploadId = url.searchParams.get('uploadId') || '';
        const index = Number(url.searchParams.get('index'));
        if (!/^[A-Za-z0-9_-]{8,80}$/.test(uploadId) || !Number.isInteger(index) || index < 0) {
          return jsonRes({ error: 'Bad chunk address' }, 400);
        }
        const rec = await this.state.storage.get<UploadRecord>(`upl:${uploadId}`);
        if (!rec) return jsonRes({ error: 'Upload not found \\u2014 start it again' }, 404);
        if (rec.owner !== me) return jsonRes({ error: 'Not your upload' }, 403);
        if (rec.state !== 'open') return jsonRes({ error: 'Upload already completed' }, 409);
        if (index >= rec.chunks) return jsonRes({ error: 'Chunk index out of range' }, 400);
        if (!this.chunkLimiter.check(me).allowed) {
          return jsonRes({ error: 'Uploading too fast \\u2014 wait a moment and retry.' }, 429);
        }
        const body = await request.arrayBuffer().catch(() => null);
        if (!body) return jsonRes({ error: 'Chunk body missing' }, 400);
        const expected = expectedChunkBytes(rec.size, index, rec.chunkSize);
        if (body.byteLength !== expected) {
          return jsonRes({ error: `Chunk ${index} is ${body.byteLength} bytes, expected ${expected}` }, 400);
        }
        const hash = await sha256Hex(body);
        const claimed = (request.headers.get('X-Chunk-Sha256') || '').toLowerCase();
        if (claimed && claimed !== hash) {
          return jsonRes({ error: 'Chunk checksum mismatch \\u2014 resend this chunk' }, 400);
        }
        await this.state.storage.put(`att:${rec.ref}:${index}`, body);
        const updated = await this.enqueueWrite(async () => {
          const fresh = await this.state.storage.get<UploadRecord>(`upl:${uploadId}`);
          if (!fresh || fresh.state !== 'open') return null;
          fresh.received[index] = true;
          fresh.chunkHashes[index] = hash;
          fresh.expiresAt = Date.now() + UPLOAD_TTL_MS;
          await this.state.storage.put(`upl:${uploadId}`, fresh);
          return fresh;
        });
        if (!updated) return jsonRes({ error: 'Upload already completed' }, 409);
        return jsonRes({
          ok: true, index, receivedBytes: receivedBytes(updated),
          receivedCount: updated.received.filter(Boolean).length, chunks: updated.chunks,
        });
      }

      if (url.pathname === '/upload-status' && request.method === 'GET') {
        const uploadId = url.searchParams.get('uploadId') || '';
        const rec = /^[A-Za-z0-9_-]{8,80}$/.test(uploadId)
          ? await this.state.storage.get<UploadRecord>(`upl:${uploadId}`) : null;
        if (!rec) return jsonRes({ error: 'Upload not found' }, 404);
        if (rec.owner !== me) return jsonRes({ error: 'Not your upload' }, 403);
        return jsonRes({
          ok: true, uploadId, state: rec.state, chunks: rec.chunks,
          received: rec.received, receivedBytes: receivedBytes(rec), size: rec.size,
        });
      }

      if (url.pathname === '/upload-complete' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as { uploadId?: unknown; sha256?: unknown };
        const uploadId = typeof b.uploadId === 'string' ? b.uploadId : '';
        const result = await this.enqueueWrite(async (): Promise<{ status: number; body: Record<string, unknown> }> => {
          const rec = /^[A-Za-z0-9_-]{8,80}$/.test(uploadId)
            ? await this.state.storage.get<UploadRecord>(`upl:${uploadId}`) : null;
          if (!rec) return { status: 404, body: { error: 'Upload not found \\u2014 start it again' } };
          if (rec.owner !== me) return { status: 403, body: { error: 'Not your upload' } };
          if (rec.state === 'posted') return { status: 409, body: { error: 'This file was already sent' } };
          const missing = rec.received.map((got, i) => (got ? -1 : i)).filter((i) => i >= 0);
          if (missing.length) {
            return { status: 409, body: { error: 'Upload incomplete', missing: missing.slice(0, 100), received: rec.received } };
          }
          // Re-verify signature on the stored first chunk (init saw a
          // client-supplied head; the stored bytes are the truth).
          const first = await this.state.storage.get<ArrayBuffer>(`att:${rec.ref}:0`);
          if (!first) return { status: 409, body: { error: 'Upload incomplete', missing: [0] } };
          const verdict = validateFileType(rec.name, rec.type, new Uint8Array(first).subarray(0, 4096));
          if (!verdict.ok) return { status: 400, body: { error: verdict.error } };
          const manifest = await manifestHash(rec.chunkHashes.map((h) => h || ''));
          const claimed = typeof b.sha256 === 'string' ? b.sha256.toLowerCase() : '';
          if (claimed && claimed !== manifest) {
            return { status: 400, body: { error: 'File checksum mismatch \\u2014 the upload was corrupted, send it again' } };
          }
          rec.state = 'ready';
          rec.sha256 = manifest;
          rec.type = verdict.mime;
          rec.expiresAt = Date.now() + UPLOAD_READY_TTL_MS;
          await this.state.storage.put(`upl:${uploadId}`, rec);
          await this.state.storage.put(`attmeta:${rec.ref}`, {
            name: rec.name, size: rec.size, type: rec.type, ref: rec.ref,
            chunks: rec.chunks, binary: true, uploadId: rec.id, owner: rec.owner,
            poster: rec.poster, durationSec: rec.durationSec, sha256: manifest,
          });
          return { status: 200, body: { ok: true, uploadId, sha256: manifest, attachment: {
            name: rec.name, size: rec.size, type: rec.type, ref: rec.ref,
            chunks: rec.chunks, binary: true, uploadId: rec.id,
            poster: rec.poster, durationSec: rec.durationSec, sha256: manifest,
          } } };
        });
        if (result.status === 200) await this.armAlarm();
        return jsonRes(result.body, result.status);
      }

      if (url.pathname === '/upload-abort' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as { uploadId?: unknown };
        const uploadId = typeof b.uploadId === 'string' ? b.uploadId : '';
        const rec = /^[A-Za-z0-9_-]{8,80}$/.test(uploadId)
          ? await this.state.storage.get<UploadRecord>(`upl:${uploadId}`) : null;
        if (!rec) return jsonRes({ ok: true, alreadyGone: true });
        if (rec.owner !== me) return jsonRes({ error: 'Not your upload' }, 403);
        if (rec.state === 'posted') return jsonRes({ error: 'This file was already sent' }, 409);
        await this.deleteAttachmentData({ ref: rec.ref, chunks: rec.chunks });
        await this.state.storage.delete(`upl:${uploadId}`);
        this.quotaFireAndForget('release', me, uploadId, rec.size);
        return jsonRes({ ok: true });
      }

      return jsonRes({ error: 'Unknown upload action' }, 404);
    }

    // Streaming download/playback (v1.2.63): HTTP Range over the
    // stored chunks, so a video starts playing before it fully
    // downloads and seeking fetches only the needed chunks. Meta
    // (name/size/type) comes from attmeta, never from client params.
    if (url.pathname === '/attachment-stream') {
      const jsonRes = (body: Record<string, unknown>, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (!this.isInitialized() || this.isExpired()) return jsonRes({ error: 'Chat not open' }, 404);
      if (!this.userAllowed(request.headers.get('X-Username'))) {
        return jsonRes({ error: 'Not a member of this chat' }, 403);
      }
      const ref = (url.searchParams.get('ref') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
      if (!ref) return jsonRes({ error: 'Bad attachment ref' }, 400);
      type AttMeta = { name: string; size: number; type: string; chunks: number };
      const meta = await this.state.storage.get<AttMeta>(`attmeta:${ref}`);
      if (!meta || typeof meta.size !== 'number' || typeof meta.chunks !== 'number') {
        return jsonRes({ error: 'Attachment not found' }, 404);
      }
      const range = parseRange(request.headers.get('Range'), meta.size);
      if (range === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${meta.size}`, 'Accept-Ranges': 'bytes' },
        });
      }
      const start = range === 'full' ? 0 : range.start;
      const end = range === 'full' ? meta.size - 1 : range.end;
      const length = end - start + 1;
      const storage = this.state.storage;
      const chunkSize = UPLOAD_CHUNK_BYTES;
      let cursor = start;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (cursor > end) { controller.close(); return; }
          const index = Math.floor(cursor / chunkSize);
          const within = cursor - index * chunkSize;
          const chunk = await storage.get<ArrayBuffer>(`att:${ref}:${index}`);
          if (!chunk) { controller.error(new Error('attachment chunk missing')); return; }
          const bytes = new Uint8Array(chunk);
          const take = Math.min(bytes.byteLength - within, end - cursor + 1);
          controller.enqueue(bytes.subarray(within, within + take));
          cursor += take;
        },
      });
      const download = url.searchParams.get('download') === '1';
      const safeName = String(meta.name || 'file').replace(/[\u0000-\u001f\u007f"\\/]/g, '_').slice(0, 180);
      const headers = new Headers({
        'Content-Type': meta.type || 'application/octet-stream',
        'Content-Length': String(length),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=300',
        'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${safeName}"`,
      });
      if (range !== 'full') headers.set('Content-Range', `bytes ${start}-${end}/${meta.size}`);
      return new Response(stream, { status: range === 'full' ? 200 : 206, headers });
    }

    if (url.pathname === '/attachment') {
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      if (!this.userAllowed(request.headers.get('X-Username'))) {
        return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      const ref = (url.searchParams.get('ref') || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 60);
      const chunks = Math.min(128, Math.max(0, Number(url.searchParams.get('chunks')) || 0));
      if (!ref || !chunks) return new Response(JSON.stringify({ error: 'Bad attachment ref' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      let dataUrl = '';
      for (let i = 0; i < chunks; i += 1) {
        const part = await this.state.storage.get<string>(`att:${ref}:${i}`);
        if (typeof part !== 'string') return new Response(JSON.stringify({ error: 'Attachment not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
        dataUrl += part;
      }
      return new Response(JSON.stringify({ dataUrl }), { headers: { 'Content-Type': 'application/json' } });
    }

    // Phase 3 polls: create / vote / list. Stored in DO, results live.
    if (url.pathname === '/polls') {
      if (!this.userAllowed(request.headers.get('X-Username'))) {
        return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      const polls = (await this.state.storage.get<Record<string, unknown>>('polls')) || {};
      return new Response(JSON.stringify({ polls: Object.values(polls) }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/poll' && request.method === 'POST') {
      const pollEpoch = this.historyEpoch;
      const senderName = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!senderName) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(senderName)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const b = (await request.json().catch(() => ({}))) as { question?: unknown; options?: unknown; requestId?: unknown };
      const requestId = typeof b.requestId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.requestId) ? b.requestId : '';
      const question = typeof b.question === 'string' ? b.question.trim().slice(0, 200) : '';
      const options = Array.isArray(b.options) ? b.options.filter((o): o is string => typeof o === 'string' && !!o.trim()).map((o) => o.trim().slice(0, 80)).slice(0, 10) : [];
      if (!question || options.length < 2) return new Response(JSON.stringify({ error: 'Poll needs question + 2 options' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      type PollRecord = { id: string; question: string; options: string[]; votes: number[]; voters: Record<string, number>; createdBy: string; createdAt: number; clientRequestId?: string; version?: number };
      // Idempotent create: a retry with the same client requestId (same
      // creator) returns the existing poll instead of a duplicate poll +
      // duplicate chatlog message. Dedupe window = retained polls (100).
      const outcome = await this.enqueueWrite(async (): Promise<{ poll: PollRecord; duplicate: boolean }> => {
        const polls = (await this.state.storage.get<Record<string, PollRecord>>('polls')) || {};
        if (requestId) {
          const existing = Object.values(polls).find((x) => x.clientRequestId === requestId && x.createdBy === senderName);
          if (existing) return { poll: existing, duplicate: true };
        }
        const pollId = `poll-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        const poll: PollRecord = { id: pollId, question, options, votes: options.map(() => 0), voters: {}, createdBy: senderName, createdAt: Date.now(), version: 0, ...(requestId ? { clientRequestId: requestId } : {}) };
        polls[pollId] = poll;
        const ids = Object.keys(polls);
        if (ids.length > 100) for (const id of ids.slice(0, ids.length - 100)) delete polls[id];
        await this.state.storage.put('polls', polls);
        return { poll, duplicate: false };
      });
      const poll = outcome.poll;
      const pollId = poll.id;
      await this.touchActivity();
      const messageId = `msg-${pollId}`;
      const text = `[[POLL:${pollId}]] ${poll.question}`;
      try {
        await this.appendChatlog({ messageId, senderId: senderName, senderName, recipientId: null, iv: null, ciphertext: null, plainText: text, forwardedFrom: null, timestamp: Date.now(), storedAt: Date.now() }, pollEpoch);
      } catch (err) { console.error(JSON.stringify({ level: 'error', event: 'poll_chatlog_store_failed', error: String(err) })); }
      // Duplicate retry: chatlog append above already dedupes (repairs a
      // first attempt that stored the poll but failed the chatlog), and
      // no second broadcast goes out.
      if (!outcome.duplicate && pollEpoch >= this.historyEpoch) {
        this.broadcast({ type: 'stored-message', messageId, senderId: senderName, senderName, text, timestamp: Date.now(), expiresAt: this.expiresAt(), historyEpoch: pollEpoch });
      }
      return new Response(JSON.stringify({ poll, ...(outcome.duplicate ? { duplicate: true } : {}) }), { status: outcome.duplicate ? 200 : 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/poll-vote' && request.method === 'POST') {
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(username)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      // Same expiry/init guard as create: a vote accepted into an
      // expired ephemeral room would vanish silently on alarm wipe.
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const b = (await request.json().catch(() => ({}))) as { pollId?: unknown; option?: unknown };
      const pollId = typeof b.pollId === 'string' ? b.pollId.slice(0, 80) : '';
      const option = typeof b.option === 'number' && Number.isInteger(b.option) ? b.option : -1;
      const result = await this.enqueueWrite(async () => {
        const polls = (await this.state.storage.get<Record<string, { id: string; options: string[]; votes: number[]; voters: Record<string, number>; version?: number }>>('polls')) || {};
        const poll = polls[pollId];
        if (!poll || option < 0 || option >= poll.options.length) return null;
        const prev = poll.voters[username];
        // Same option again = no-op: no write, no version bump, and
        // the caller skips touch/broadcast (changed flag below).
        if (prev === option) return { poll, changed: false };
        if (prev !== undefined) poll.votes[prev] = Math.max(0, poll.votes[prev] - 1);
        poll.votes[option] += 1; poll.version = (poll.version || 0) + 1;
        poll.voters[username] = option;
        polls[pollId] = poll;
        await this.state.storage.put('polls', polls);
        return { poll, changed: true };
      });
      if (!result) return new Response(JSON.stringify({ error: 'Invalid vote' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      const { poll, changed } = result;
      const totalVotes = poll.votes.reduce((a, v) => a + v, 0);
      if (changed) {
        await this.touchActivity();
        this.broadcast({ type: 'poll-update', pollId, votes: poll.votes, totalVotes, version: poll.version || 0 });
      }
      return new Response(JSON.stringify({ poll, totalVotes }), { headers: { 'Content-Type': 'application/json' } });
    }

    // Approval cards (v1.2.59, Top-50 item 26): Muse-style card in
    // chat. Server-stored like polls; first decision by someone other
    // than the creator is final and immutable (personal + group).
    if (url.pathname === '/approvals') {
      if (!this.userAllowed(request.headers.get('X-Username'))) {
        return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      const approvals = (await this.state.storage.get<Record<string, unknown>>('approvals')) || {};
      return new Response(JSON.stringify({ approvals: Object.values(approvals) }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/approval' && request.method === 'POST') {
      const approvalEpoch = this.historyEpoch;
      const senderName = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!senderName) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(senderName)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      const b = (await request.json().catch(() => ({}))) as { title?: unknown; detail?: unknown; link?: unknown; requestId?: unknown };
      const requestId = typeof b.requestId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.requestId) ? b.requestId : '';
      const title = typeof b.title === 'string' ? b.title.trim().slice(0, 160) : '';
      const detail = typeof b.detail === 'string' ? b.detail.trim().slice(0, 1000) : '';
      let link = '';
      if (typeof b.link === 'string' && b.link.trim()) {
        try {
          const u = new URL(b.link.trim().slice(0, 500));
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
          link = u.toString();
        } catch {
          return new Response(JSON.stringify({ error: 'Link must be a valid http/https URL' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
      }
      if (!title) return new Response(JSON.stringify({ error: 'Approval card needs a title' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      type ApprovalRecord = { id: string; title: string; detail: string; link: string; createdBy: string; createdAt: number; decision: null | { action: string; by: string; at: number; note: string }; version: number; clientRequestId?: string };
      const outcome = await this.enqueueWrite(async (): Promise<{ approval: ApprovalRecord; duplicate: boolean }> => {
        const approvals = (await this.state.storage.get<Record<string, ApprovalRecord>>('approvals')) || {};
        if (requestId) {
          const existing = Object.values(approvals).find((x) => x.clientRequestId === requestId && x.createdBy === senderName);
          if (existing) return { approval: existing, duplicate: true };
        }
        const approvalId = `appr-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        const approval: ApprovalRecord = { id: approvalId, title, detail, link, createdBy: senderName, createdAt: Date.now(), decision: null, version: 0, ...(requestId ? { clientRequestId: requestId } : {}) };
        approvals[approvalId] = approval;
        const ids = Object.keys(approvals);
        if (ids.length > 100) for (const id of ids.slice(0, ids.length - 100)) delete approvals[id];
        await this.state.storage.put('approvals', approvals);
        return { approval, duplicate: false };
      });
      const approval = outcome.approval;
      await this.touchActivity();
      const messageId = `msg-${approval.id}`;
      const text = `[[APPROVAL:${approval.id}]] ${approval.title}`;
      try {
        await this.appendChatlog({ messageId, senderId: senderName, senderName, recipientId: null, iv: null, ciphertext: null, plainText: text, forwardedFrom: null, timestamp: Date.now(), storedAt: Date.now() }, approvalEpoch);
      } catch (err) { console.error(JSON.stringify({ level: 'error', event: 'approval_chatlog_store_failed', error: String(err) })); }
      if (!outcome.duplicate && approvalEpoch >= this.historyEpoch) {
        this.broadcast({ type: 'stored-message', messageId, senderId: senderName, senderName, text, timestamp: Date.now(), expiresAt: this.expiresAt(), historyEpoch: approvalEpoch });
        await this.emitBotEvent('approval.created', { approval, messageId }, approval.id);
      }
      return new Response(JSON.stringify({ approval, ...(outcome.duplicate ? { duplicate: true } : {}) }), { status: outcome.duplicate ? 200 : 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/approval-decide' && request.method === 'POST') {
      const username = (request.headers.get('X-Username') || '').slice(0, 60);
      if (!username) return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      if (!this.userAllowed(username)) return new Response(JSON.stringify({ error: 'Not a member of this chat' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      if (!this.isInitialized() || this.isExpired()) {
        return new Response(JSON.stringify({ error: 'Chat not open' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      const b = (await request.json().catch(() => ({}))) as { approvalId?: unknown; action?: unknown; note?: unknown };
      const approvalId = typeof b.approvalId === 'string' ? b.approvalId.slice(0, 80) : '';
      const action = b.action === 'approve' || b.action === 'reject' || b.action === 'changes' ? b.action : '';
      const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '';
      if (!approvalId || !action) return new Response(JSON.stringify({ error: 'Invalid decision' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      if (action === 'changes' && !note) return new Response(JSON.stringify({ error: 'Request changes needs a note' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      type ApprovalRecord = { id: string; createdBy: string; decision: null | { action: string; by: string; at: number; note: string }; version: number };
      const result = await this.enqueueWrite(async (): Promise<{ status: number; error?: string; approval?: ApprovalRecord }> => {
        const approvals = (await this.state.storage.get<Record<string, ApprovalRecord>>('approvals')) || {};
        const approval = approvals[approvalId];
        if (!approval) return { status: 404, error: 'Approval card not found' };
        if (approval.createdBy.toLowerCase() === username.toLowerCase()) {
          return { status: 403, error: 'You cannot decide your own approval card' };
        }
        if (approval.decision) return { status: 409, error: 'Already decided', approval };
        approval.decision = { action, by: username, at: Date.now(), note };
        approval.version = (approval.version || 0) + 1;
        approvals[approvalId] = approval;
        await this.state.storage.put('approvals', approvals);
        return { status: 200, approval };
      });
      if (result.status !== 200 || !result.approval) {
        return new Response(JSON.stringify({ error: result.error || 'Could not decide', ...(result.approval ? { approval: result.approval } : {}) }), { status: result.status, headers: { 'Content-Type': 'application/json' } });
      }
      await this.touchActivity();
      this.broadcast({ type: 'approval-update', approvalId, decision: result.approval.decision, version: result.approval.version || 0 });
      await this.emitBotEvent('approval.decided', { approval: result.approval }, approvalId);
      return new Response(JSON.stringify({ approval: result.approval }), { headers: { 'Content-Type': 'application/json' } });
    }

    if (url.pathname === '/ws' || url.pathname.endsWith('/ws')) {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      // Create WebSocket pair
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];

      if (!this.isInitialized() || this.isExpired()) {
        // Accept briefly so the browser receives a readable error frame;
        // a bare HTTP 404/410 is invisible to the WebSocket API and used to
        // look like a generic connection failure (then reconnect-loop).
        if ('accept' in server && typeof (server as CFWebSocket).accept === 'function') {
          (server as CFWebSocket).accept();
        }
        this.sendTo(server, {
          type: 'error',
          code: this.isInitialized() ? 'ROOM_EXPIRED' : 'ROOM_NOT_FOUND',
          message: this.isInitialized()
            ? 'This room has expired due to inactivity.'
            : 'This room does not exist or has expired.',
        });
        try {
          server.close(4004, 'Room not found or expired');
        } catch {
          // ignore
        }
      } else {
        this.handleWebSocket(server, /(?:^|;\s*)voidchat_session=([^;]+)/.exec(request.headers.get('Cookie') || '')?.[1] || '');
      }

      return new Response(null, {
        status: 101,
        // @ts-expect-error Cloudflare Workers ResponseInit supports webSocket
        webSocket: client,
      });
    }

    return new Response('Not Found', { status: 404 });
  }

  /**
   * Durable Object Alarm triggered when room inactivity timeout elapses.
   */
  async alarm(): Promise<void> {
    // Scheduled messages fire first, in every room kind (v1.2.37):
    // a persistent chat's alarm exists only for this.
    if (this.isInitialized()) {
      try { await this.fireDueScheduled(); } catch (err) {
        console.error(JSON.stringify({ level: 'error', event: 'scheduled_fire_failed', error: String(err) }));
      }
      try { await this.cleanupExpiredUploads(); } catch (err) {
        console.error(JSON.stringify({ level: 'error', event: 'upload_cleanup_failed', error: String(err) }));
      }
    }
    if (this.persistent) { await this.armAlarm(); return; } // never self-destruct
    const now = Date.now();
    if (!this.isInitialized()) {
      this.msgIndex = null;
      await this.state.storage.deleteAll();
      return;
    }
    if (now - this.lastActiveAt >= this.inactivityTimeoutMs) {
      // Rebuild even though expired (constructor skips expired rooms)
      // and close EVERY registered socket — hibernated and pre-join
      // sockets are not all in sessions, and must not zombie on.
      this.ensureSessions();
      this.broadcast({
        type: 'room-expired',
        message: 'This room has expired due to inactivity.',
      });

      let registered: WebSocket[] = [];
      try { registered = this.state.getWebSockets?.() ?? []; } catch { registered = []; }
      for (const ws of new Set<WebSocket>([...registered, ...this.sessions.keys()])) {
        try {
          ws.close(4000, 'Room expired');
        } catch {
          // ignore close error
        }
      }
      this.cookieTokens.clear();

      this.sessions.clear();
      this.roomCode = '';
      this.mode = 'private';
      this.createdAt = 0;
      this.lastActiveAt = 0;
      this.lastPersistedAt = 0;
      this.allowedUsers = null;
      this.persistent = false;
      this.historyEpoch = 0;
      // Ephemeral means ephemeral: chatlog and polls die with the room.
      this.msgIndex = null;
      await this.state.storage.deleteAll();
    } else {
      await this.armAlarm();
    }
  }

  private isInitialized(): boolean {
    return Boolean(this.roomCode && this.createdAt);
  }

  private isExpired(): boolean {
    if (!this.isInitialized()) return true;
    if (this.persistent) return false;
    return Date.now() - this.lastActiveAt >= this.inactivityTimeoutMs;
  }

  private expiresAt(): number {
    return this.persistent ? 0 : this.lastActiveAt + this.inactivityTimeoutMs;
  }

  private async persistMeta(): Promise<void> {
    this.lastPersistedAt = Date.now();
    await this.state.storage.put('meta', {
      roomCode: this.roomCode,
      mode: this.mode,
      createdAt: this.createdAt,
      lastActiveAt: this.lastActiveAt,
      allowedUsers: this.allowedUsers || undefined,
      persistent: this.persistent || undefined,
    });
  }

  /** Records real room activity and moves the inactivity deadline. */
  private async touchActivity(): Promise<void> {
    this.lastActiveAt = Date.now();
    if (!this.persistent) await this.state.storage.setAlarm(this.expiresAt());
    // Persist at most once a minute; the alarm itself is the recovery source
    // for the exact deadline after a restart (see constructor).
    if (this.lastActiveAt - this.lastPersistedAt >= 60_000) {
      await this.persistMeta();
    }
  }

  /**
   * Drops sessions that have not sent any frame (including the client's
   * 25s ping) for 90s. Without this, a half-open mobile socket can hold a
   * private room "full" long after the participant disappeared.
   */
  /** Rebuild in-memory sessions from hibernated sockets' attachments.
   *  Merge-only: a live session is never overwritten. Pre-join or
   *  garbage-attachment sockets are skipped (they may still join).
   *  lastSeenAt takes the auto-response ping timestamp when present —
   *  the attachment value is frozen at join, and pruning on it would
   *  kick a peer that has been auto-ponging happily for an hour. */
  private ensureSessions(): void {
    let sockets: WebSocket[] = [];
    try { sockets = this.state.getWebSockets?.() ?? []; } catch { return; }
    for (const ws of sockets) {
      if (this.sessions.has(ws)) continue;
      // Closing/closed sockets still in the registry must not resurrect.
      if (ws.readyState === 2 || ws.readyState === 3) continue;
      let att = null;
      try { att = fromAttachment((ws as CFWebSocket).deserializeAttachment?.()); } catch { att = null; }
      if (!att) continue;
      let autoTs = 0;
      try { autoTs = this.state.getWebSocketAutoResponseTimestamp?.(ws)?.getTime() ?? 0; } catch { autoTs = 0; }
      this.sessions.set(ws, {
        participant: { id: att.participantId, displayName: att.displayName, joinedAt: att.joinedAt },
        verifiedUsername: att.verifiedUsername,
        canPost: att.canPost,
        ws,
        // Fresh limiter on wake: the 10s window is not persisted.
        rateLimiter: new SlidingWindowRateLimiter({
          windowMs: 10 * 1000,
          maxRequests: 30 * (maxParticipantsForMode(this.mode) - 1),
        }),
        lastTypingBroadcast: 0,
        keyExchangeAt: [],
        receiptAt: [],
        lastTypingStopBroadcast: 0,
        lastSeenAt: Math.max(att.lastSeenAt, autoTs),
      });
    }
  }

  private pruneStaleSessions(exceptWs?: WebSocket): void {
    const cutoff = Date.now() - 90_000;
    for (const [ws, session] of Array.from(this.sessions.entries())) {
      // Auto-ponged pings never reach processMessage, so an awake DO
      // would see a live pinging peer's lastSeenAt go stale and kick
      // them at 90s. The auto-response timestamp is the real liveness.
      let autoTs = 0;
      try { autoTs = this.state.getWebSocketAutoResponseTimestamp?.(ws)?.getTime() ?? 0; } catch { autoTs = 0; }
      if (autoTs > session.lastSeenAt) session.lastSeenAt = autoTs;
      if (ws === exceptWs || session.lastSeenAt > cutoff) continue;
      this.sessions.delete(ws);
      try {
        ws.close(4001, 'Session timed out');
      } catch {
        // ignore
      }
      this.broadcast({
        type: 'peer-left',
        participantId: session.participant.id,
        displayName: session.participant.displayName,
        participantCount: this.participantList().length,
        expiresAt: this.expiresAt(),
      });
    }
  }

  private handleWebSocket(ws: CFWebSocket | WebSocket, cookieToken = ''): void {
    if (cookieToken) this.cookieTokens.set(ws, cookieToken);
    if (this.state.acceptWebSocket) {
      // Hibernation API: idle sockets cost nothing and survive DO
      // eviction; frames arrive via webSocketMessage/Close/Error.
      this.state.acceptWebSocket(ws as WebSocket);
      return;
    }
    // Fallback for runtimes without hibernation (tests/older).
    if ('accept' in ws && typeof (ws as CFWebSocket).accept === 'function') {
      (ws as CFWebSocket).accept();
    }
    ws.addEventListener('message', (event: MessageEvent) => {
      void this.webSocketMessage(ws as WebSocket, typeof event.data === 'string' ? event.data : '');
    });
    ws.addEventListener('close', () => { void this.webSocketClose(ws as WebSocket, 1000, ''); });
    ws.addEventListener('error', () => { void this.webSocketError(ws as WebSocket); });
  }

  /** Hibernation entry: a frame woke the DO (constructor already
   *  rebuilt sessions from attachments inside blockConcurrencyWhile). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.isInitialized() && !this.isExpired()) this.ensureSessions();
    try {
      const rawData = typeof message === 'string' ? message : '';
      // 1. Max frame size limit check (8 MB)
      if (rawData.length > 8 * 1024 * 1024) {
        this.sendTo(ws, {
          type: 'error',
          code: 'INVALID_PAYLOAD',
          message: 'Message frame exceeds maximum size limit (8MB)',
        });
        return;
      }

      // 2. Strict JSON parsing
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        this.sendTo(ws, {
          type: 'error',
          code: 'INVALID_PAYLOAD',
          message: 'Malformed JSON frame',
        });
        return;
      }

      // 3. Schema and payload validation
      const validation = validateClientMessage(parsed);
      if (!validation.valid || !validation.sanitized) {
        const rawMessageId =
          parsed && typeof parsed === 'object' && 'messageId' in parsed
            ? (parsed as { messageId?: unknown }).messageId
            : undefined;
        this.sendTo(ws, {
          type: 'error',
          code: 'INVALID_PAYLOAD',
          message: validation.error || 'Invalid message structure',
          ...(typeof rawMessageId === 'string' ? { messageId: rawMessageId } : {}),
        });
        return;
      }

      // Activity/deadline handling lives in processMessage so frames that
      // carry expiresAt report the new deadline, not the previous one.
      const msg: ClientMessage = validation.sanitized;
      await this.processMessage(ws, msg, this.cookieTokens.get(ws) || '');
    } catch (err) {
      this.sendTo(ws, {
        type: 'error',
        code: 'SERVER_ERROR',
        message: 'Failed to process message',
      });
    }
  }

  private handleSocketGone(ws: WebSocket): void {
    this.cookieTokens.delete(ws);
    if (this.isInitialized() && !this.isExpired()) this.ensureSessions();
    const session = this.sessions.get(ws);
    if (session) {
      this.sessions.delete(ws);
      this.broadcast({
        type: 'peer-left',
        participantId: session.participant.id,
        displayName: session.participant.displayName,
        participantCount: this.participantList().length,
        expiresAt: this.expiresAt(),
      });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.handleSocketGone(ws);
    // Echo the close to complete the handshake; 1005/1006 are not
    // valid on the wire.
    try { ws.close(code >= 1000 && code !== 1005 && code !== 1006 ? code : 1000, reason); } catch { /* already gone */ }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleSocketGone(ws);
    try { ws.close(1011, 'WebSocket error'); } catch { /* already gone */ }
  }

  private async processMessage(ws: WebSocket, msg: ClientMessage, cookieToken = ''): Promise<boolean> {
    if (msg.type === 'join') return this.enqueueJoin(() => this.processMessageInner(ws, msg, cookieToken));
    return this.processMessageInner(ws, msg, cookieToken);
  }

  private async processMessageInner(ws: WebSocket, msg: ClientMessage, cookieToken = ''): Promise<boolean> {
    if (!this.isInitialized() || this.isExpired()) {
      this.sendTo(ws, {
        type: 'error',
        code: this.isInitialized() ? 'ROOM_EXPIRED' : 'ROOM_NOT_FOUND',
        message: 'This room does not exist or has expired.',
        ...(msg.type === 'message' ? { messageId: msg.messageId } : {}),
      });
      try { ws.close(4004, 'Room not found or expired'); } catch { /* ignore */ }
      return false;
    }

    // Every non-ping frame names its room; it must be this room.
    if (msg.type !== 'ping' && msg.roomCode !== this.roomCode) {
      this.sendTo(ws, {
        type: 'error',
        code: 'INVALID_PAYLOAD',
        message: 'Room code does not match this room.',
        ...(msg.type === 'message' ? { messageId: msg.messageId } : {}),
      });
      return false;
    }

    const existingSession = this.sessions.get(ws);
    if (existingSession) existingSession.lastSeenAt = Date.now();
    // Defence in depth: a live socket that is not (or no longer) an
    // allowed user of this private chat gets evicted on its next
    // frame — closes bind-race and revocation gaps for live sockets.
    if (existingSession && this.allowedUsers && !this.userAllowed(existingSession.verifiedUsername || null)) {
      this.sessions.delete(ws);
      this.sendTo(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'This is a private chat. Login with the right account to join.' });
      try { ws.close(4003, 'Unauthorized'); } catch { /* ignore */ }
      return false;
    }
    this.pruneStaleSessions(ws);

    switch (msg.type) {
      case 'ping':
        this.sendTo(ws, { type: 'pong', expiresAt: this.expiresAt() });
        return false; // Keepalive pongs do not reset room inactivity expiration

      case 'join': {
        const alreadyJoined = this.sessions.get(ws);
        if (alreadyJoined) {
          if (alreadyJoined.participant.id !== msg.participantId) {
            this.sendTo(ws, {
              type: 'error',
              code: 'UNAUTHORIZED',
              message: 'This connection has already joined as another participant.',
            });
            return false;
          }
          // Duplicate join on the same socket: resend state only. Do not
          // rebroadcast peer-joined or reset the rate limiter.
          this.sendTo(ws, {
            type: 'room-state',
            roomCode: this.roomCode,
            mode: this.mode,
            maxParticipants: maxParticipantsForMode(this.mode),
            participantCount: this.participantList().length,
            participants: this.participantList(),
            createdAt: this.createdAt,
            expiresAt: this.expiresAt(),
            historyEpoch: this.historyEpoch,
            members: alreadyJoined.verifiedUsername ? await this.roomMembers() : undefined,
            readReceiptsOn: alreadyJoined.verifiedUsername
              ? await this.readReceiptsOn(alreadyJoined.verifiedUsername) : undefined,
          });
          return false;
        }

        // Identity + membership: verify the session token if presented.
        // Personal/Saved rooms (allowedUsers) and known group/channel
        // rooms require a verified member; ad-hoc typed-code rooms keep
        // the code-as-credential model.
        let verifiedUsername = '';
        let canPost = true;
        {
          const envNs = this.env as { ACCOUNTS?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } }; AUTH_DO?: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } } };
          const accounts = envNs.ACCOUNTS ?? envNs.AUTH_DO;
          const presentedToken = msg.authToken || safeDecode(cookieToken);
          if (accounts && presentedToken) {
            try {
              const stub = accounts.get(accounts.idFromName('accounts'));
              const res = await stub.fetch(new Request('https://do/verify', { headers: { Authorization: `Bearer ${presentedToken}` } }));
              if (res.ok) verifiedUsername = ((await res.json()) as { username?: string }).username || '';
            } catch (err) { console.error(JSON.stringify({ level: 'error', event: 'token_verify_failed', error: String(err) })); }
          }
          if (this.allowedUsers && !this.userAllowed(verifiedUsername)) {
            this.sendTo(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'This is a private chat. Login with the right account to join.' });
            ws.close(4003, 'Unauthorized');
            return false;
          }
          // Block gate (WS join): the deterministic P-code must not let
          // a blocked peer fresh-join around the /api/personal 403.
          // Unknown state fails closed, like persistent-group joins.
          if (this.allowedUsers && verifiedUsername) {
            const blockState = await this.personalBlockState(verifiedUsername);
            if (blockState !== 'clear') {
              this.sendTo(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'Chat unavailable' });
              ws.close(4003, 'Unauthorized');
              return false;
            }
          }
          if (!this.allowedUsers) {
            // Persistent group/channel rooms fail CLOSED: no token, a
            // bad token, a missing binding, or a failed access check
            // must never become membership. Ad-hoc ephemeral code rooms
            // keep the code-as-credential model. The '-' sentinel can
            // never be a username, so `known` is still reported for
            // anonymous joiners instead of a 401 that hid the denial.
            const deny = () => {
              this.sendTo(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'Join this group/channel first.' });
              ws.close(4003, 'Unauthorized');
              return false;
            };
            if (!accounts) {
              if (this.persistent) return deny();
            } else {
              try {
                const stub = accounts.get(accounts.idFromName('accounts'));
                const res = await stub.fetch(new Request(
                  `https://do/room-access?roomCode=${encodeURIComponent(this.roomCode)}&u=${encodeURIComponent(verifiedUsername || '-')}`));
                if (!res.ok) {
                  if (this.persistent) return deny();
                } else {
                  const access = (await res.json()) as { allowed?: boolean; canPost?: boolean; known?: boolean };
                  if (access.known && !access.allowed) return deny();
                  if (access.known) canPost = Boolean(access.canPost);
                }
              } catch (err) {
                console.error(JSON.stringify({ level: 'error', event: 'room_access_check_failed', error: String(err) }));
                if (this.persistent) return deny();
              }
            }
          }
        }

        // A reconnect may replace its own zombie socket only when the
        // verified account matches the existing session's account.
        // participantId alone is client-chosen and public in
        // room-state, so id match must never kick another user.
        const clash = [...this.sessions.entries()]
          .filter(([oldWs, s]) => oldWs !== ws && s.participant.id === msg.participantId);
        const sameUser = Boolean(verifiedUsername) && clash.every(
          ([, s]) => (s.verifiedUsername || '').toLowerCase() === verifiedUsername.toLowerCase());
        if (clash.length && !sameUser) {
          this.sendTo(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'That participantId belongs to another connection.' });
          ws.close(4003, 'Unauthorized');
          return false;
        }
        for (const [oldWs] of clash) {
          // 4009 = replaced: the old client must NOT auto-reconnect
          // (it would evict this socket right back, ping-ponging).
          try { oldWs.close(4009, 'Replaced by a newer connection'); } catch { /* ignore */ }
          this.sessions.delete(oldWs);
        }
        // Same account, new tab/device/reconnect (participantId is
        // fresh per tab). In cloud (persistent) chats the account's
        // sockets COEXIST (v1.2.64): the participant limit counts
        // identities, not sockets, and evicting made a single real
        // session (browser + installed PWA sharing one login) show a
        // false "opened in another tab or device" banner on repeat.
        // Encrypted ad-hoc rooms keep replacement: pairwise keys are
        // per-socket there and a second socket would split delivery.
        // Verified identity only — an anonymous joiner can never
        // evict anyone.
        if (verifiedUsername && !this.persistent) {
          for (const [oldWs, old] of [...this.sessions.entries()]) {
            if (oldWs === ws) continue;
            if ((old.verifiedUsername || '').toLowerCase() !== verifiedUsername.toLowerCase()) continue;
            try { oldWs.close(4009, 'Replaced by a newer connection'); } catch { /* ignore */ }
            this.sessions.delete(oldWs);
          }
        }

        // Enforce this room's participant limit (2 private / 10 group)
        // on DISTINCT identities, not sockets: one account's tabs are
        // one participant. A genuine extra identity still gets
        // ROOM_FULL, with close 4008 so the client retries with
        // backoff instead of dying terminally (a slot may free up).
        const maxParticipants = maxParticipantsForMode(this.mode);
        const identities = new Set([...this.sessions.values()].map((entry) =>
          entry.verifiedUsername ? `u:${entry.verifiedUsername.toLowerCase()}` : `p:${entry.participant.id}`));
        const myIdentity = verifiedUsername
          ? `u:${verifiedUsername.toLowerCase()}` : `p:${msg.participantId}`;
        if (!identities.has(myIdentity) && identities.size >= maxParticipants && !this.sessions.has(ws)) {
          this.sendTo(ws, {
            type: 'error',
            code: 'ROOM_FULL',
            message: `This ${this.mode} room already has ${maxParticipants} participants.`,
          });
          ws.close(4008, 'Room full');
          return false;
        }

        const participant: Participant = {
          id: msg.participantId,
          // Verified joins cannot spoof another name live.
          displayName: verifiedUsername || msg.displayName,
          joinedAt: Date.now(),
        };

        const session: ParticipantSession = {
          participant,
          verifiedUsername: verifiedUsername || undefined,
          canPost,
          ws,
          rateLimiter: new SlidingWindowRateLimiter({
            windowMs: 10 * 1000,
            // 30 messages/10s budget. Group fan-out sends one envelope per
            // peer (up to 9), so scale the frame budget by room size cap.
            maxRequests: 30 * (maxParticipantsForMode(this.mode) - 1),
          }),
          lastTypingBroadcast: 0,
          keyExchangeAt: [],
          receiptAt: [],
          lastTypingStopBroadcast: 0,
          lastSeenAt: Date.now(),
        };

        this.sessions.set(ws, session);
        // Ride identity in the socket attachment for hibernation wake.
        // Guarded: standard-accept sockets may throw here.
        try { (ws as CFWebSocket).serializeAttachment?.(toAttachment(session)); } catch { /* not hibernating */ }
        await this.touchActivity();

        // Send current room state to newly joined participant
        const participants = this.participantList();
        this.sendTo(ws, {
          type: 'room-state',
          roomCode: this.roomCode,
          mode: this.mode,
          maxParticipants: maxParticipantsForMode(this.mode),
          participantCount: this.participantList().length,
          participants,
          createdAt: this.createdAt,
          expiresAt: this.expiresAt(),
          historyEpoch: this.historyEpoch,
          // Tick denominator + my receipt privacy (v1.2.60), verified
          // members only — ad-hoc joiners learn neither.
          members: verifiedUsername ? await this.roomMembers() : undefined,
          readReceiptsOn: verifiedUsername ? await this.readReceiptsOn(verifiedUsername) : undefined,
        });

        // Notify peer about the new participant
        this.broadcastExcept(ws, {
          type: 'peer-joined',
          participant,
          participantCount: this.participantList().length,
          expiresAt: this.expiresAt(),
        });
        return true;
      }

      case 'key-exchange': {
        const session = this.sessions.get(ws);
        if (!session) {
          this.sendTo(ws, {
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'You must join before exchanging keys',
          });
          return false;
        }

        if (msg.senderId !== session.participant.id) {
          this.sendTo(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'senderId does not match this connection.' });
          return false;
        }
        if (session.verifiedUsername && await this.personalBlockState(session.verifiedUsername) !== 'clear') return false;
        // Key exchange was the one WS frame with no budget: a joined
        // member could loop it to flood every peer and, via
        // touchActivity, keep an ephemeral room alive forever (ping
        // deliberately does not reset expiry). Cap 30/10s per socket
        // (a full group join exchanges far fewer) and do not count
        // key exchange as room activity.
        const kxNow = Date.now();
        session.keyExchangeAt = session.keyExchangeAt.filter((t) => kxNow - t < 10_000);
        if (session.keyExchangeAt.length >= 30) {
          this.sendTo(ws, { type: 'error', code: 'RATE_LIMITED', message: 'Key exchange rate limit exceeded. Please wait a moment.' });
          return false;
        }
        session.keyExchangeAt.push(kxNow);

        const keyFrame: ServerMessage = {
          type: 'key-exchange',
          senderId: session.participant.id,
          publicKey: msg.publicKey,
        };
        if (msg.recipientId) {
          const target = Array.from(this.sessions.entries()).find(
            ([peerWs, peerSession]) => peerWs !== ws && peerSession.participant.id === msg.recipientId
          );
          if (!target) {
            this.sendTo(ws, {
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message: 'Key-exchange recipient is not in this room.',
              recipientId: msg.recipientId,
            });
            return false;
          }
          this.sendTo(target[0], keyFrame);
        } else {
          this.broadcastExcept(ws, keyFrame);
        }
        return true;
      }

      case 'message': {
        const frameEpoch = this.historyEpoch; // pre-relay capture
        const session = this.sessions.get(ws);
        if (!session) {
          this.sendTo(ws, {
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'You must join before sending messages',
          });
          return false;
        }

        if (msg.senderId !== session.participant.id) {
          this.sendTo(ws, {
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'senderId does not match this connection.',
            messageId: msg.messageId,
          });
          return false;
        }
        if (!session.canPost) {
          this.sendTo(ws, {
            type: 'error', code: 'UNAUTHORIZED',
            message: 'Only admins/the channel owner can post here.',
            messageId: msg.messageId,
          });
          return false;
        }
        if (this.mode === 'group' && !msg.recipientId) {
          this.sendTo(ws, {
            type: 'error',
            code: 'INVALID_PAYLOAD',
            message: 'Group messages must name a recipientId.',
            messageId: msg.messageId,
          });
          return false;
        }
        if (this.mode === 'private' && msg.recipientId) {
          this.sendTo(ws, {
            type: 'error',
            code: 'INVALID_PAYLOAD',
            message: 'Private-room messages must not name a recipientId.',
            messageId: msg.messageId,
            recipientId: msg.recipientId,
          });
          return false;
        }

        // Block gate (WS relay): a block after joining must stop live
        // delivery + history storage, not just HTTP writes. Peer
        // blocked me = terminal (close, no reconnect loop, no presence
        // leak); I blocked peer = reject frame, keep socket for unblock;
        // lookup failure = fail closed, retryable, nothing stored.
        if (session.verifiedUsername) {
          const blockState = await this.personalBlockState(session.verifiedUsername);
          if (blockState !== 'clear') {
            this.sendTo(ws, {
              type: 'error', code: blockState === 'unknown' ? 'SERVER_ERROR' : 'UNAUTHORIZED',
              message: blockState === 'unknown' ? 'Could not send. Please retry.' : 'Chat unavailable',
              messageId: msg.messageId,
              ...(msg.recipientId ? { recipientId: msg.recipientId } : {}),
            });
            if (blockState === 'blocked-by-peer') {
              this.sessions.delete(ws);
              try { ws.close(4003, 'Unauthorized'); } catch { /* ignore */ }
            }
            return false;
          }
        }

        // Rate limit check
        const rateCheck = session.rateLimiter.check(session.participant.id);
        if (!rateCheck.allowed) {
          this.sendTo(ws, {
            type: 'error',
            code: 'RATE_LIMITED',
            message: 'Message rate limit exceeded. Please wait a moment.',
            messageId: msg.messageId,
            ...(msg.recipientId ? { recipientId: msg.recipientId } : {}),
          });
          return false;
        }

        // Relay encrypted ciphertext verbatim. Group-mode fan-out envelopes
        // carry recipientId and go only to that participant; envelopes
        // without recipientId broadcast to all other participants
        // (private-mode behavior, unchanged).
        await this.touchActivity();
        const envelope: ServerMessage = {
          type: 'message',
          senderId: session.participant.id,
          messageId: msg.messageId,
          iv: msg.iv,
          ciphertext: msg.ciphertext,
          timestamp: msg.timestamp,
          ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
          expiresAt: this.expiresAt(),
        };
        if (msg.recipientId) {
          const target = Array.from(this.sessions.entries()).find(
            ([peerWs, peerSession]) => peerWs !== ws && peerSession.participant.id === msg.recipientId
          );
          if (!target) {
            this.sendTo(ws, {
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message: 'Message recipient is not in this room.',
              messageId: msg.messageId,
              recipientId: msg.recipientId,
            });
            return false;
          }
          this.sendTo(target[0], envelope);
        } else {
          if (this.sessions.size < 2) {
            this.sendTo(ws, {
              type: 'error',
              code: 'ROOM_NOT_FOUND',
              message: 'No peer is connected to receive this message.',
              messageId: msg.messageId,
            });
            return false;
          }
          this.broadcastExcept(ws, envelope);
        }
        // Store envelope server-side for the history record (auth-gated).
        // Stored senderName is the verified username when known, never a
        // spoofable display name, for group/channel/personal history.
        try {
          const plainText = this.mode === 'group' && typeof msg.plainText === 'string' && !hasTypedPollMarker(msg.plainText) && !hasTypedApprovalMarker(msg.plainText) ? msg.plainText : null;
          const storedWs = await this.appendChatlog({
            messageId: msg.messageId,
            senderId: session.participant.id,
            senderName: session.verifiedUsername || session.participant.displayName,
            recipientId: msg.recipientId || null,
            iv: msg.iv,
            ciphertext: msg.ciphertext,
            // Never let a typed [[POLL: marker resurrect as a fake
            // poll card from stored history (live relay is E2E).
            plainText,
            forwardedFrom: null,
            timestamp: msg.timestamp,
            storedAt: Date.now(),
          }, frameEpoch);
          // Group fan-out stores one copy per recipient; the dedupe
          // key collapses them into a single webhook event.
          if (storedWs && plainText) {
            await this.emitBotEvent('message.created', {
              message: {
                id: msg.messageId,
                sender: session.verifiedUsername || session.participant.displayName,
                text: plainText, timestamp: msg.timestamp, attachment: null,
              },
            }, msg.messageId);
          }
        } catch (err) { console.error(JSON.stringify({ level: 'error', event: 'chatlog_store_failed', error: String(err) })); }
        return true;
      }

      case 'stored-receipt': {
        const session = this.sessions.get(ws);
        if (!session || msg.senderId !== session.participant.id) return false;
        // Stored chats only, verified members only: the stamp carries
        // the verified username, never a client-claimed identity.
        if (!this.persistent || !session.verifiedUsername) return false;
        // Receipt frames write storage: cap like key-exchange so a
        // member cannot flood the write queue (legit bursts are one
        // delivered+read pair per incoming message).
        const rcptNow = Date.now();
        session.receiptAt = (session.receiptAt || []).filter((t) => rcptNow - t < 10_000);
        if (session.receiptAt.length >= 60) return false;
        session.receiptAt.push(rcptNow);
        if (await this.personalBlockState(session.verifiedUsername) !== 'clear') return false;
        // Receipts are not room activity (like typing): a read stamp
        // must not keep an ephemeral room alive — persistent anyway.
        await this.applyReceipts(session.verifiedUsername, msg.kind, msg.messageId);
        return false;
      }

      case 'typing': {
        const session = this.sessions.get(ws);
        if (!session || msg.senderId !== session.participant.id) return false;
        // Presence must not leak across a block (silent drop, no spam).
        if (session.verifiedUsername && await this.personalBlockState(session.verifiedUsername) !== 'clear') return false;

        const now = Date.now();
        // Throttle "typing" broadcasts to once per second, but never drop
        // the stop signal or peers keep seeing a stale typing indicator.
        if (msg.isTyping && now - session.lastTypingBroadcast < 1000) {
          return false;
        }
        if (msg.isTyping) session.lastTypingBroadcast = now;
        // Stop frames fan out too: cap them (legit client sends one;
        // receivers auto-clear in 3.5s, so a dropped flood stop is safe).
        if (!msg.isTyping) {
          if (now - session.lastTypingStopBroadcast < 500) return false;
          session.lastTypingStopBroadcast = now;
        }

        this.broadcastExcept(ws, {
          type: 'typing',
          senderId: session.participant.id,
          isTyping: msg.isTyping,
          expiresAt: this.expiresAt(),
        });
        // Typing alone does not keep an otherwise inactive room alive.
        return false;
      }

      case 'leave': {
        const session = this.sessions.get(ws);
        if (session && msg.senderId === session.participant.id) {
          this.sessions.delete(ws);
          this.broadcast({
            type: 'peer-left',
            participantId: session.participant.id,
            displayName: session.participant.displayName,
            participantCount: this.participantList().length,
            expiresAt: this.expiresAt(),
          });
          try {
            ws.close(1000, 'User left');
          } catch {
            // ignore
          }
        }
        // Leaving does not extend the room's inactivity deadline.
        return false;
      }

      default:
        return false;
    }
  }


  private sendTo(ws: WebSocket, message: ServerMessage): boolean {
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private broadcast(message: ServerMessage): void {
    this.broadcastExcept(null, message);
  }

  private broadcastExcept(excludedWs: WebSocket | null, message: ServerMessage): void {
    const payload = JSON.stringify(message);
    const dead: Array<[WebSocket, ParticipantSession]> = [];
    for (const [ws, session] of Array.from(this.sessions.entries())) {
      if (ws === excludedWs) continue;
      try {
        ws.send(payload);
      } catch {
        dead.push([ws, session]);
      }
    }
    for (const [ws, session] of dead) {
      // Close too: a hibernation-registered socket left open would
      // resurrect from its attachment on the next wake.
      this.cookieTokens.delete(ws);
      try { ws.close(1011, 'Send failed'); } catch { /* already gone */ }
      if (!this.sessions.delete(ws)) continue;
      this.broadcastExcept(null, {
        type: 'peer-left',
        participantId: session.participant.id,
        displayName: session.participant.displayName,
        participantCount: this.participantList().length,
        expiresAt: this.expiresAt(),
      });
    }
  }
}
