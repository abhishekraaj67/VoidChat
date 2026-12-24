/**
 * VoidChat Client API Service
 */

import { RoomInfoResponse, RoomMode, type StoredAttachmentMeta } from '../types/protocol.ts';
import { normalizeRoomCode } from '../utils/room-code.ts';
import { normalizeForwardedFrom } from '../utils/message-text.ts';
import { purgeUserStorage, safeGet, safeSet } from '../utils/storage.ts';
import { sanitizeReceipts, type ReceiptMap } from '../utils/receipts.ts';

export interface CreateRoomResponse {
  roomCode: string;
  mode?: RoomMode;
  maxParticipants?: number;
  createdAt: number;
  expiresInMinutes: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const DEFAULT_PRODUCTION_URL = 'https://voidchat.bholu12.workers.dev';

/**
 * Checks whether the app is executing inside a Capacitor native shell (Android/iOS)
 * or bundled asset environment.
 */
export function isNativeMobileApp(): boolean {
  if (typeof window === 'undefined') return false;
  const capacitor = (window as Window & { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(
    capacitor?.isNativePlatform?.() ||
    window.location.protocol === 'capacitor:'
    // NOTE: 'file:' is deliberately not treated as native — a saved web
    // page opened from disk must not silently talk to production.
  );
}

/**
 * Returns the public web origin for sharing room links.
 * Ensures mobile app users generate links targeting the live Cloudflare deployment.
 */
export function getShareableOrigin(): string {
  if (typeof window === 'undefined') return DEFAULT_PRODUCTION_URL;
  if (isNativeMobileApp()) return DEFAULT_PRODUCTION_URL;
  return window.location.origin || DEFAULT_PRODUCTION_URL;
}

/**
 * Resolves the API base URL for REST endpoints.
 * Prioritizes VITE_API_BASE_URL env, Capacitor native detection, or relative origin.
 */
function validBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function getApiBaseUrl(): string {
  if (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_BASE_URL) {
    const configured = validBaseUrl(import.meta.env.VITE_API_BASE_URL as string);
    if (configured) return configured;
  }


  // Inside Capacitor native app (Android/iOS) or packaged mobile webview
  if (isNativeMobileApp()) {
    return DEFAULT_PRODUCTION_URL;
  }

  return '';
}

async function fetchWithTimeout(input: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Bearer token (native) — web relies on the HttpOnly cookie instead. */
function authHeaders(): Record<string, string> {
  let token = '';
  try {
    token = safeGet('local', 'voidchat-token') || '';
  } catch {
    token = '';
  }
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Calls POST /api/rooms to create a new room.
 * mode 'private' (default) = max 2 participants; 'group' = max 10.
 */
export async function createRoom(mode: RoomMode = 'private'): Promise<CreateRoomResponse> {
  const base = getApiBaseUrl();
  try {
    const res = await fetchWithTimeout(`${base}/api/rooms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(data.error || 'Failed to create room', res.status);
    }

    const data = (await res.json().catch(() => null)) as CreateRoomResponse | null;
    if (
      !data ||
      typeof data.roomCode !== 'string' ||
      !/^[A-Z0-9]{6,8}$/.test(data.roomCode) ||
      (data.mode !== undefined && data.mode !== 'private' && data.mode !== 'group') ||
      !isFiniteNumber(data.createdAt) ||
      !isFiniteNumber(data.expiresInMinutes)
    ) {
      throw new ApiError('Room server returned an invalid response.', res.status);
    }
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError('Network error while creating room. Check connection.');
  }
}

/**
 * Checks room metadata via GET /api/rooms/:code/info.
 */
export async function getRoomInfo(code: string): Promise<RoomInfoResponse> {
  const normalized = normalizeRoomCode(code);
  const base = getApiBaseUrl();
  try {
    const res = await fetchWithTimeout(`${base}/api/rooms/${normalized}/info`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (!res.ok) {
      if (res.status === 404) {
        throw new ApiError('Room not found or may have expired', 404);
      }
      if (res.status === 429) {
        throw new ApiError('Too many attempts. Please wait a moment.', 429);
      }
      const data = await res.json().catch(() => ({}));
      throw new ApiError(data.error || 'Could not verify room', res.status);
    }

    const data = (await res.json().catch(() => null)) as RoomInfoResponse | null;
    if (
      !data ||
      data.roomCode !== normalized ||
      (data.mode !== undefined && data.mode !== 'private' && data.mode !== 'group') ||
      !isFiniteNumber(data.participantCount) ||
      !isFiniteNumber(data.maxParticipants) ||
      typeof data.isFull !== 'boolean' ||
      typeof data.isExpired !== 'boolean' ||
      !isFiniteNumber(data.createdAt) ||
      !isFiniteNumber(data.expiresAt)
    ) {
      throw new ApiError('Room server returned an invalid response.', res.status);
    }
    return data;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError('Unable to connect to room server.');
  }
}

/**
 * Resolves the appropriate WebSocket URL based on current origin or configured base URL.
 */
export function getWebSocketUrl(code: string): string {
  const normalized = normalizeRoomCode(code);
  const base = getApiBaseUrl();

  if (base) {
    const wsBase = base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    return `${wsBase}/api/rooms/${normalized}/ws`;
  }

  if (typeof window === 'undefined') {
    return `${DEFAULT_PRODUCTION_URL.replace(/^https:/, 'wss:')}/api/rooms/${normalized}/ws`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/api/rooms/${normalized}/ws`;
}

/** Code-as-room: create the typed code as a group room if it does not exist. */
export async function ensureRoom(code: string): Promise<void> {
  const normalized = normalizeRoomCode(code);
  const base = getApiBaseUrl();
  const res = await fetchWithTimeout(`${base}/api/rooms/${normalized}/ensure`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ mode: 'group' }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(data.error || 'Could not open chat', res.status);
  }
}

/** Stored reactions: emoji -> lowercase usernames. Drop anything else. */
export function sanitizeReactions(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [emoji, ids] of Object.entries(raw as Record<string, unknown>).slice(0, 6)) {
    if (!Array.isArray(ids)) continue;
    const kept = ids.filter((id): id is string => typeof id === 'string' && id.length <= 64).slice(0, 1000);
    if (kept.length) out[emoji.slice(0, 16)] = kept;
  }
  return out;
}
export interface HistoryEntry { receipts?: ReceiptMap; messageId: string; senderId: string; senderName: string; plainText: string | null; timestamp: number; storedAt?: number; attachment?: StoredAttachmentMeta | null; attachments?: StoredAttachmentMeta[]; isVoiceNote?: boolean; voiceDurationSec?: number; isEdited?: boolean; deleted?: boolean; isPinned?: boolean; reactions?: Record<string, string[]>; historyEpoch?: number; forwardedFrom?: string | null; replyTo?: { id: string; messageId?: string; senderName: string; snippet?: string; isFile?: boolean; fileName?: string } | null }
export interface HistoryPage { messages: HistoryEntry[]; hasMore: boolean; nextCursor: string | null; historyEpoch?: number; members?: string[]; readReceiptsOn?: boolean }

/** Stored chat history (word-to-word), newest page first via cursor:
 *  pass limit for the latest page, then before=nextCursor to walk
 *  older. Without limit the server returns the full stored history. */
export interface SearchHit { messageId: string; senderName: string; timestamp: number; snippet: string; attachmentNames: string[] }
/** Server-side full-history + attachment search (cloud chats).
 *  Spoiler-safe on the server; encrypted rooms reject with 400. */
export async function searchRoomMessages(code: string, q: string): Promise<{ results: SearchHit[]; total: number }> {
  const normalized = normalizeRoomCode(code);
  const base = getApiBaseUrl();
  const res = await fetchWithTimeout(`${base}/api/rooms/${normalized}/search?q=${encodeURIComponent(q)}&limit=30`, {
    method: 'GET', credentials: 'include', headers: { ...authHeaders() },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new ApiError(data.error || 'Search failed', res.status);
  }
  const data = await res.json().catch(() => null) as { results?: unknown[]; total?: unknown } | null;
  const results = (Array.isArray(data?.results) ? data.results : [])
    .filter((r): r is SearchHit => Boolean(r) && typeof r === 'object'
      && typeof (r as SearchHit).messageId === 'string'
      && typeof (r as SearchHit).snippet === 'string');
  return { results, total: isFiniteNumber(data?.total) ? data.total : results.length };
}
export async function getRoomHistory(code: string, opts?: { limit?: number; before?: string }): Promise<HistoryPage> {
  const normalized = normalizeRoomCode(code);
  const base = getApiBaseUrl();
  const params = new URLSearchParams();
  if (opts?.limit) params.set('limit', String(opts.limit));
  if (opts?.before) params.set('before', opts.before);
  const query = params.toString();
  const res = await fetchWithTimeout(`${base}/api/rooms/${normalized}/history${query ? `?${query}` : ''}`, {
    method: 'GET',
    credentials: 'include',
    headers: { ...authHeaders() },
  });
  // Auth/permission failure is NOT the same as empty history — surface it.
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new ApiError(data.error || 'Could not load chat history', res.status);
  }
  const data = await res.json().catch(() => null) as { messages?: unknown[]; hasMore?: unknown; nextCursor?: unknown; historyEpoch?: unknown; members?: unknown; readReceiptsOn?: unknown } | null;
  if (!data || !Array.isArray(data.messages)) {
    throw new ApiError('History server returned an invalid response.', res.status);
  }
  const messages = data.messages.filter((m): m is HistoryEntry =>
    !!m && typeof m === 'object' &&
    typeof (m as {messageId?: unknown}).messageId === 'string' &&
    typeof (m as {senderId?: unknown}).senderId === 'string' &&
    typeof (m as {senderName?: unknown}).senderName === 'string' &&
    (typeof (m as {plainText?: unknown}).plainText === 'string' || (m as {deleted?: unknown}).deleted === true) &&
    isFiniteNumber((m as {timestamp?: unknown}).timestamp))
    .map((m) => ({
      ...m,
      timestamp: m.storedAt && Math.abs(m.storedAt - m.timestamp) > 30 * 24 * 3600_000 ? m.storedAt : m.timestamp,
      isPinned: m.isPinned === true,
      reactions: sanitizeReactions(m.reactions),
      // Tri-state preserved: string origin / null new-era / undefined legacy.
      forwardedFrom: normalizeForwardedFrom(m.forwardedFrom),
      // Receipts ride only on own messages (server strips the rest).
      receipts: m.receipts !== undefined ? sanitizeReceipts(m.receipts) : undefined,
    }));
  return {
    messages,
    hasMore: data.hasMore === true,
    nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    historyEpoch: typeof data.historyEpoch === 'number' && Number.isInteger(data.historyEpoch) && data.historyEpoch >= 0 ? data.historyEpoch : undefined,
    members: Array.isArray(data.members)
      ? data.members.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase()).slice(0, 1000)
      : undefined,
    readReceiptsOn: typeof data.readReceiptsOn === 'boolean' ? data.readReceiptsOn : undefined,
  };
}

export interface ChatGroup { id: string; name: string; createdBy: string; members: string[]; memberCount?: number; roomCode: string; admins?: string[]; onlyAdminsPost?: boolean; topics?: string[]; inviteCode?: string; visibility?: 'public' | 'private'; banned?: string[] }
async function apiJson(path: string, init?: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchWithTimeout(`${getApiBaseUrl()}${path}`, {
      ...init,
      // Cookie session on web (incl. cross-origin VITE_API_BASE_URL builds);
      // Bearer token additionally on native. Caller headers can add to,
      // but never replace, the auth/content headers.
      credentials: 'include',
      headers: {
        ...(init?.headers as Record<string, string> | undefined),
        'Content-Type': 'application/json',
        ...authHeaders(),
      },
    });
  } catch {
    throw new ApiError('Network error. Check connection.');
  }
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (data as { error?: unknown })?.error;
    // Bot routes use { error: { code, message } }; account routes use
    // { error: "text" }. Surface either, never "[object Object]".
    const text = typeof message === 'string' ? message
      : isRecord(message) && typeof message.message === 'string' ? message.message
      : 'Request failed';
    throw new ApiError(text, res.status);
  }
  return data;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function requireRoomCode(data: unknown): string {
  const roomCode = isRecord(data) ? data.roomCode : undefined;
  if (typeof roomCode !== 'string' || !roomCode) {
    throw new ApiError('Server returned an invalid response (no room code).');
  }
  return roomCode;
}
function asGroup(v: unknown): ChatGroup | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.name !== 'string') return null;
  return {
    id: v.id,
    name: v.name,
    createdBy: typeof v.createdBy === 'string' ? v.createdBy : '',
    members: stringArray(v.members),
    // Non-members get an empty members list + the real count.
    memberCount: typeof v.memberCount === 'number' ? v.memberCount : stringArray(v.members).length,
    roomCode: typeof v.roomCode === 'string' ? v.roomCode : '',
    admins: stringArray(v.admins),
    onlyAdminsPost: Boolean(v.onlyAdminsPost),
    topics: stringArray(v.topics),
    inviteCode: typeof v.inviteCode === 'string' ? v.inviteCode : undefined,
    visibility: v.visibility === 'private' ? 'private' : 'public',
    banned: stringArray(v.banned),
  };
}
function asChannel(v: unknown): ChatChannel | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.name !== 'string') return null;
  return {
    id: v.id,
    name: v.name,
    owner: typeof v.owner === 'string' ? v.owner : '',
    subscribers: stringArray(v.subscribers),
    subscriberCount: typeof v.subscriberCount === 'number' ? v.subscriberCount : stringArray(v.subscribers).length,
    roomCode: typeof v.roomCode === 'string' ? v.roomCode : '',
  };
}
const getInflight = new Map<string, Promise<unknown>>();
const getShortCache = new Map<string, { at: number; data: unknown }>();
function cacheScope(): string {
  try { return (safeGet('local', 'voidchat-user') || 'anon').toLowerCase(); } catch { return 'anon'; }
}
function apiGetCoalesced<T>(key: string, fetcher: () => Promise<T>, ttlMs = 1500): Promise<T> {
  const scopedKey = `${cacheScope()}:${key}`;
  const cached = getShortCache.get(scopedKey);
  if (cached && Date.now() - cached.at < ttlMs) return Promise.resolve(cached.data as T);
  const pending = getInflight.get(scopedKey);
  if (pending) return pending as Promise<T>;
  const req = fetcher().then((data) => {
    getShortCache.set(scopedKey, { at: Date.now(), data });
    return data;
  });
  getInflight.set(scopedKey, req);
  return req.finally(() => {
    if (getInflight.get(scopedKey) === req) getInflight.delete(scopedKey);
  });
}
function invalidateApiCache(prefix?: string): void {
  if (!prefix) { getShortCache.clear(); return; }
  const needle = `:${prefix}`;
  for (const k of getShortCache.keys()) {
    if (k.includes(needle)) getShortCache.delete(k);
  }
}

