/**
 * VoidChat Client API Service
 */

import { RoomInfoResponse, RoomMode } from '../types/protocol.ts';
import { normalizeRoomCode } from '../utils/room-code.ts';

export interface CreateRoomResponse {
  roomCode: string;
  mode?: RoomMode;
  maxParticipants?: number;
  createdAt: number;
  expiresInMinutes: number;
}

export class ApiError extends Error {
  constructor(message: string, public readonly status?: number) {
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
  return Boolean(
    (window as any).Capacitor ||
    window.location.protocol === 'capacitor:' ||
    window.location.protocol === 'file:'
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
 * Prioritizes VITE_API_BASE_URL env, localStorage override, Capacitor native detection, or relative origin.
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

  if (typeof window !== 'undefined' && window.localStorage) {
    // A stored override must never silently redirect room traffic to an
    // arbitrary/insecure server; only https (or local http) origins count.
    const custom = validBaseUrl(window.localStorage.getItem('voidchat_relay_url') || window.localStorage.getItem('nexus_relay_url'));
    if (custom) return custom;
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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'group' }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(data.error || 'Could not open chat', res.status);
  }
}

/** Stored group chat history (word-to-word) for Telegram-style reading. */
export async function getRoomHistory(code: string): Promise<Array<{messageId:string;senderId:string;senderName:string;plainText:string|null;timestamp:number;storedAt?:number}>> {
  const normalized = normalizeRoomCode(code);
  const base = getApiBaseUrl();
  const res = await fetchWithTimeout(`${base}/api/rooms/${normalized}/history`, { method: 'GET' });
  if (!res.ok) return [];
  const data = await res.json().catch(() => null) as { messages?: unknown[] } | null;
  if (!data || !Array.isArray(data.messages)) return [];
  return data.messages.filter((m): m is {messageId:string;senderId:string;senderName:string;plainText:string|null;timestamp:number;storedAt?:number} =>
    !!m && typeof m === 'object' && typeof (m as {plainText?: unknown}).plainText === 'string')
    .map((m) => ({ ...m, timestamp: m.storedAt && Math.abs(m.storedAt - m.timestamp) > 30 * 24 * 3600_000 ? m.storedAt : m.timestamp }));
}

export interface ChatGroup { id: string; name: string; createdBy: string; members: string[]; roomCode: string; admins?: string[]; onlyAdminsPost?: boolean; topics?: string[]; inviteCode?: string }
// In-flight request deduplication: React StrictMode double-mounts effects in
// dev and navigation can re-fire the same mount fetches; identical concurrent
// requests share one network call instead of firing twice and aborting.
const inFlight = new Map<string, Promise<unknown>>();
const DEDUPE_POST_PATHS = new Set(['/api/group-open', '/api/channel-open', '/api/groups/join', '/api/channels/subscribe', '/api/personal', '/api/saved']);

async function apiJson(path: string, init?: RequestInit) {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('teamchat-token') || '' : '';
  const method = (init?.method || 'GET').toUpperCase();
  const dedupe = method === 'GET' || DEDUPE_POST_PATHS.has(path);
  const key = dedupe ? `${method} ${path} ${typeof init?.body === 'string' ? init.body : ''} ${token}` : '';
  if (key) {
    const existing = inFlight.get(key);
    if (existing) return existing;
  }
  const run = (async () => {
    const res = await fetch(`${getApiBaseUrl()}${path}`, { headers: { 'Content-Type': 'application/json', Authorization: token ? `Bearer ${token}` : '' }, ...init });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError((data as {error?:string}).error || 'Request failed', res.status);
    return data;
  })();
  if (key) {
    inFlight.set(key, run);
    run.then(() => inFlight.delete(key), () => inFlight.delete(key));
  }
  return run;
}
export async function listUsers(q = ''): Promise<string[]> {
  return ((await apiJson(`/api/users?q=${encodeURIComponent(q)}`)) as {users:string[]}).users || [];
}
export async function listGroups(): Promise<ChatGroup[]> {
  return ((await apiJson('/api/groups')) as {groups:ChatGroup[]}).groups || [];
}
export async function createGroup(name: string, createdBy: string): Promise<ChatGroup> {
  return ((await apiJson('/api/groups', { method: 'POST', body: JSON.stringify({ name, createdBy }) })) as {group:ChatGroup}).group;
}
export async function openPersonal(me: string, other: string): Promise<string> {
  return ((await apiJson('/api/personal', { method: 'POST', body: JSON.stringify({ me, other }) })) as {roomCode:string}).roomCode;
}
const openInFlight = new Map<string, Promise<string>>();
export async function openGroup(group: ChatGroup, username: string): Promise<string> {
  const key = `group:${group.id}:${username.toLowerCase()}`;
  const existing = openInFlight.get(key);
  if (existing) return existing;
  const run = (async () => {
    await apiJson('/api/groups/join', { method: 'POST', body: JSON.stringify({ id: group.id, username }) }).catch(() => undefined);
    return ((await apiJson('/api/group-open', { method: 'POST', body: JSON.stringify({ roomCode: group.roomCode }) })) as {roomCode:string}).roomCode;
  })();
  openInFlight.set(key, run);
  run.then(() => openInFlight.delete(key), () => openInFlight.delete(key));
  return run;
}

/** Phase 2: channels (broadcast) + Saved Messages. */
export interface ChatChannel { id: string; name: string; owner: string; subscribers: string[]; roomCode: string }
export async function listChannels(q = ''): Promise<ChatChannel[]> {
  return ((await apiJson(`/api/channels?q=${encodeURIComponent(q)}`)) as {channels:ChatChannel[]}).channels || [];
}
export async function createChannel(name: string, createdBy: string): Promise<ChatChannel> {
  return ((await apiJson('/api/channels', { method: 'POST', body: JSON.stringify({ name, createdBy }) })) as {channel:ChatChannel}).channel;
}
export async function openChannel(channel: ChatChannel, username: string): Promise<string> {
  const key = `channel:${channel.id}:${username.toLowerCase()}`;
  const existing = openInFlight.get(key);
  if (existing) return existing;
  const run = (async () => {
    await apiJson('/api/channels/subscribe', { method: 'POST', body: JSON.stringify({ id: channel.id, username }) }).catch(() => undefined);
    return ((await apiJson('/api/channel-open', { method: 'POST', body: JSON.stringify({ roomCode: channel.roomCode }) })) as {roomCode:string}).roomCode;
  })();
  openInFlight.set(key, run);
  run.then(() => openInFlight.delete(key), () => openInFlight.delete(key));
  return run;
}
export async function openSavedMessages(me: string): Promise<string> {
  return ((await apiJson('/api/saved', { method: 'POST', body: JSON.stringify({ me }) })) as {roomCode:string}).roomCode;
}
/** Stored post: channel post/comment or Saved Messages note (no peer needed). */
export async function postStoredMessage(roomCode: string, body: { messageId: string; senderId: string; senderName: string; text: string; timestamp: number }): Promise<void> {
  await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/post`, { method: 'POST', body: JSON.stringify(body) });
}

/** Phase 3: polls. */
export interface ChatPoll { id: string; question: string; options: string[]; votes: number[]; voters: Record<string, number>; createdBy: string }
export async function createPoll(roomCode: string, question: string, options: string[], senderName: string, senderId: string): Promise<ChatPoll> {
  return ((await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/poll`, { method: 'POST', body: JSON.stringify({ question, options, senderName, senderId }) })) as {poll:ChatPoll}).poll;
}
export async function votePoll(roomCode: string, pollId: string, option: number, username: string): Promise<ChatPoll> {
  return ((await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/poll-vote`, { method: 'POST', body: JSON.stringify({ pollId, option, username }) })) as {poll:ChatPoll}).poll;
}
export async function listPolls(roomCode: string): Promise<ChatPoll[]> {
  return ((await apiJson(`/api/rooms/${normalizeRoomCode(roomCode)}/polls`)) as {polls:ChatPoll[]}).polls || [];
}

/** Phase 4: profile / privacy / blocked / sessions / 2FA. */
export interface Profile { username: string; displayName: string; bio: string; photo: string; privacy: { lastSeen: string; photo: string }; blocked: string[]; totpEnabled: boolean }
export async function getProfile(): Promise<Profile> { return ((await apiJson('/api/profile')) as {profile:Profile}).profile; }
export async function updateProfile(body: Record<string, unknown>): Promise<void> { await apiJson('/api/profile', { method: 'POST', body: JSON.stringify(body) }); }
export async function listSessions(): Promise<Array<{id:string;createdAt:number}>> { return ((await apiJson('/api/sessions')) as {sessions:Array<{id:string;createdAt:number}>}).sessions || []; }
export async function revokeSessions(): Promise<void> { await apiJson('/api/sessions/revoke', { method: 'POST', body: '{}' }); }
export async function setup2fa(): Promise<{secret:string;otpauth:string}> { return apiJson('/api/2fa/setup', { method: 'POST', body: '{}' }) as Promise<{secret:string;otpauth:string}>; }
export async function enable2fa(code: string): Promise<void> { await apiJson('/api/2fa/enable', { method: 'POST', body: JSON.stringify({ code }) }); }
export async function disable2fa(): Promise<void> { await apiJson('/api/2fa/disable', { method: 'POST', body: '{}' }); }

/** Phase 5: group management. */
export async function manageGroup(id: string, action: string, target?: string, value?: boolean): Promise<ChatGroup> {
  return ((await apiJson('/api/groups/manage', { method: 'POST', body: JSON.stringify({ id, action, target, value }) })) as {group:ChatGroup}).group;
}
export async function groupByInvite(code: string): Promise<ChatGroup> {
  return ((await apiJson(`/api/groups/invite?code=${encodeURIComponent(code)}`)) as {group:ChatGroup}).group;
}

/** Phase 6: stories + bots. */
export interface Story { id: string; username: string; text: string; photo?: string; createdAt: number }
export async function listStories(): Promise<Story[]> { return ((await apiJson('/api/stories')) as {stories:Story[]}).stories || []; }
export async function postStory(text: string, photo?: string): Promise<Story> { return ((await apiJson('/api/stories', { method: 'POST', body: JSON.stringify({ text, photo }) })) as {story:Story}).story; }
export async function createBot(name: string): Promise<string> { return ((await apiJson('/api/bots', { method: 'POST', body: JSON.stringify({ name }) })) as {bot:{username:string}}).bot.username; }