export async function listUsers(q = ''): Promise<string[]> {
  const data = await apiJson(`/api/users?q=${encodeURIComponent(q)}`);
  return stringArray(isRecord(data) ? data.users : undefined);
}
export async function listGroups(): Promise<ChatGroup[]> {
  return apiGetCoalesced('groups', async () => {
    const data = await apiJson('/api/groups');
    const groups = isRecord(data) && Array.isArray(data.groups) ? data.groups : [];
    return groups.map(asGroup).filter((g): g is ChatGroup => g !== null);
  });
}
// Identity always comes from the session token server-side; the legacy
// identity parameters below are kept only so existing UI callers compile.
export async function createGroup(name: string, _createdBy?: string, opts?: { visibility?: 'public' | 'private'; requestId?: string }): Promise<ChatGroup> {
  const data = await apiJson('/api/groups', { method: 'POST', body: JSON.stringify({ name, visibility: opts?.visibility, requestId: opts?.requestId }) });
  const group = asGroup(isRecord(data) ? data.group : undefined);
  if (!group) throw new ApiError('Server returned an invalid response (no group).');
  invalidateApiCache('groups');
  return group;
}
export async function openPersonal(_me: string, other: string): Promise<string> {
  return requireRoomCode(await apiJson('/api/personal', { method: 'POST', body: JSON.stringify({ other }) }));
}
export async function openGroup(group: ChatGroup, _username?: string): Promise<string> {
  // Discovery rows carry no roomCode (non-member view strips it); the
  // join response is where the real code comes from.
  let roomCode = group.roomCode;
  try {
    const data = await apiJson('/api/groups/join', { method: 'POST', body: JSON.stringify({ id: group.id, inviteCode: group.inviteCode }) });
    const joined = asGroup(isRecord(data) ? data.group : undefined);
    if (joined?.roomCode) roomCode = joined.roomCode;
    invalidateApiCache('groups');
  } catch (err) {
    // Join failure is only non-fatal when we already hold the room code
    // (already a member); otherwise surface it instead of opening blind.
    if (!roomCode) throw err;
  }
  return requireRoomCode(await apiJson('/api/group-open', { method: 'POST', body: JSON.stringify({ roomCode }) }));
}

/** Phase 2: channels (broadcast) + Saved Messages. */
export interface ChatChannel { id: string; name: string; owner: string; subscribers: string[]; subscriberCount?: number; roomCode: string }
export async function listChannels(q = ''): Promise<ChatChannel[]> {
  return apiGetCoalesced(`channels:${q}`, async () => {
    const data = await apiJson(`/api/channels?q=${encodeURIComponent(q)}`);
    const channels = isRecord(data) && Array.isArray(data.channels) ? data.channels : [];
    return channels.map(asChannel).filter((c): c is ChatChannel => c !== null);
  });
}
export async function createChannel(name: string, _createdBy?: string, opts?: { requestId?: string }): Promise<ChatChannel> {
  const data = await apiJson('/api/channels', { method: 'POST', body: JSON.stringify({ name, requestId: opts?.requestId }) });
  const channel = asChannel(isRecord(data) ? data.channel : undefined);
  if (!channel) throw new ApiError('Server returned an invalid response (no channel).');
  invalidateApiCache('channels:');
  return channel;
}
export async function openChannel(channel: ChatChannel, _username?: string): Promise<string> {
  let roomCode = channel.roomCode;
  try {
    const data = await apiJson('/api/channels/subscribe', { method: 'POST', body: JSON.stringify({ id: channel.id }) });
    const joined = asChannel(isRecord(data) ? data.channel : undefined);
    if (joined?.roomCode) roomCode = joined.roomCode;
    invalidateApiCache('channels:');
  } catch (err) {
    if (!roomCode) throw err;
  }
  return requireRoomCode(await apiJson('/api/channel-open', { method: 'POST', body: JSON.stringify({ roomCode }) }));
}
export async function openSavedMessages(_me?: string): Promise<string> {
  return requireRoomCode(await apiJson('/api/saved', { method: 'POST', body: '{}' }));
}
export interface SavedPreview {
  messageId: string; text: string; timestamp: number;
  isVoiceNote?: boolean; voiceDurationSec?: number;
  attachment?: { name: string; type: string } | null;
}
/** Last Saved note from the server, so the chat list preview is right
 *  even on a device that never opened Saved. Null = no saved note. */
export async function getSavedPreview(): Promise<SavedPreview | null> {
  const data = await apiJson('/api/saved/preview') as { preview?: SavedPreview | null };
  const pv = data?.preview;
  if (!pv || typeof pv.timestamp !== 'number' || !pv.timestamp) return null;
  return pv;
}
export interface InboxPreview extends SavedPreview { senderName: string; forwardedFrom?: string | null; unread?: number; unreadCapped?: boolean }
/**
 * Server inbox summary: last-message preview per joined cloud chat
 * (saved/group/channel/personal), keyed like the chat-list entries.
 * Personal peers merge the server registry (every device, v1.2.30)
 * with the device-known list sent here; the server still enforces
 * room membership per chat. Shape-validated — a malformed entry is
 * dropped, never rendered.
 */
export async function getInboxPreviews(personalPeers: string[] = []): Promise<{ previews: Record<string, InboxPreview>; personalPeers: string[] }> {
  const peers = [...new Set(personalPeers.map((u) => u.trim().toLowerCase())
    .filter((u) => /^[a-z0-9_]{3,24}$/.test(u)))].slice(0, 50);
  const qs = peers.length ? `?personal=${peers.map(encodeURIComponent).join(',')}` : '';
  const data = await apiJson(`/api/inbox${qs}`) as { previews?: unknown; personalPeers?: unknown };
  const out: Record<string, InboxPreview> = {};
  if (!data?.previews || typeof data.previews !== 'object' || Array.isArray(data.previews)) return { previews: out, personalPeers: [] };
  for (const [key, value] of Object.entries(data.previews as Record<string, unknown>)) {
    if (!/^(saved|group:[A-Za-z0-9_-]+|channel:[A-Za-z0-9_-]+|personal:[a-z0-9_]{3,24})$/.test(key)) continue;
    if (!value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    if (typeof v.timestamp !== 'number' || !Number.isFinite(v.timestamp) || !v.timestamp) continue;
    const att = (v.attachment && typeof v.attachment === 'object')
      ? v.attachment as { name?: unknown; type?: unknown } : null;
    out[key] = {
      messageId: typeof v.messageId === 'string' ? v.messageId : '',
      senderName: typeof v.senderName === 'string' ? v.senderName.slice(0, 60) : '',
      text: typeof v.text === 'string' ? v.text.slice(0, 200) : '',
      timestamp: v.timestamp,
      isVoiceNote: v.isVoiceNote === true,
      voiceDurationSec: typeof v.voiceDurationSec === 'number' ? v.voiceDurationSec : undefined,
      attachment: att ? {
        name: typeof att.name === 'string' ? att.name.slice(0, 120) : 'file',
        type: typeof att.type === 'string' ? att.type.slice(0, 80) : '',
      } : null,
      forwardedFrom: typeof v.forwardedFrom === 'string' ? v.forwardedFrom.slice(0, 60) : null,
      unread: typeof v.unread === 'number' && Number.isInteger(v.unread) && v.unread >= 0 ? Math.min(v.unread, 999) : undefined,
      unreadCapped: v.unreadCapped === true,
    };
  }
  const serverPeers = (Array.isArray(data.personalPeers) ? data.personalPeers : [])
    .filter((u): u is string => typeof u === 'string' && /^[A-Za-z0-9_]{3,24}$/.test(u))
    .slice(0, 50);
  return { previews: out, personalPeers: serverPeers };
}
/** Server read marker (v1.2.30): viewing a cloud chat records how far
 *  it was read, so unread badges sync across devices. Fire-and-forget
 *  from the chat view; the server keeps it monotonic. */
export async function markChatRead(key: string, ts: number): Promise<void> {
  if (!key || !ts) return;
  await apiJson('/api/read-marker', { method: 'POST', body: JSON.stringify({ key, ts }) });
}
/** Stored post: channel post/comment or Saved Messages note (no peer needed). */
export type PostAttachment =
  | { name: string; size: number; type: string; dataUrl: string }
  | { uploadId: string };
export async function postStoredMessage(roomCode: string, body: { messageId: string; senderId: string; senderName: string; text: string; timestamp: number; attachment?: PostAttachment; attachments?: PostAttachment[]; isVoiceNote?: boolean; voiceDurationSec?: number; replyToId?: string }): Promise<{ duplicate: boolean; timestamp?: number }> {
  const { messageId, text, timestamp, attachment, attachments, isVoiceNote, voiceDurationSec, replyToId } = body;
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/post`, {
    method: 'POST',
    body: JSON.stringify({ messageId, text, timestamp, attachment, attachments, isVoiceNote, voiceDurationSec, replyToId }),
  }) as { duplicate?: unknown; timestamp?: unknown };
  return {
    duplicate: data.duplicate === true,
    timestamp: typeof data.timestamp === 'number' ? data.timestamp : undefined,
  };
}

/** Delivery/read receipt over HTTP (v1.2.60) — fallback when the
 *  socket is down; the WS stored-receipt frame is the fast path.
 *  Cursor semantics: covers messageId and everything older. */
export async function postReceipt(roomCode: string, kind: 'delivered' | 'read', messageId: string): Promise<void> {
  await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/receipts`, {
    method: 'POST',
    body: JSON.stringify({ kind, messageId }),
  });
}

/** Server-verified forward (v1.2.38): the client names the source
 *  chat + message and the target chat; the server reads the source
 *  message itself and derives the text and "Forwarded from" origin,
 *  so neither can be faked. Stored (cloud) source chats only —
 *  encrypted-room text exists only on devices, so those forwards go
 *  as plain posts without a label. */
export async function forwardStoredMessage(sourceRoomCode: string, targetRoomCode: string, sourceMessageId: string, messageId: string): Promise<void> {
  await apiJson('/api/forward', {
    method: 'POST',
    body: JSON.stringify({
      sourceRoomCode: normalizeRoomCode(sourceRoomCode),
      targetRoomCode: normalizeRoomCode(targetRoomCode),
      sourceMessageId, messageId,
    }),
  });
}

/** Server-scheduled messages (v1.2.37): stored chats only — the room
 *  DO alarm posts at the chosen time even with the app closed. */
export interface ServerScheduled { id: string; text: string; at: number }
export async function scheduleServerMessage(roomCode: string, id: string, text: string, at: number): Promise<void> {
  await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/schedule`, {
    method: 'POST', body: JSON.stringify({ id, text, at }),
  });
}
export async function listServerScheduled(roomCode: string): Promise<ServerScheduled[]> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/scheduled`, { method: 'GET' }) as { scheduled?: unknown };
  if (!Array.isArray(data.scheduled)) return [];
  return data.scheduled.filter((i): i is ServerScheduled =>
    !!i && typeof i === 'object' &&
    typeof (i as { id?: unknown }).id === 'string' &&
    typeof (i as { text?: unknown }).text === 'string' &&
    isFiniteNumber((i as { at?: unknown }).at)).slice(0, 20);
}
export async function cancelServerScheduled(roomCode: string, id: string): Promise<void> {
  await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/schedule-cancel`, {
    method: 'POST', body: JSON.stringify({ id }),
  });
}

/** Stored delete-for-everyone / edit: server tombstone/edit, survives reload. */
export async function deleteStoredMessage(roomCode: string, messageId: string): Promise<void> {
  await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/delete-message`, {
    method: 'POST', body: JSON.stringify({ messageId }),
  });
}
export async function editStoredMessage(roomCode: string, messageId: string, text: string): Promise<void> {
  await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/edit-message`, {
    method: 'POST', body: JSON.stringify({ messageId, text }),
  });
}

/** Stored pin/reaction: persisted server-side, returns canonical meta. */
export async function pinStoredMessage(roomCode: string, messageId: string, isPinned: boolean): Promise<{ isPinned: boolean; reactions: Record<string, string[]> }> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/pin`, {
    method: 'POST', body: JSON.stringify({ messageId, isPinned }),
  }) as { isPinned?: unknown; reactions?: unknown };
  return { isPinned: data.isPinned === true, reactions: sanitizeReactions(data.reactions) };
}
/** Every pinned message in the room, not just the loaded page. */
export async function getPinnedMessages(roomCode: string): Promise<{ pins: HistoryEntry[]; historyEpoch?: number }> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/pinned`, { method: 'GET' }) as { messages?: unknown; historyEpoch?: unknown };
  const historyEpoch = typeof data?.historyEpoch === 'number' && Number.isInteger(data.historyEpoch) ? data.historyEpoch : undefined;
  if (!Array.isArray(data.messages)) return { pins: [], historyEpoch };
  const pins = data.messages.filter((m): m is HistoryEntry =>
    !!m && typeof m === 'object' &&
    typeof (m as { messageId?: unknown }).messageId === 'string' &&
    typeof (m as { senderName?: unknown }).senderName === 'string' &&
    isFiniteNumber((m as { timestamp?: unknown }).timestamp))
    .map((m) => ({ ...m, senderId: typeof m.senderId === 'string' ? m.senderId : '', plainText: typeof m.plainText === 'string' ? m.plainText : null, isPinned: true, reactions: sanitizeReactions(m.reactions), forwardedFrom: normalizeForwardedFrom(m.forwardedFrom) }))
    .slice(-100);
  return { pins, historyEpoch };
}
export async function reactStoredMessage(roomCode: string, messageId: string, emoji: string, action: 'add' | 'remove'): Promise<{ isPinned: boolean; reactions: Record<string, string[]> }> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/react`, {
    method: 'POST', body: JSON.stringify({ messageId, emoji, action }),
  }) as { isPinned?: unknown; reactions?: unknown };
  return { isPinned: data.isPinned === true, reactions: sanitizeReactions(data.reactions) };
}
/** Delete-for-me: server tombstone, hidden only in my history. */
export async function deleteForMeStoredMessage(roomCode: string, messageId: string): Promise<void> {
  await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/delete-for-me`, {
    method: 'POST', body: JSON.stringify({ messageId }),
  });
}

/** Clear history / delete chat: server wipes stored messages + files. */
export async function clearChatHistory(roomCode: string): Promise<number | undefined> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/clear-history`, { method: 'POST', body: JSON.stringify({}) }) as { historyEpoch?: unknown };
  return typeof data?.historyEpoch === 'number' && Number.isInteger(data.historyEpoch) ? data.historyEpoch : undefined;
}

/** Delete chat sync (v1.2.32): drop my server registry row + read
 * marker for this peer and forget the device-known row, so the chat
 * does not resurrect in the list on this or any other device. The
 * peer's own list is untouched; re-opening the chat re-registers it. */
export async function removePersonalChat(username: string, peer: string): Promise<void> {
  await apiJson('/api/personal/remove', { method: 'POST', body: JSON.stringify({ peer }) });
  const key = `voidchat-opened-personal-${username.toLowerCase()}`;
  try {
    const v = JSON.parse(safeGet('local', key) || '[]') as unknown;
    if (Array.isArray(v)) {
      safeSet('local', key, JSON.stringify(v.filter((x) => typeof x === 'string' && x.toLowerCase() !== peer.toLowerCase())));
    }
  } catch { /* device list is a cache; server row is already gone */ }
  try { window.dispatchEvent(new CustomEvent('voidchat-personal-removed', { detail: peer.toLowerCase() })); } catch { /* non-browser */ }
}

/** Same-origin streaming URL for a binary attachment (Range playback
 *  + download). The session cookie rides along; native uses the
 *  production origin. */
export function attachmentStreamUrl(roomCode: string, ref: string, download = false): string {
  return `${getApiBaseUrl()}/api/rooms/${normalizeRoomCode(roomCode)}/attachment-stream?ref=${encodeURIComponent(ref)}${download ? '&download=1' : ''}`;
}

/** Raw fetch for chunked uploads: longer timeout than apiJson (a
 *  1 MiB chunk on a slow link), auth headers included. Throws
 *  ApiError with the server's message on non-2xx. */
export async function uploadFetch(path: string, init: RequestInit, timeoutMs = 120_000): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${getApiBaseUrl()}${path}`, {
      ...init,
      signal: controller.signal,
      credentials: 'include',
      headers: { ...authHeaders(), ...(init.headers as Record<string, string> || {}) },
    });
  } catch {
    throw new ApiError('Network error during upload. Check connection.');
  } finally {
    clearTimeout(timer);
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(typeof data.error === 'string' ? data.error : `Upload failed (${res.status})`, res.status);
  }
  return data;
}

export async function getStoredAttachment(roomCode: string, ref: string, chunks: number): Promise<string> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/attachment?ref=${encodeURIComponent(ref)}&chunks=${chunks}`, { method: 'GET' }) as { dataUrl?: string };
  if (!data.dataUrl) throw new Error('Attachment missing');
  return data.dataUrl;
}

/** Phase 3: polls. */
export interface ChatPoll { id: string; question: string; options: string[]; votes: number[]; voters: Record<string, number>; createdBy: string; version: number }
function asPoll(v: unknown): ChatPoll | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.question !== 'string') return null;
  return {
    id: v.id,
    question: v.question,
    options: stringArray(v.options),
    votes: Array.isArray(v.votes) ? v.votes.map((n) => (isFiniteNumber(n) ? n : 0)) : [],
    voters: isRecord(v.voters)
      ? Object.fromEntries(Object.entries(v.voters).filter(([, n]) => isFiniteNumber(n)) as Array<[string, number]>)
      : {},
    createdBy: typeof v.createdBy === 'string' ? v.createdBy : '',
    version: isFiniteNumber(v.version) ? v.version : 0,
  };
}
export async function createPoll(roomCode: string, question: string, options: string[], _senderName?: string, _senderId?: string, requestId?: string): Promise<ChatPoll> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/poll`, { method: 'POST', body: JSON.stringify({ question, options, requestId }) });
  const poll = asPoll(isRecord(data) ? data.poll : undefined);
  if (!poll) throw new ApiError('Server returned an invalid response (no poll).');
  invalidatePolls(roomCode);
  return poll;
}
export async function votePoll(roomCode: string, pollId: string, option: number, _username?: string): Promise<ChatPoll> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/poll-vote`, { method: 'POST', body: JSON.stringify({ pollId, option }) });
  const poll = asPoll(isRecord(data) ? data.poll : undefined);
  if (!poll) throw new ApiError('Server returned an invalid response (no poll).');
  invalidatePolls(roomCode);
  return poll;
}
// Every PollCard mounts its own fetch; without coalescing a chat with
// 30 polls fires 30 identical /polls requests and exhausts the rate
// bucket. One in-flight request + 5s cache per room; vote/create and
// forced refetch (WS reconnect) bypass.
const pollsCache = new Map<string, { at: number; polls: ChatPoll[] }>();
const pollsInflight = new Map<string, Promise<ChatPoll[]>>();
export async function listPolls(roomCode: string, force = false): Promise<ChatPoll[]> {
  const code = normalizeRoomCode(roomCode);
  if (!force) {
    const hit = pollsCache.get(code);
    if (hit && Date.now() - hit.at < 5000) return hit.polls;
  }
  // Force skips the cache but still joins an in-flight request: it is
  // already fresh, and 20 cards refetching on reconnect must not fire
  // 20 identical /polls requests.
  const pending = pollsInflight.get(code);
  if (pending) return pending;
  const req = (async () => {
    const data = await apiJson(`/api/rooms/${code}/polls`);
    const polls = isRecord(data) && Array.isArray(data.polls) ? data.polls : [];
    const parsed = polls.map(asPoll).filter((p): p is ChatPoll => p !== null);
    pollsCache.set(code, { at: Date.now(), polls: parsed });
    return parsed;
  })();
  pollsInflight.set(code, req);
  try { return await req; } finally { if (pollsInflight.get(code) === req) pollsInflight.delete(code); }
}
function invalidatePolls(roomCode: string): void { pollsCache.delete(normalizeRoomCode(roomCode)); }

/** Approval cards (v1.2.59): Muse-style Approve/Reject/Request
 *  changes. First decision by someone other than the creator is
 *  final; the server enforces it, the card only renders state. */
export type ApprovalAction = 'approve' | 'reject' | 'changes';
export interface ApprovalDecision { action: ApprovalAction; by: string; at: number; note: string }
export interface ChatApproval {
  id: string; title: string; detail: string; link: string;
  createdBy: string; createdAt: number;
  decision: ApprovalDecision | null; version: number;
}
function asApproval(v: unknown): ChatApproval | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.title !== 'string') return null;
  const d = isRecord(v.decision) ? v.decision : null;
  const action = d && (d.action === 'approve' || d.action === 'reject' || d.action === 'changes') ? d.action : null;
  return {
    id: v.id,
    title: v.title,
    detail: typeof v.detail === 'string' ? v.detail : '',
    link: typeof v.link === 'string' && /^https?:\/\//.test(v.link) ? v.link : '',
    createdBy: typeof v.createdBy === 'string' ? v.createdBy : '',
    createdAt: isFiniteNumber(v.createdAt) ? v.createdAt : 0,
    decision: d && action ? {
      action,
      by: typeof d.by === 'string' ? d.by : '',
      at: isFiniteNumber(d.at) ? d.at : 0,
      note: typeof d.note === 'string' ? d.note : '',
    } : null,
    version: isFiniteNumber(v.version) ? v.version : 0,
  };
}
export async function createApproval(roomCode: string, title: string, detail: string, link: string, requestId?: string): Promise<ChatApproval> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/approval`, { method: 'POST', body: JSON.stringify({ title, detail, link, requestId }) });
  const approval = asApproval(isRecord(data) ? data.approval : undefined);
  if (!approval) throw new ApiError('Server returned an invalid response (no approval).');
  invalidateApprovals(roomCode);
  return approval;
}
export async function decideApproval(roomCode: string, approvalId: string, action: ApprovalAction, note = ''): Promise<ChatApproval> {
  const data = await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/approval-decide`, { method: 'POST', body: JSON.stringify({ approvalId, action, note }) });
  const approval = asApproval(isRecord(data) ? data.approval : undefined);
  if (!approval) throw new ApiError('Server returned an invalid response (no approval).');
  invalidateApprovals(roomCode);
  return approval;
}
// Same coalescing as polls: many cards, one in-flight list request.
const approvalsCache = new Map<string, { at: number; approvals: ChatApproval[] }>();
const approvalsInflight = new Map<string, Promise<ChatApproval[]>>();
export async function listApprovals(roomCode: string, force = false): Promise<ChatApproval[]> {
  const code = normalizeRoomCode(roomCode);
  if (!force) {
    const hit = approvalsCache.get(code);
    if (hit && Date.now() - hit.at < 5000) return hit.approvals;
  }
  const pending = approvalsInflight.get(code);
  if (pending) return pending;
  const req = (async () => {
    const data = await apiJson(`/api/rooms/${code}/approvals`);
    const approvals = isRecord(data) && Array.isArray(data.approvals) ? data.approvals : [];
    const parsed = approvals.map(asApproval).filter((a): a is ChatApproval => a !== null);
    approvalsCache.set(code, { at: Date.now(), approvals: parsed });
    return parsed;
  })();
  approvalsInflight.set(code, req);
  try { return await req; } finally { if (approvalsInflight.get(code) === req) approvalsInflight.delete(code); }
}
function invalidateApprovals(roomCode: string): void { approvalsCache.delete(normalizeRoomCode(roomCode)); }


/** Phase 4: profile / privacy / blocked / sessions / 2FA. */
export interface Profile { username: string; displayName: string; bio: string; photo: string; emojiStatus: string; privacy: { lastSeen: string; photo: string; readReceipts: boolean }; blocked: string[]; totpEnabled: boolean; recoveryCodesRemaining: number; email: string; emailPending: string; emailServiceConfigured?: boolean; isAdmin?: boolean }
export type ReportReason = 'spam' | 'harassment' | 'inappropriate' | 'scam' | 'other';
export interface UserReport {
  id: string; reporter: string; target: string; reason: ReportReason;
  detail: string; roomCode: string; messageId: string;
  status: 'open' | 'resolved' | 'dismissed'; createdAt: number;
  resolvedBy?: string; resolvedAt?: number;
}
export async function reportUser(body: { target: string; reason: ReportReason; detail?: string; roomCode?: string; messageId?: string }): Promise<{ ok: boolean; duplicate?: boolean }> {
  const data = await apiJson('/api/reports', { method: 'POST', body: JSON.stringify(body) });
  return { ok: isRecord(data) && data.ok === true, duplicate: isRecord(data) && data.duplicate === true };
}
export async function listReports(): Promise<UserReport[]> {
  const data = await apiJson('/api/reports');
  const reports = isRecord(data) && Array.isArray(data.reports) ? data.reports : [];
  return reports.filter((r): r is UserReport => isRecord(r) && typeof r.id === 'string');
}
export async function resolveReport(id: string, status: 'resolved' | 'dismissed'): Promise<void> {
  await apiJson('/api/reports/resolve', { method: 'POST', body: JSON.stringify({ id, status }) });
}
export async function getProfile(): Promise<Profile> {
  return apiGetCoalesced('profile', async () => {
    const data = await apiJson('/api/profile');
    const p = isRecord(data) ? data.profile : undefined;
    if (!isRecord(p) || typeof p.username !== 'string') {
      throw new ApiError('Server returned an invalid response (no profile).');
    }
    return {
      username: p.username,
      displayName: typeof p.displayName === 'string' ? p.displayName : p.username,
      bio: typeof p.bio === 'string' ? p.bio : '',
      photo: typeof p.photo === 'string' ? p.photo : '',
      emojiStatus: typeof p.emojiStatus === 'string' ? p.emojiStatus : '',
      privacy: isRecord(p.privacy)
        ? {
            lastSeen: typeof p.privacy.lastSeen === 'string' ? p.privacy.lastSeen : 'everyone',
            photo: typeof p.privacy.photo === 'string' ? p.privacy.photo : 'everyone',
            readReceipts: p.privacy.readReceipts !== false,
          }
        : { lastSeen: 'everyone', photo: 'everyone', readReceipts: true },
      blocked: stringArray(p.blocked),
      totpEnabled: Boolean(p.totpEnabled),
      recoveryCodesRemaining: isFiniteNumber(p.recoveryCodesRemaining) ? p.recoveryCodesRemaining : 0,
      email: typeof p.email === 'string' ? p.email : '',
      emailPending: typeof p.emailPending === 'string' ? p.emailPending : '',
      emailServiceConfigured: p.emailServiceConfigured === true,
      isAdmin: p.isAdmin === true,
    };
  });
}
export async function updateProfile(body: Record<string, unknown>): Promise<void> {
  await apiJson('/api/profile', { method: 'POST', body: JSON.stringify(body) });
  invalidateApiCache('profile');
}
export async function listSessions(): Promise<Array<{id:string;createdAt:number;current?:boolean}>> {
  return apiGetCoalesced('sessions', async () => {
    const data = await apiJson('/api/sessions');
    const sessions = isRecord(data) && Array.isArray(data.sessions) ? data.sessions : [];
    return sessions.filter(
      (x): x is { id: string; createdAt: number; current?: boolean } =>
        isRecord(x) && typeof x.id === 'string' && isFiniteNumber(x.createdAt)
    );
  });
}
export async function changePassword(currentPassword: string, newPassword: string): Promise<{revoked:number}> {
  const data = await apiJson('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
  invalidateApiCache('sessions');
  return { revoked: isRecord(data) && isFiniteNumber(data.revoked) ? data.revoked : 0 };
}
export async function revokeSessions(): Promise<void> { await apiJson('/api/sessions/revoke', { method: 'POST', body: '{}' }); invalidateApiCache(); }
export async function revokeOtherSessions(password: string): Promise<{revoked:number}> {
  const data = await apiJson('/api/sessions/revoke-others', { method: 'POST', body: JSON.stringify({ password }) });
  invalidateApiCache('sessions');
  return { revoked: isRecord(data) && isFiniteNumber(data.revoked) ? data.revoked : 0 };
}
export async function setup2fa(password: string, code?: string): Promise<{secret:string;otpauth:string}> {
  const data = await apiJson('/api/2fa/setup', { method: 'POST', body: JSON.stringify({ password, ...(code ? { code } : {}) }) });
  if (!isRecord(data) || typeof data.secret !== 'string' || typeof data.otpauth !== 'string') {
    throw new ApiError('Server returned an invalid response (no 2FA secret).');
  }
  return { secret: data.secret, otpauth: data.otpauth };
}
export async function enable2fa(code: string, password: string): Promise<{ recoveryCodes: string[] }> {
  const data = await apiJson('/api/2fa/enable', { method: 'POST', body: JSON.stringify({ code, password }) });
  return { recoveryCodes: isRecord(data) ? stringArray(data.recoveryCodes) : [] };
}
export async function regenerateRecoveryCodes(code: string, password: string): Promise<{ recoveryCodes: string[] }> {
  const data = await apiJson('/api/2fa/recovery/regenerate', { method: 'POST', body: JSON.stringify({ code, password }) });
  return { recoveryCodes: isRecord(data) ? stringArray(data.recoveryCodes) : [] };
}
export async function disable2fa(code: string, password: string): Promise<void> { await apiJson('/api/2fa/disable', { method: 'POST', body: JSON.stringify({ code, password }) }); }
/** Optional email OTP login: email is an extra login route, never required. */
export async function requestAddEmail(email: string, password: string): Promise<void> {
  await apiJson('/api/email/request', { method: 'POST', body: JSON.stringify({ email, password }) });
  invalidateApiCache('profile');
}
export async function confirmEmail(code: string): Promise<void> {
  await apiJson('/api/email/confirm', { method: 'POST', body: JSON.stringify({ code }) });
  invalidateApiCache('profile');
}
export async function removeEmail(password: string): Promise<void> {
  await apiJson('/api/email/remove', { method: 'POST', body: JSON.stringify({ password }) });
  invalidateApiCache('profile');
}
export async function logout(): Promise<void> {
  await apiJson('/api/auth/logout', { method: 'POST', body: '{}' }).catch(() => undefined);
  invalidateApiCache();
  // Shared-browser safety: drafts/scheduled/mute/list/invite must not
  // leak to the next account that logs in on this device.
  purgeUserStorage();
}

/** Phase 5: group management. */
export async function manageGroup(id: string, action: string, target?: string, value?: boolean): Promise<ChatGroup> {
  const data = await apiJson('/api/groups/manage', { method: 'POST', body: JSON.stringify({ id, action, target, value }) });
  const group = asGroup(isRecord(data) ? data.group : undefined);
  if (!group) throw new ApiError('Server returned an invalid response (no group).');
  invalidateApiCache('groups');
  return group;
}
export async function groupByInvite(code: string): Promise<ChatGroup> {
  const data = await apiJson(`/api/groups/invite?code=${encodeURIComponent(code)}`);
  const group = asGroup(isRecord(data) ? data.group : undefined);
  if (!group) throw new ApiError('Server returned an invalid response (no group).');
  // Server strips inviteCode from the lookup response; keep the code the
  // user arrived with so openGroup can prove it when joining a private group.
  return { ...group, inviteCode: code.toUpperCase() };
}

/** Phase 6: stories. */
export interface Story { id: string; username: string; text: string; photo?: string; hasPhoto?: boolean; createdAt: number }
function asStory(v: unknown): Story | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.username !== 'string') return null;
  return {
    id: v.id,
    username: v.username,
    text: typeof v.text === 'string' ? v.text : '',
    photo: typeof v.photo === 'string' ? v.photo : undefined,
    hasPhoto: v.hasPhoto === true || typeof v.photo === 'string',
    createdAt: isFiniteNumber(v.createdAt) ? v.createdAt : 0,
  };
}
export async function listStories(): Promise<Story[]> {
  return apiGetCoalesced('stories', async () => {
    const data = await apiJson('/api/stories');
    const stories = isRecord(data) && Array.isArray(data.stories) ? data.stories : [];
    return stories.map(asStory).filter((x): x is Story => x !== null);
  });
}
/** Photo is fetched only when a story is opened (list is metadata). */
export async function getStory(id: string): Promise<Story | null> {
  const data = await apiJson(`/api/stories?id=${encodeURIComponent(id)}`);
  return asStory(isRecord(data) ? data.story : undefined);
}
export async function postStory(text: string, photo?: string): Promise<Story> {
  const data = await apiJson('/api/stories', { method: 'POST', body: JSON.stringify({ text, photo }) });
  const story = asStory(isRecord(data) ? data.story : undefined);
  if (!story) throw new ApiError('Server returned an invalid response (no story).');
  invalidateApiCache('stories');
  return story;
}

export interface LinkPreviewData {
  url: string;
  siteName: string;
  title: string;
  description: string;
  image: string | null;
}

// Rich link previews (v1.2.71): fetched once per URL per session and
// shared by every bubble showing that link. Failures resolve to null
// (bare host+URL card) and are remembered briefly so a dead site is
// not refetched for every scroll.
const linkPreviewCache = new Map<string, { at: number; value: Promise<LinkPreviewData | null> }>();

export function getLinkPreview(url: string): Promise<LinkPreviewData | null> {
  const hit = linkPreviewCache.get(url);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.value;
  const value = (async (): Promise<LinkPreviewData | null> => {
    try {
      const data = await apiJson(`/api/link-preview?url=${encodeURIComponent(url)}`);
      const p = isRecord(data) ? data.preview : null;
      if (!isRecord(p) || typeof p.title !== 'string' || !p.title) return null;
      return {
        url,
        siteName: typeof p.siteName === 'string' ? p.siteName : '',
        title: p.title,
        description: typeof p.description === 'string' ? p.description : '',
        image: typeof p.image === 'string' && p.image ? p.image : null,
      };
    } catch {
      return null;
    }
  })();
  if (linkPreviewCache.size > 300) linkPreviewCache.clear();
  linkPreviewCache.set(url, { at: Date.now(), value });
  return value;
}

/** Thumbnail bytes via our proxy (CSP img-src 'self'); blob URL out. */
export async function getLinkPreviewImage(imageUrl: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(
      `${getApiBaseUrl()}/api/link-preview/image?url=${encodeURIComponent(imageUrl)}`,
      { method: 'GET', credentials: 'include', headers: { ...authHeaders() } },
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size || !blob.type.startsWith('image/')) return null;
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

/** Bots / API (v1.2.82): owner-session management for scoped bot
 *  tokens. The plain token + webhook secret come back exactly once
 *  (create / rotate / first webhook set) — callers show them once
 *  with a copy button and never persist them. List responses carry
 *  only the token prefix. */
export interface BotInfo {
  id: string; name: string; owner: string; tokenPrefix: string;
  conversations: string[]; webhookUrl: string | null;
  webhookConfigured: boolean; events: string[] | null;
  createdAt: number; rotatedAt?: number; revokedAt: number | null;
}
export interface BotAuditEntry {
  at: number; action: string; conversationId?: string;
  status: number; detail?: string;
}
function asBot(v: unknown): BotInfo | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.name !== 'string') return null;
  return {
    id: v.id,
    name: v.name,
    owner: typeof v.owner === 'string' ? v.owner : '',
    tokenPrefix: typeof v.tokenPrefix === 'string' ? v.tokenPrefix : '',
    conversations: stringArray(v.conversations),
    webhookUrl: typeof v.webhookUrl === 'string' ? v.webhookUrl : null,
    webhookConfigured: v.webhookConfigured === true,
    events: Array.isArray(v.events) ? stringArray(v.events) : null,
    createdAt: isFiniteNumber(v.createdAt) ? v.createdAt : 0,
    rotatedAt: isFiniteNumber(v.rotatedAt) ? v.rotatedAt : undefined,
    revokedAt: isFiniteNumber(v.revokedAt) ? v.revokedAt : null,
  };
}
function requireBot(data: unknown): BotInfo {
  const bot = asBot(isRecord(data) ? data.bot : undefined);
  if (!bot) throw new ApiError('Server returned an invalid response (no bot).');
  return bot;
}
export async function listBots(): Promise<BotInfo[]> {
  const data = await apiJson('/api/bots');
  const bots = isRecord(data) && Array.isArray(data.bots) ? data.bots : [];
  return bots.map(asBot).filter((b): b is BotInfo => b !== null);
}
export async function createBot(body: { name: string; conversations: string[]; webhookUrl?: string; events?: string[] | null; password?: string }): Promise<{ bot: BotInfo; token: string; webhookSecret?: string }> {
  const data = await apiJson('/api/bots', { method: 'POST', body: JSON.stringify(body) });
  const bot = requireBot(data);
  const token = isRecord(data) && typeof data.token === 'string' ? data.token : '';
  if (!token) throw new ApiError('Bot created but no token was returned — rotate the token to get a new one.');
  return { bot, token, webhookSecret: isRecord(data) && typeof data.webhookSecret === 'string' ? data.webhookSecret : undefined };
}
export async function updateBot(id: string, body: { name?: string; conversations?: string[]; webhookUrl?: string | null; rotateWebhookSecret?: boolean; events?: string[] | null }): Promise<{ bot: BotInfo; webhookSecret?: string }> {
  const data = await apiJson(`/api/bots/${encodeURIComponent(id)}/update`, { method: 'POST', body: JSON.stringify(body) });
  return { bot: requireBot(data), webhookSecret: isRecord(data) && typeof data.webhookSecret === 'string' ? data.webhookSecret : undefined };
}
export async function rotateBotToken(id: string, password?: string): Promise<{ bot: BotInfo; token: string }> {
  const data = await apiJson(`/api/bots/${encodeURIComponent(id)}/rotate`, { method: 'POST', body: JSON.stringify(password ? { password } : {}) });
  const bot = requireBot(data);
  const token = isRecord(data) && typeof data.token === 'string' ? data.token : '';
  if (!token) throw new ApiError('Token rotated but no new token was returned — rotate again.');
  return { bot, token };
}
export async function revokeBot(id: string, password?: string): Promise<BotInfo> {
  return requireBot(await apiJson(`/api/bots/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: JSON.stringify(password ? { password } : {}) }));
}
export async function listBotAudit(id: string, limit = 200): Promise<BotAuditEntry[]> {
  const data = await apiJson(`/api/bots/${encodeURIComponent(id)}/audit?limit=${limit}`);
  const rows = isRecord(data) && Array.isArray(data.audit) ? data.audit : [];
  return rows.filter((r): r is BotAuditEntry =>
    isRecord(r) && isFiniteNumber(r.at) && typeof r.action === 'string' && isFiniteNumber(r.status))
    .map((r) => ({
      at: r.at, action: r.action, status: r.status,
      conversationId: typeof r.conversationId === 'string' ? r.conversationId : undefined,
      detail: typeof r.detail === 'string' ? r.detail : undefined,
    }));
}

/** One-tap API proof from the one-time token dialog (v1.2.83,
 *  shortcut since v1.2.87, lost-response replay since v1.2.88): sends a test message through the real
 *  bot API with ONLY the bot token (no session cookie, no account
 *  header) to POST /api/v1/messages — no conversation id, the API
 *  fills in the bot's only approved chat (the personal-chat case).
 *  A green result means the token itself works — the browser has
 *  no console for an agent to check this by hand. The token is
 *  used in memory for this call only; it is never stored or
 *  logged here. Returns the message id, its tick state
 *  (sent / delivered / read) and which conversation it landed in.
 *  A bot with several approved chats gets the server's 409 turned
 *  into a plain message: this shortcut is for one-chat bots.
 *  If the send's response is lost (network drop / 10s timeout /
 *  5xx after the server already took the message — seen live
 *  24 Dec: message landed, dialog said "Network error"), the
 *  SAME Idempotency-Key is replayed once to fetch the real
 *  message id/chat/tick back; idempotency means no duplicate.
 *  If even the replay cannot confirm, the error says plainly the
 *  message may already have gone and to look in the chat —
 *  never a false "nothing was sent". */
export async function sendBotTestMessage(
  token: string,
): Promise<{ messageId: string; state: string; conversationId: string }> {
  const base = `${getApiBaseUrl()}/api/v1/messages`;
  const call = async (url: string, init: RequestInit) => {
    let res: Response;
    try {
      res = await fetchWithTimeout(url, {
        ...init,
        credentials: 'omit',
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
        },
      });
    } catch {
      throw new ApiError('Network error. Check connection.');
    }
    const data: unknown = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = isRecord(data) ? data.error : undefined;
      const code = isRecord(message) && typeof message.code === 'string' ? message.code : '';
      if (code === 'multiple_approved_conversations') {
        const list = isRecord(data) && Array.isArray(data.conversations) ? data.conversations : [];
        const names = list
          .map((c) => (isRecord(c) && typeof c.name === 'string' && c.name ? c.name : ''))
          .filter(Boolean);
        throw new ApiError(
          `Ye shortcut ek-chat bot ke liye hai — is bot ki ${list.length || 'ek se zyada'} chat approved hain`
          + `${names.length ? ` (${names.join(', ')})` : ''}. `
          + 'Test ke liye bot ko sirf ek chat (personal chat) par rakho, '
          + 'ya docs wala explicit /conversations/{id}/messages rasta use karo.',
          res.status, code,
        );
      }
      if (code === 'no_approved_conversation') {
        throw new ApiError(
          'Is bot ki koi chat approved nahi hai — pehle ek chat (personal chat) approve karo, '
          + 'phir ye bina-ID test chalega.',
          res.status, code,
        );
      }
      const text = typeof message === 'string' ? message
        : isRecord(message) && typeof message.message === 'string' ? message.message
        : 'Request failed';
      throw new ApiError(text, res.status, code || undefined);
    }
    return data;
  };
  // One key for the send AND any replay: the server returns the
  // original message for a replayed key instead of double-posting.
  const idempotencyKey = crypto.randomUUID();
  const sendOnce = () => call(base, {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({ text: 'VoidChat API test message — bot token kaam kar raha hai ✓' }),
  });
  const messageIdOf = (data: unknown) => {
    const m = isRecord(data) && isRecord(data.message) ? data.message : null;
    return m && typeof m.id === 'string' ? m.id : '';
  };
  // A lost response is not a failed send: no status (network /
  // timeout) or a 5xx can both mean the server took the message
  // and only the answer died. A 4xx is a definite refusal — the
  // message was not sent, so those errors stand as they are.
  const responseLost = (err: unknown) =>
    err instanceof ApiError && (err.status === undefined || err.status >= 500);
  // Code 'test_send_uncertain' (v1.2.89): the dialog must disable
  // the button on this outcome — a fresh click would mint a NEW
  // idempotency key and could post a second test message, which
  // is exactly what the message below tells the user not to do.
  // Definite refusals carry their server code and stay retryable.
  const uncertain = () => new ApiError(
    'Message gaya ho sakta hai — server ka jawab nahi mila, isliye pakka nahi keh sakte. '
    + 'Chat me dekho: test message dikhe to API chal raha hai, dobara button mat dabao.',
    undefined, 'test_send_uncertain',
  );
  let sent: unknown;
  try {
    sent = await sendOnce();
    if (!messageIdOf(sent)) throw new ApiError('Test message sent but no message id came back.');
  } catch (err) {
    if (!responseLost(err)) throw err;
    // Replay the same key to learn what actually happened.
    sent = undefined;
    for (let attempt = 0; attempt < 2 && sent === undefined; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, attempt === 0 ? 500 : 1_000); });
      try {
        const replayed = await sendOnce();
        if (messageIdOf(replayed)) sent = replayed;
      } catch (replayErr) {
        // Original send still running server-side: wait, replay once more.
        const inProgress = replayErr instanceof ApiError
          && replayErr.code === 'idempotency_in_progress';
        if (!inProgress && !responseLost(replayErr)) throw replayErr;
      }
    }
    if (sent === undefined) throw uncertain();
  }
  const message = isRecord(sent) && isRecord(sent.message) ? sent.message : null;
  const messageId = messageIdOf(sent);
  const conversationId = message && typeof message.conversationId === 'string' ? message.conversationId
    : isRecord(sent) && typeof sent.conversationId === 'string' ? sent.conversationId : '';
  let state = message && typeof message.state === 'string' ? message.state : 'sent';
  if (conversationId) {
    try {
      const fresh = await call(
        `${getApiBaseUrl()}/api/v1/conversations/${encodeURIComponent(conversationId)}`
        + `/messages/${encodeURIComponent(messageId)}/state`,
        { method: 'GET' },
      );
      if (isRecord(fresh) && typeof fresh.state === 'string') state = fresh.state;
    } catch { /* send already proved the token; keep its tick state */ }
  }
  return { messageId, state, conversationId };
}

/** Chats the owner can approve for a bot: Saved, joined groups,
 *  subscribed channels and personal chats from the server registry.
 *  Personal room codes are resolved through the same open call the
 *  chat list uses, so the code matches what the bot API expects. */
export interface BotChatOption { roomCode: string; label: string; kind: 'saved' | 'group' | 'channel' | 'personal' }
export async function listBotChatOptions(): Promise<BotChatOption[]> {
  const [groups, channels, inbox, savedCode] = await Promise.all([
    listGroups().catch(() => [] as ChatGroup[]),
    listChannels().catch(() => [] as ChatChannel[]),
    getInboxPreviews([]).catch(() => ({ previews: {}, personalPeers: [] as string[] })),
    openSavedMessages().catch(() => ''),
  ]);
  const out: BotChatOption[] = [];
  const seen = new Set<string>();
  const add = (roomCode: string, label: string, kind: BotChatOption['kind']) => {
    if (!roomCode || seen.has(roomCode)) return;
    seen.add(roomCode);
    out.push({ roomCode, label, kind });
  };
  add(savedCode, 'Saved Messages', 'saved');
  for (const g of groups) if (g.roomCode) add(g.roomCode, g.name, 'group');
  for (const c of channels) if (c.roomCode) add(c.roomCode, c.name, 'channel');
  const peers = inbox.personalPeers.slice(0, 50);
  const codes = await Promise.all(peers.map((peer) => openPersonal('', peer).catch(() => '')));
  peers.forEach((peer, i) => add(codes[i], `@${peer}`, 'personal'));
  return out;
}
