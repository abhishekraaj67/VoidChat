/**
 * VoidChat Cloudflare Worker
 *
 * Edge router routing HTTP and WebSocket connections to isolated Room Durable Objects.
 */

import { Env } from './types.ts';
import { RoomDurableObject } from './room-do.ts';
import { AuthDurableObject } from './auth-do.ts';
import { generateRoomCode, normalizeRoomCode, isValidRoomCode } from '../src/utils/room-code.ts';
import { roomCreationLimiter, joinAttemptLimiter, roomInfoLimiter, authLimiter, inboxLimiter, discoveryLimiter, personalLimiter, linkPreviewLimiter } from './rate-limit.ts';
import { getLinkPreview, fetchPreviewImage } from './link-preview.ts';
import { isRoomMode, maxParticipantsForMode, RoomMode } from '../src/types/protocol.ts';
import { handleBotApi, handleBotManagement, BotRouteDeps } from './bot-routes.ts';
import { handleOAuth } from './oauth.ts';

export { RoomDurableObject, AuthDurableObject };

// Binding-name tolerance: dashboard-created Workers may expose the
// Durable Objects as AUTH_DO/ROOM_DO instead of ACCOUNTS/ROOMS.
function accountsNs(env: Env) {
  const ns = env.ACCOUNTS ?? env.AUTH_DO;
  if (!ns) throw new Error('Auth Durable Object binding missing');
  return ns;
}
function roomsNs(env: Env) {
  const ns = env.ROOMS ?? env.ROOM_DO;
  if (!ns) throw new Error('Room Durable Object binding missing');
  return ns;
}

function getClientIp(request: Request): string {
  // Only Cloudflare's header is trustworthy; x-forwarded-for is spoofable.
  return request.headers.get('cf-connecting-ip') || '127.0.0.1';
}

function applySecurityHeaders(headers: Headers, allowedOrigin?: string | null): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self' wss://voidchat.bholu12.workers.dev https://voidchat.bholu12.workers.dev; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';"
  );
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Vary', 'Origin');
  }
}

function isOriginAllowed(origin: string | null, url: URL): boolean {
  if (!origin) return true;
  if (origin === url.origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'capacitor:' && parsed.hostname === 'localhost') return true;
    // Localhost origins only when the worker itself runs locally (dev).
    if (
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

type AuthInfo = { username: string; blocked: string[]; sessionCreatedAt?: number };
async function verifyAuth(request: Request, env: Env): Promise<AuthInfo | null> {
  const stub = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
  let res: Response;
  try {
    res = await stub.fetch(new Request('https://do/verify', {
      headers: {
        Authorization: request.headers.get('Authorization') || '',
        Cookie: request.headers.get('Cookie') || '',
      },
    }));
  } catch (err) {
    // Auth DO throw (restart/overload) = unauthenticated, never a 500.
    console.error(JSON.stringify({ level: 'error', event: 'verify_auth_failed', error: String(err) }));
    return null;
  }
  if (!res.ok) return null;
  return (await res.json()) as AuthInfo;
}
async function rateAllowed(
  binding: { limit(o: { key: string }): Promise<{ success: boolean }> } | undefined,
  key: string,
  fallback: { check(k: string): { allowed: boolean } },
): Promise<boolean> {
  if (binding) {
    try { return (await binding.limit({ key })).success; } catch { /* fall back */ }
  }
  return fallback.check(key).allowed;
}
/** Read a request body with a hard byte cap; null = too large.
 * Streams and counts bytes, cancelling as soon as the cap is crossed,
 * so a chunked body with no Content-Length can never make the worker
 * buffer an unbounded payload (the old text()+length check counted
 * UTF-16 units, letting multi-byte bodies pass at up to 3x the cap). */
async function readBodyCapped(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(merged);
}
/** Binary twin of readBodyCapped for upload chunks (1 MiB). */
async function readBinaryCapped(request: Request, maxBytes: number): Promise<ArrayBuffer | null> {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return merged.buffer;
}
function tooLarge(headers: Headers): Response {
  return new Response(JSON.stringify({ error: 'Request body too large' }), { status: 413, headers });
}
type RoomAccess = { allowed?: boolean; canPost?: boolean; known?: boolean; kind?: string; isAdmin?: boolean };
async function roomAccess(env: Env, roomCode: string, username: string): Promise<RoomAccess> {
  const accounts = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
  let res: Response;
  try {
    res = await accounts.fetch(new Request(
      `https://do/room-access?roomCode=${encodeURIComponent(roomCode)}&u=${encodeURIComponent(username)}`));
  } catch (err) {
    // Exception path fails closed too, exactly like !res.ok below.
    console.error(JSON.stringify({ level: 'error', event: 'room_access_failed', error: String(err) }));
    return { known: true, allowed: false, canPost: false };
  }
  // Fail closed: only an explicit 200 {known:false} means "unknown
  // room". An Auth DO error must never read as unknown — that would
  // open group history/post to any logged-in user (WS twin was
  // fixed earlier; this is the HTTP path).
  if (!res.ok) return { known: true, allowed: false, canPost: false };
  const parsed = (await res.json().catch(() => null)) as RoomAccess | null;
  if (!parsed || typeof parsed.known !== 'boolean') return { known: true, allowed: false, canPost: false };
  return parsed;
}
function unauthorized(headers: Headers): Response {
  return new Response(JSON.stringify({ error: 'Login required' }), { status: 401, headers });
}

/** Deterministic personal/Saved room code (same derivation everywhere). */
async function hashRoomCode(prefix: string, seed: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed));
  const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${prefix}${hex.slice(0, 11)}`;
}

export interface InboxPreviewPayload {
  messageId: string; senderName: string; text: string; timestamp: number;
  isVoiceNote: boolean; voiceDurationSec?: number;
  attachment: { name: string; type: string } | null;
  forwardedFrom: string | null;
  unread?: number; unreadCapped?: boolean;
}

/** Latest previewable message of a stored room, or null. Deleted,
 *  empty and ciphertext-only (plainText null) entries never preview —
 *  the server must not invent text it cannot read. */
/** Cap inbox fan-out fairly across chat kinds (v1.2.48): targets are
 *  built saved -> groups -> channels -> personal, so a plain slice(0,80)
 *  starved personal previews entirely once a user joined 79+ groups.
 *  Round-robin by kind keeps every kind represented within the cap;
 *  order inside each kind is preserved. */
export function capInboxTargets<T extends { key: string }>(targets: T[], cap = 80): T[] {
  if (targets.length <= cap) return targets;
  const queues = new Map<string, T[]>();
  for (const t of targets) {
    const kind = t.key.split(':')[0];
    const q = queues.get(kind);
    if (q) q.push(t); else queues.set(kind, [t]);
  }
  const kinds = [...queues.keys()];
  const out: T[] = [];
  let progressed = true;
  while (out.length < cap && progressed) {
    progressed = false;
    for (const kind of kinds) {
      const q = queues.get(kind)!;
      const next = q.shift();
      if (next) { out.push(next); progressed = true; if (out.length >= cap) break; }
    }
  }
  return out;
}

export function previewFromMessages(msgs: Array<Record<string, unknown>>): InboxPreviewPayload | null {
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m || m.deleted === true) continue;
    const text = typeof m.plainText === 'string' ? m.plainText.trim() : '';
    const att = (m.attachment && typeof m.attachment === 'object')
      ? m.attachment as { name?: unknown; type?: unknown } : null;
    if (!text && !att && m.isVoiceNote !== true) continue;
    const ts = typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? m.timestamp : 0;
    if (!ts) continue;
    return {
      messageId: typeof m.messageId === 'string' ? m.messageId : '',
      senderName: typeof m.senderName === 'string' ? m.senderName.slice(0, 60) : '',
      text: text.slice(0, 200),
      timestamp: ts,
      isVoiceNote: m.isVoiceNote === true,
      voiceDurationSec: typeof m.voiceDurationSec === 'number' ? m.voiceDurationSec : undefined,
      attachment: att ? {
        name: typeof att.name === 'string' ? att.name.slice(0, 120) : 'file',
        type: typeof att.type === 'string' ? att.type.slice(0, 80) : '',
      } : null,
      forwardedFrom: typeof m.forwardedFrom === 'string' ? m.forwardedFrom.slice(0, 60) : null,
    };
  }
  return null;
}

/** Server unread count for one chat from its read marker (v1.2.30).
 *  Only incoming, non-deleted, previewable messages after the marker
 *  count. No marker = undefined: unread is never invented for a chat
 *  the user has not opened since markers existed. The history page
 *  is capped, so a full page of unread reports capped=true. */
export function unreadFromMessages(
  msgs: Array<Record<string, unknown>>, meLower: string, markerTs: number | undefined,
): { count: number; capped: boolean } | undefined {
  if (typeof markerTs !== 'number' || !Number.isFinite(markerTs) || markerTs <= 0) return undefined;
  let count = 0;
  for (const m of msgs) {
    if (!m || m.deleted === true) continue;
    const ts = typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? m.timestamp : 0;
    if (!ts || ts <= markerTs) continue;
    const sender = typeof m.senderName === 'string' ? m.senderName.toLowerCase() : '';
    if (!sender || sender === meLower) continue;
    const text = typeof m.plainText === 'string' ? m.plainText.trim() : '';
    if (!text && !m.attachment && m.isVoiceNote !== true) continue;
    count += 1;
  }
  const oldestTs = msgs.reduce((min, m) => {
    const ts = m && typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) ? m.timestamp : 0;
    return ts && (!min || ts < min) ? ts : min;
  }, 0);
  // Capped = the 50-message page may hide older unread: marker sits
  // before the oldest fetched message. (Was count>=50 only, so 30
  // unread in-page + older unread beyond it understated silently.)
  return { count, capped: count > 0 && msgs.length >= 50 && oldestTs > markerTs };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleFetch(request, env);
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', event: 'worker_fetch_failed', error: String(err) }));
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers);
      return new Response(JSON.stringify({ error: 'Internal server error' }), { status: 500, headers });
    }
  },
};

async function handleFetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const clientIp = getClientIp(request);
    const origin = request.headers.get('Origin');

    // Trusted CORS Origins (strict verification, no arbitrary origin reflection)
    const originAllowed = isOriginAllowed(origin, url);
    const effectiveCorsOrigin = origin && originAllowed ? origin : null;

    // Handle preflight CORS requests
    if (request.method === 'OPTIONS') {
      if (originAllowed || url.pathname.startsWith('/api/v1/')) {
        const headers = new Headers({
          'Access-Control-Allow-Origin': effectiveCorsOrigin ||
            (url.pathname.startsWith('/api/v1/') && origin ? origin : url.origin),
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Upgrade, Authorization, X-Requested-With, Idempotency-Key',
          'Access-Control-Max-Age': '86400',
          'Vary': 'Origin',
        });
        return new Response(null, { headers, status: 204 });
      }
      return new Response('CORS Preflight Forbidden', { status: 403 });
    }

    // Strict CORS check on API endpoints: block unauthorized cross-origin requests.
    // /api/v1 is the bot-token API: bearer-authenticated, no cookies, so
    // cross-origin agent clients are allowed (CSRF needs ambient auth).
    if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/v1/') && origin && !originAllowed) {
      return new Response(
        JSON.stringify({ error: 'Origin not allowed by CORS policy' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Liveness probe: no auth, no DO wake-up, nothing sensitive.
    if (url.pathname === '/api/health' && request.method === 'GET') {
      const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      return new Response(JSON.stringify({ ok: true, service: 'voidchat', ts: Date.now() }), { headers });
    }

    // Rich link preview (v1.2.71): server-side OpenGraph fetch so the
    // viewer's browser never contacts the linked site. Login required
    // (no open fetch proxy), per-account rate limit, SSRF guard inside
    // link-preview.ts. Any failure answers {preview:null} with 200 —
    // the client keeps the bare host+URL card, messages never block.
    if ((url.pathname === '/api/link-preview' || url.pathname === '/api/link-preview/image')
        && request.method === 'GET') {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      const auth = await verifyAuth(request, env);
      if (!auth) return unauthorized(headers);
      if (!linkPreviewLimiter.check(`link-preview:${auth.username.toLowerCase()}`).allowed) {
        headers.set('Retry-After', '60');
        return new Response(JSON.stringify({ error: 'Too many link previews. Please wait and try again.' }),
          { status: 429, headers });
      }
      const target = url.searchParams.get('url') || '';
      if (url.pathname === '/api/link-preview/image') {
        const image = target ? await fetchPreviewImage(target) : null;
        if (!image) return new Response(JSON.stringify({ error: 'Preview image unavailable' }),
          { status: 404, headers });
        const imgHeaders = new Headers({
          'Content-Type': image.contentType,
          'Cache-Control': 'private, max-age=86400',
        });
        applySecurityHeaders(imgHeaders, effectiveCorsOrigin);
        return new Response(image.bytes as BodyInit, { headers: imgHeaders });
      }
      const preview = target ? await getLinkPreview(target) : null;
      headers.set('Cache-Control', 'private, max-age=3600');
      return new Response(JSON.stringify({ preview }), { headers });
    }

    // Auth: POST /api/auth/signup | /api/auth/login
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      const stub = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
      const res = await stub.fetch(new Request('https://do/logout', {
        method: 'POST',
        headers: { Authorization: request.headers.get('Authorization') || '', Cookie: request.headers.get('Cookie') || '' },
      }));
      const headers = new Headers(res.headers);
      applySecurityHeaders(headers, effectiveCorsOrigin);
      return new Response(res.body, { status: res.status, headers });
    }
    if ((url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/login' || url.pathname === '/api/auth/otp/request' || url.pathname === '/api/auth/otp/verify') && request.method === 'POST') {
      const authAllowed = await rateAllowed(env.AUTH_LIMITER ?? env.RATE_LIMIT, `auth:${clientIp}`, authLimiter);
      if (!authAllowed) {
        const headers = new Headers({ 'Content-Type': 'application/json', 'Retry-After': '60' });
        applySecurityHeaders(headers, effectiveCorsOrigin);
        return new Response(JSON.stringify({ error: 'Too many attempts. Please wait and try again.' }), { status: 429, headers });
      }
      const stub = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
      const action = url.pathname.replace('/api/auth', '') === '/signup' ? '/signup'
        : url.pathname.replace('/api/auth', '') === '/login' ? '/login'
        : url.pathname.replace('/api', ''); // /auth/otp/request | /auth/otp/verify
      const authBody = await readBodyCapped(request, 16 * 1024);
      if (authBody === null) {
        const headers = new Headers({ 'Content-Type': 'application/json' });
        applySecurityHeaders(headers, effectiveCorsOrigin);
        return tooLarge(headers);
      }
      const res = await stub.fetch(new Request(`https://do${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: authBody,
      }));
      const headers = new Headers(res.headers);
      applySecurityHeaders(headers, effectiveCorsOrigin);
      return new Response(res.body, { status: res.status, headers });
    }

    // Code-free chats (Abhishek): users, groups, personal open by username.
    if (url.pathname === '/api/profile' || url.pathname === '/api/sessions' || url.pathname === '/api/sessions/revoke' || url.pathname === '/api/sessions/revoke-others' || url.pathname.startsWith('/api/2fa/') || url.pathname === '/api/auth/change-password' || url.pathname === '/api/stories' || url.pathname === '/api/users' || url.pathname === '/api/groups' || url.pathname === '/api/groups/join' || url.pathname === '/api/groups/manage' || url.pathname === '/api/groups/invite' || url.pathname === '/api/read-marker' || url.pathname === '/api/personal/remove' || url.pathname.startsWith('/api/email/') || url.pathname === '/api/channels' || url.pathname === '/api/channels/subscribe' || url.pathname === '/api/reports' || url.pathname === '/api/reports/resolve') {
      // 2FA codes and password re-auth are guessable: same per-IP budget as login.
      if ((url.pathname.startsWith('/api/2fa/') || url.pathname === '/api/auth/change-password' || url.pathname === '/api/sessions/revoke-others' || url.pathname.startsWith('/api/email/')) && request.method === 'POST') {
        const twoFaAllowed = await rateAllowed(env.AUTH_LIMITER ?? env.RATE_LIMIT, `2fa:${clientIp}`, authLimiter);
        if (!twoFaAllowed) {
          const headers = new Headers({ 'Content-Type': 'application/json', 'Retry-After': '60' });
          applySecurityHeaders(headers, effectiveCorsOrigin);
          return new Response(JSON.stringify({ error: 'Too many attempts. Please wait and try again.' }), { status: 429, headers });
        }
      }
      // Discovery/session list reads scan a whole storage prefix in
      // the shared Auth DO; cap them per session (hashed cookie, so
      // shared NATs keep separate budgets; rotating fake cookies
      // gains nothing — the DO rejects them before any scan).
      const isDiscoveryRead = request.method === 'GET' && ['/api/users', '/api/groups', '/api/channels', '/api/stories', '/api/sessions', '/api/groups/invite'].includes(url.pathname);
      if (isDiscoveryRead || (url.pathname === '/api/sessions/revoke' && request.method === 'POST')) {
        const cookieToken = /(?:^|;\s*)voidchat_session=([^;]+)/.exec(request.headers.get('Cookie') || '')?.[1] || '';
        let discoveryKey = `discovery:ip:${clientIp}`;
        if (cookieToken) {
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cookieToken));
          discoveryKey = `discovery:${[...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32)}`;
        }
        const discoveryAllowed = await rateAllowed(env.DISCOVERY_LIMITER ?? env.RATE_LIMIT, discoveryKey, discoveryLimiter);
        if (!discoveryAllowed) {
          const headers = new Headers({ 'Content-Type': 'application/json', 'Retry-After': '60' });
          applySecurityHeaders(headers, effectiveCorsOrigin);
          return new Response(JSON.stringify({ error: 'Too many requests. Please wait a moment.' }), { status: 429, headers });
        }
      }
      const stub = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
      const path = url.pathname.replace('/api', '') + url.search;
      const accountBody = request.method === 'POST' ? await readBodyCapped(request, 600 * 1024) : undefined;
      if (accountBody === null) {
        const headers = new Headers({ 'Content-Type': 'application/json' });
        applySecurityHeaders(headers, effectiveCorsOrigin);
        return tooLarge(headers);
      }
      const res = await stub.fetch(new Request(`https://do${path}`, {
        method: request.method,
        headers: { 'Content-Type': 'application/json', Authorization: request.headers.get('Authorization') || '', Cookie: request.headers.get('Cookie') || '' },
        body: accountBody,
      }));
      // Admin remove/ban: close the target's live room socket too,
      // otherwise an already-connected user keeps posting.
      if (url.pathname === '/api/groups/manage' && res.ok) {
        const peek = await res.clone().json().catch(() => ({})) as { evict?: unknown; group?: { roomCode?: unknown } };
        if (typeof peek.evict === 'string' && typeof peek.group?.roomCode === 'string' && peek.group.roomCode) {
          const roomStub = roomsNs(env).get(roomsNs(env).idFromName(peek.group.roomCode));
          await roomStub.fetch(new Request('https://do/evict', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: peek.evict }),
          })).catch(() => undefined); // membership already revoked; evict is best-effort
        }
      }
      const headers = new Headers(res.headers);
      applySecurityHeaders(headers, effectiveCorsOrigin);
      return new Response(res.body, { status: res.status, headers });
    }
    if (url.pathname === '/api/personal' && request.method === 'POST') {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      const auth = await verifyAuth(request, env);
      if (!auth) return unauthorized(headers);
      const personalRaw = await readBodyCapped(request, 16 * 1024);
      if (personalRaw === null) return tooLarge(headers);
      let b: { other?: unknown } = {};
      try { b = JSON.parse(personalRaw || '{}') as { other?: unknown }; } catch { b = {}; }
      const me = auth.username.toLowerCase();
      // Per-account budget: each open creates a persistent room and
      // writes the other user's registry too, so an uncapped loop
      // could spam every chat list. Re-opening existing chats counts
      // too — 60/min is still far above tap-to-open use.
      const personalAllowed = await rateAllowed(env.PERSONAL_LIMITER ?? env.RATE_LIMIT, `personal:${me}`, personalLimiter);
      if (!personalAllowed) {
        headers.set('Retry-After', '60');
        return new Response(JSON.stringify({ error: 'Too many chats opened. Please wait a moment.' }), { status: 429, headers });
      }
      const other = typeof b.other === 'string' ? b.other.trim().toLowerCase() : '';
      if (!other || me === other) {
        return new Response(JSON.stringify({ error: 'Pick another user' }), { status: 400, headers });
      }
      const accounts = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
      const existsRes = await accounts.fetch(new Request(`https://do/exists?u=${encodeURIComponent(other)}`));
      const exists = (await existsRes.json().catch(() => ({}))) as { exists?: boolean; blocked?: string[] };
      if (!exists.exists) return new Response(JSON.stringify({ error: 'User not found' }), { status: 404, headers });
      if ((auth.blocked || []).map((u) => u.toLowerCase()).includes(other) ||
          (exists.blocked || []).map((u) => u.toLowerCase()).includes(me)) {
        return new Response(JSON.stringify({ error: 'Chat unavailable' }), { status: 403, headers });
      }
      const pair = [me, other].sort().join(':');
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`personal:${pair}`));
      const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      const roomCode = `P${hex.slice(0, 11)}`;
      const stub = roomsNs(env).get(roomsNs(env).idFromName(roomCode));
      // Init binds allowedUsers; on an existing room it binds if missing.
      // 409 = already bound (re-open) is success; anything else is a real
      // failure — never hand the client a dead room with a 200.
      const initRes = await stub.fetch(new Request('https://do/init', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomCode, mode: 'private', allowedUsers: [me, other], persistent: true }),
      }));
      if (!initRes.ok) {
        // Plain 409 = already bound to this pair (re-open, success).
        // conflict:true = bound to other users — never hand it out.
        const initBody = initRes.status === 409 ? (await initRes.json().catch(() => ({}))) as { conflict?: boolean } : {};
        if (initRes.status !== 409 || initBody.conflict) {
          return new Response(JSON.stringify({ error: 'Could not open chat. Please retry.' }), { status: 503, headers });
        }
      }
      // Register the pair server-side so the chat row exists on every
      // device (v1.2.30). Best-effort: a registry failure must not
      // block opening the chat itself; inbox backfill retries later.
      await accounts.fetch(new Request('https://do/personal-register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ a: me, b: other }),
      })).catch(() => null);
      return new Response(JSON.stringify({ roomCode, mode: 'private' }), { headers });
    }
    if ((url.pathname === '/api/group-open' || url.pathname === '/api/channel-open') && request.method === 'POST') {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      const auth = await verifyAuth(request, env);
      if (!auth) return unauthorized(headers);
      // Per-account budget (v1.2.56): group/channel open fans out to
      // room-access + info (+init) DO fetches and was the last
      // uncapped open path (personal/inbox/discovery already are).
      const openAllowed = await rateAllowed(env.PERSONAL_LIMITER ?? env.RATE_LIMIT, `open:${auth.username.toLowerCase()}`, personalLimiter);
      if (!openAllowed) {
        headers.set('Retry-After', '60');
        return new Response(JSON.stringify({ error: 'Too many chats opened. Please wait a moment.' }), { status: 429, headers });
      }
      const openRaw = await readBodyCapped(request, 16 * 1024);
      if (openRaw === null) return tooLarge(headers);
      let b: { roomCode?: unknown } = {};
      try { b = JSON.parse(openRaw || '{}') as { roomCode?: unknown }; } catch { b = {}; }
      const roomCode = normalizeRoomCode(typeof b.roomCode === 'string' ? b.roomCode : '');
      if (!isValidRoomCode(roomCode)) return new Response(JSON.stringify({ error: 'Invalid group' }), { status: 400, headers });
      const accounts = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
      const accessRes = await accounts.fetch(new Request(`https://do/room-access?roomCode=${encodeURIComponent(roomCode)}`, {
        headers: { Authorization: request.headers.get('Authorization') || '', Cookie: request.headers.get('Cookie') || '' },
      }));
      const access = (await accessRes.json().catch(() => ({}))) as { allowed?: boolean };
      if (!access.allowed) return new Response(JSON.stringify({ error: 'Join the group/channel first' }), { status: 403, headers });
      const stub = roomsNs(env).get(roomsNs(env).idFromName(roomCode));
      const info = await stub.fetch(new Request(`https://do/info?code=${roomCode}`));
      if (!info.ok && info.status !== 404) {
        return new Response(JSON.stringify({ error: 'Could not open chat. Please retry.' }), { status: 503, headers });
      }
      if (!info.ok) {
        const initRes = await stub.fetch(new Request('https://do/init', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode, mode: 'group', persistent: true }),
        }));
        if (!initRes.ok && initRes.status !== 409) {
          return new Response(JSON.stringify({ error: 'Could not open chat. Please retry.' }), { status: 503, headers });
        }
      }
      return new Response(JSON.stringify({ roomCode, mode: 'group' }), { headers });
    }

    // Server inbox summary (v1.2.29): last-message previews for every
    // joined cloud chat, so the chat list is fresh on any device
    // without opening each chat (before, only Saved had a server seed
    // and every other preview was device-local). Read-only: never
    // creates a room. Membership is the gate — groups/channels come
    // from the account registry (roomCode is only present for joined
    // chats, banned groups are filtered there), personal peers are
    // the device-known list the client sends and each room still
    // enforces allowedUsers, Saved is owner-bound. Unread (v1.2.30)
    // is counted from the server read marker only; a chat with no
    // marker gets no server unread, never a guess.
    if (url.pathname === '/api/inbox' && request.method === 'GET') {
      const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      const auth = await verifyAuth(request, env);
      if (!auth) return unauthorized(headers);
      const me = auth.username.toLowerCase();
      // Per-account budget (v1.2.53): one summary read fans out to the
      // account registry plus up to 80 room history reads, so an
      // authenticated loop could amplify ~85 DO fetches per request
      // without bound. Keyed by account, not IP, so shared NATs are
      // unaffected; the client treats 429 as "keep local previews".
      const inboxAllowed = await rateAllowed(env.INBOX_LIMITER ?? env.RATE_LIMIT, `inbox:${me}`, inboxLimiter);
      if (!inboxAllowed) {
        headers.set('Retry-After', '60');
        return new Response(JSON.stringify({ error: 'Too many requests. Please wait a moment.' }), { status: 429, headers });
      }
      const blocked = new Set((auth.blocked || []).map((u) => u.toLowerCase()));
      const accounts = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
      const authHeaders = { Authorization: request.headers.get('Authorization') || '', Cookie: request.headers.get('Cookie') || '' };
      const [groupsRes, channelsRes, registryRes, markersRes] = await Promise.all([
        accounts.fetch(new Request('https://do/groups?limit=500', { headers: authHeaders })).catch(() => null),
        accounts.fetch(new Request('https://do/channels?limit=500', { headers: authHeaders })).catch(() => null),
        accounts.fetch(new Request('https://do/personal-registry', { headers: authHeaders })).catch(() => null),
        accounts.fetch(new Request('https://do/read-markers', { headers: authHeaders })).catch(() => null),
      ]);
      if (!groupsRes?.ok || !channelsRes?.ok) {
        return new Response(JSON.stringify({ error: 'Could not load chat previews. Please retry.' }), { status: 503, headers });
      }
      const groupsData = (await groupsRes.json().catch(() => ({}))) as { groups?: Array<{ id?: unknown; roomCode?: unknown }> };
      const channelsData = (await channelsRes.json().catch(() => ({}))) as { channels?: Array<{ id?: unknown; roomCode?: unknown }> };
      type Target = { key: string; roomCode: string };
      const targets: Target[] = [{ key: 'saved', roomCode: await hashRoomCode('S', `saved:${me}`) }];
      for (const g of Array.isArray(groupsData.groups) ? groupsData.groups : []) {
        if (typeof g.id === 'string' && typeof g.roomCode === 'string' && isValidRoomCode(normalizeRoomCode(g.roomCode))) {
          targets.push({ key: `group:${g.id}`, roomCode: normalizeRoomCode(g.roomCode) });
        }
      }
      for (const c of Array.isArray(channelsData.channels) ? channelsData.channels : []) {
        if (typeof c.id === 'string' && typeof c.roomCode === 'string' && isValidRoomCode(normalizeRoomCode(c.roomCode))) {
          targets.push({ key: `channel:${c.id}`, roomCode: normalizeRoomCode(c.roomCode) });
        }
      }
      // Personal peers: server registry (every device) merged with the
      // device-known list. Device-known peers missing from the
      // registry are backfilled one-way (only my list grows; the
      // peer's row appears when the chat is actually opened).
      const registryData = registryRes?.ok
        ? (await registryRes.json().catch(() => ({}))) as { peers?: unknown } : {};
      const registryPeers = (Array.isArray(registryData.peers) ? registryData.peers : [])
        .filter((u): u is string => typeof u === 'string' && /^[A-Za-z0-9_]{3,24}$/.test(u))
        .filter((u) => u.toLowerCase() !== me && !blocked.has(u.toLowerCase()));
      const devicePeers = [...new Set((url.searchParams.get('personal') || '').split(',')
        .map((u) => u.trim().toLowerCase())
        .filter((u) => /^[a-z0-9_]{3,24}$/.test(u) && u !== me && !blocked.has(u)))].slice(0, 50);
      const known = new Set(registryPeers.map((u) => u.toLowerCase()));
      const missing = devicePeers.filter((u) => !known.has(u));
      if (missing.length) {
        await Promise.all(missing.map((peer) => accounts.fetch(new Request('https://do/personal-register', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ a: me, b: peer, oneWay: true }),
        })).catch(() => null)));
      }
      const peerNames = new Map<string, string>();
      for (const u of registryPeers) peerNames.set(u.toLowerCase(), u);
      for (const u of devicePeers) if (!peerNames.has(u)) peerNames.set(u, u);
      const peers = [...peerNames.keys()].slice(0, 50);
      const markersData = markersRes?.ok
        ? (await markersRes.json().catch(() => ({}))) as { markers?: unknown } : {};
      const markers = (markersData.markers && typeof markersData.markers === 'object' && !Array.isArray(markersData.markers))
        ? markersData.markers as Record<string, unknown> : {};
      for (const peer of peers) {
        const pair = [me, peer].sort().join(':');
        targets.push({ key: `personal:${peer}`, roomCode: await hashRoomCode('P', `personal:${pair}`) });
      }
      // Hard cap: one history read per chat must never fan out without
      // bound, shared fairly across kinds so personal previews are not
      // starved by a long group list (v1.2.48).
      const capped = capInboxTargets(targets, 80);
      const previews: Record<string, InboxPreviewPayload> = {};
      await Promise.all(capped.map(async (t) => {
        try {
          const stub = roomsNs(env).get(roomsNs(env).idFromName(t.roomCode));
          const hist = await stub.fetch(new Request('https://do/history?limit=50', {
            headers: { 'X-Username': auth.username },
          }));
          if (!hist.ok) return;
          const data = (await hist.json().catch(() => ({}))) as { messages?: Array<Record<string, unknown>> };
          const msgs = Array.isArray(data.messages) ? data.messages : [];
          const pv = previewFromMessages(msgs);
          if (pv) {
            const marker = markers[t.key];
            const unread = unreadFromMessages(msgs, me, typeof marker === 'number' ? marker : undefined);
            previews[t.key] = unread ? { ...pv, unread: unread.count, unreadCapped: unread.capped } : pv;
          }
        } catch { /* one dead room never breaks the whole list */ }
      }));
      return new Response(JSON.stringify({ previews, personalPeers: peers.map((u) => peerNames.get(u) || u), truncated: targets.length > capped.length }), { headers });
    }

    // Saved Messages last-message preview for the chat list: the list
    // preview is device-local, so a saved note from another device (or
    // after logout purge) showed the generic label until Saved was
    // opened on this device. Read-only: never creates the room.
    if (url.pathname === '/api/saved/preview' && request.method === 'GET') {
      const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      const auth = await verifyAuth(request, env);
      if (!auth) return unauthorized(headers);
      const me = auth.username.toLowerCase();
      const previewAllowed = await rateAllowed(env.PERSONAL_LIMITER ?? env.RATE_LIMIT, `saved-preview:${me}`, personalLimiter);
      if (!previewAllowed) {
        headers.set('Retry-After', '60');
        return new Response(JSON.stringify({ error: 'Too many requests. Please wait a moment.' }), { status: 429, headers });
      }
      const roomCode = await hashRoomCode('S', `saved:${me}`);
      const stub = roomsNs(env).get(roomsNs(env).idFromName(roomCode));
      const hist = await stub.fetch(new Request('https://do/history?limit=20', {
        headers: { 'X-Username': me },
      }));
      if (!hist.ok) return new Response(JSON.stringify({ preview: null }), { headers });
      const data = (await hist.json().catch(() => ({}))) as { messages?: Array<Record<string, unknown>> };
      return new Response(JSON.stringify({ preview: previewFromMessages(Array.isArray(data.messages) ? data.messages : []) }), { headers });
    }

    // Saved Messages: personal self-chat, deterministic room, owner-bound.
    if (url.pathname === '/api/saved' && request.method === 'POST') {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      const auth = await verifyAuth(request, env);
      if (!auth) return unauthorized(headers);
      const me = auth.username.toLowerCase();
      // Saved open touches the room init write path on every call.
      const savedAllowed = await rateAllowed(env.PERSONAL_LIMITER ?? env.RATE_LIMIT, `saved:${me}`, personalLimiter);
      if (!savedAllowed) {
        headers.set('Retry-After', '60');
        return new Response(JSON.stringify({ error: 'Too many chats opened. Please wait a moment.' }), { status: 429, headers });
      }
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`saved:${me}`));
      const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      const roomCode = `S${hex.slice(0, 11)}`;
      const stub = roomsNs(env).get(roomsNs(env).idFromName(roomCode));
      const initRes = await stub.fetch(new Request('https://do/init', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomCode, mode: 'group', allowedUsers: [me], persistent: true }),
      }));
      if (!initRes.ok) {
        // Plain 409 = already bound to this pair (re-open, success).
        // conflict:true = bound to other users — never hand it out.
        const initBody = initRes.status === 409 ? (await initRes.json().catch(() => ({}))) as { conflict?: boolean } : {};
        if (initRes.status !== 409 || initBody.conflict) {
          return new Response(JSON.stringify({ error: 'Could not open Saved Messages. Please retry.' }), { status: 503, headers });
        }
      }
      return new Response(JSON.stringify({ roomCode, mode: 'group' }), { headers });
    }

    // Server-verified forward (v1.2.38): the client names source chat
    // + message and target chat only. The server reads the source
    // message from its own room DO and derives the text and the
    // "Forwarded from" origin, so neither can be faked (before, the
    // client claimed both and /post trusted the claim). Membership
    // and canPost gates match a normal post; the personal block gate
    // applies to both chats. The target /post accepts the origin
    // only with X-Forward-Verified, set here and nowhere else.
    if (url.pathname === '/api/forward' && request.method === 'POST') {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      const fwdAllowed = await rateAllowed(env.ROOM_LIMITER ?? env.RATE_LIMIT, `forward:${clientIp}`, joinAttemptLimiter);
      if (!fwdAllowed) return new Response(JSON.stringify({ error: 'Too many attempts. Please wait a moment.' }), { status: 429, headers });
      const auth = await verifyAuth(request, env);
      if (!auth) return unauthorized(headers);
      const fwdRaw = await readBodyCapped(request, 16 * 1024);
      if (fwdRaw === null) return tooLarge(headers);
      let b: { sourceRoomCode?: unknown; targetRoomCode?: unknown; sourceMessageId?: unknown; messageId?: unknown } = {};
      try { b = JSON.parse(fwdRaw || '{}') as typeof b; } catch { b = {}; }
      const sourceCode = normalizeRoomCode(typeof b.sourceRoomCode === 'string' ? b.sourceRoomCode : '');
      const targetCode = normalizeRoomCode(typeof b.targetRoomCode === 'string' ? b.targetRoomCode : '');
      const sourceMessageId = typeof b.sourceMessageId === 'string' ? b.sourceMessageId : '';
      const messageId = typeof b.messageId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.messageId) ? b.messageId : '';
      if (!isValidRoomCode(sourceCode) || !isValidRoomCode(targetCode) ||
          !/^[A-Za-z0-9_-]{1,120}$/.test(sourceMessageId) || !messageId) {
        return new Response(JSON.stringify({ error: 'Invalid forward request' }), { status: 400, headers });
      }
      const [sourceAccess, targetAccess] = await Promise.all([
        roomAccess(env, sourceCode, auth.username),
        roomAccess(env, targetCode, auth.username),
      ]);
      if ((sourceAccess.known && !sourceAccess.allowed) || (targetAccess.known && !targetAccess.allowed)) {
        return new Response(JSON.stringify({ error: 'Join this group/channel first' }), { status: 403, headers });
      }
      if (targetAccess.known && !targetAccess.canPost) {
        return new Response(JSON.stringify({ error: 'Only admins/the channel owner can post here' }), { status: 403, headers });
      }
      // Personal block gate on both chats (same rule as /post): a
      // blocked pair neither forwards into nor out of the chat.
      for (const code of [sourceCode, targetCode]) {
        if (!/^P[0-9A-F]{11}$/.test(code)) continue;
        const me = auth.username.toLowerCase();
        let peer = '';
        try {
          const stub = roomsNs(env).get(roomsNs(env).idFromName(code));
          const auRes = await stub.fetch(new Request('https://do/allowed-users'));
          const au = (await auRes.json().catch(() => ({}))) as { allowedUsers?: unknown };
          const list = Array.isArray(au.allowedUsers)
            ? au.allowedUsers.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase())
            : [];
          peer = list.find((u) => u !== me) || '';
          if (peer) {
            const accounts = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
            const exRes = await accounts.fetch(new Request(`https://do/exists?u=${encodeURIComponent(peer)}`));
            const ex = (await exRes.json().catch(() => ({}))) as { blocked?: unknown };
            const peerBlockedMe = Array.isArray(ex.blocked) &&
              ex.blocked.some((u) => typeof u === 'string' && u.toLowerCase() === me);
            if ((auth.blocked || []).some((u) => u.toLowerCase() === peer) || peerBlockedMe) {
              return new Response(JSON.stringify({ error: 'Chat unavailable' }), { status: 403, headers });
            }
          }
        } catch (err) {
          console.error(JSON.stringify({ level: 'error', event: 'forward_block_gate_failed', error: String(err) }));
          return new Response(JSON.stringify({ error: 'Could not forward. Please retry.' }), { status: 503, headers });
        }
      }
      const sourceStub = roomsNs(env).get(roomsNs(env).idFromName(sourceCode));
      const srcRes = await sourceStub.fetch(new Request('https://do/forward-source', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Username': auth.username },
        body: JSON.stringify({ messageId: sourceMessageId }),
      }));
      const src = (await srcRes.json().catch(() => ({}))) as { text?: unknown; forwardedFrom?: unknown; error?: unknown };
      if (!srcRes.ok || typeof src.text !== 'string' || typeof src.forwardedFrom !== 'string') {
        const status = srcRes.status >= 400 && srcRes.status < 500 ? srcRes.status : 503;
        return new Response(JSON.stringify({ error: typeof src.error === 'string' ? src.error : 'Could not forward. Please retry.' }), { status, headers });
      }
      const targetStub = roomsNs(env).get(roomsNs(env).idFromName(targetCode));
      const postRes = await targetStub.fetch(new Request('https://do/post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Username': auth.username, 'X-Forward-Verified': '1' },
        body: JSON.stringify({ messageId, text: src.text, forwardedFrom: src.forwardedFrom }),
      }));
      const postHeaders = new Headers(postRes.headers);
      applySecurityHeaders(postHeaders, effectiveCorsOrigin);
      return new Response(postRes.body, { status: postRes.status, headers: postHeaders });
    }

    // "Connect to Muse" OAuth provider (v1.2.84): discovery,
    // dynamic registration, consent page, token exchange. The
    // token lands in the client's vault — no copy-paste. docs/API.md.
    if (url.pathname.startsWith('/oauth/')
        || url.pathname === '/.well-known/oauth-authorization-server') {
      const oauthRes = await handleOAuth(request, url, env, {
        accountsStub: (e) => accountsNs(e).get(accountsNs(e).idFromName('accounts')),
        roomStub: (e, code) => roomsNs(e).get(roomsNs(e).idFromName(code)),
        verifyAuth, roomAccess, readBodyCapped, readBinaryCapped, applySecurityHeaders,
        corsOrigin: null, clientIp,
      });
      if (oauthRes) return oauthRes;
    }

    // Bot/agent API (v1.2.62): /api/bots* owner management and
    // /api/v1/* scoped bot-token REST. See docs/API.md.
    if (url.pathname.startsWith('/api/bots') || url.pathname.startsWith('/api/v1/')) {
      const deps: BotRouteDeps = {
        accountsStub: (e) => accountsNs(e).get(accountsNs(e).idFromName('accounts')),
        roomStub: (e, code) => roomsNs(e).get(roomsNs(e).idFromName(code)),
        verifyAuth, roomAccess, readBodyCapped, readBinaryCapped, applySecurityHeaders,
        corsOrigin: url.pathname.startsWith('/api/v1/') && origin ? origin : effectiveCorsOrigin,
      };
      const botRes = url.pathname.startsWith('/api/v1/')
        ? await handleBotApi(request, url, env, deps)
        : await handleBotManagement(request, url, env, deps);
      if (botRes) return botRes;
    }

    // 1. POST /api/rooms - Create a new ephemeral room
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      const createAllowed = await rateAllowed(env.ROOM_LIMITER ?? env.RATE_LIMIT, `create:${clientIp}`, roomCreationLimiter);
      if (!createAllowed) {
        const rateLimitHeaders = new Headers({
          'Content-Type': 'application/json',
          'Retry-After': '60',
        });
        applySecurityHeaders(rateLimitHeaders, effectiveCorsOrigin);
        return new Response(
          JSON.stringify({
            error: 'Too many rooms created from this IP. Please wait before trying again.',
          }),
          {
            status: 429,
            headers: rateLimitHeaders,
          }
        );
      }

      // Room mode: an empty body defaults to 'private' (backward
      // compatible); malformed JSON or an invalid mode is a 400 rather than
      // silently creating the wrong kind of room.
      const rawBody = await readBodyCapped(request, 64 * 1024).catch(() => '');
      if (rawBody === null) {
        const errResp = new Response(
          JSON.stringify({ error: 'Request body too large' }),
          { status: 413, headers: { 'Content-Type': 'application/json' } }
        );
        applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
        return errResp;
      }
      let mode: RoomMode = 'private';
      if (rawBody.trim()) {
        let createBody: { mode?: unknown };
        try {
          createBody = JSON.parse(rawBody) as { mode?: unknown };
        } catch {
          const errResp = new Response(
            JSON.stringify({ error: 'Invalid JSON body' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
          applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
          return errResp;
        }
        if (!createBody || typeof createBody !== 'object' || Array.isArray(createBody)) {
          const errResp = new Response(
            JSON.stringify({ error: 'Invalid JSON body' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
          applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
          return errResp;
        }
        if (createBody.mode !== undefined) {
          if (!isRoomMode(createBody.mode)) {
            const errResp = new Response(
              JSON.stringify({ error: "Invalid room mode. Use 'private' or 'group'." }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
            applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
            return errResp;
          }
          mode = createBody.mode;
        }
      }

      // Generate a code, retrying if it collides with a live room. The DO
      // returns 409 instead of overwriting that room.
      let roomCode = '';
      let initialized = false;
      for (let attempt = 0; attempt < 5 && !initialized; attempt += 1) {
        roomCode = generateRoomCode();
        const doId = roomsNs(env).idFromName(roomCode);
        const roomStub = roomsNs(env).get(doId);
        const initResponse = await roomStub.fetch(new Request('https://do/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode, mode }),
        }));
        if (initResponse.ok) {
          initialized = true;
        } else if (initResponse.status !== 409) {
          const errResp = new Response(
            JSON.stringify({ error: 'Could not create room. Please retry.' }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          );
          applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
          return errResp;
        }
      }
      if (!initialized) {
        const errResp = new Response(
          JSON.stringify({ error: 'Could not allocate a room code. Please retry.' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
        applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
        return errResp;
      }

      const responsePayload = {
        roomCode,
        mode,
        maxParticipants: maxParticipantsForMode(mode),
        createdAt: Date.now(),
        expiresInMinutes: 15,
      };

      const response = new Response(JSON.stringify(responsePayload), {
        status: 201,
        headers: {
          'Content-Type': 'application/json',
        },
      });
      applySecurityHeaders(response.headers, effectiveCorsOrigin);
      return response;
    }

    // Match /api/rooms/:code or /api/rooms/:code/(ws|info)
    const match = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)(?:\/(ws|info|ensure|history|post|poll|poll-vote|polls|approval|approval-decide|approvals|attachment|attachment-stream|upload-init|upload-chunk|upload-status|upload-complete|upload-abort|delete-message|edit-message|clear-history|pin|pinned|react|delete-for-me|schedule|scheduled|schedule-cancel|receipts|search))?$/);
    if (match) {
      const rawCode = match[1];
      const action = match[2] || 'info';
      const roomCode = normalizeRoomCode(rawCode);

      if (!isValidRoomCode(roomCode)) {
        const errResp = new Response(
          JSON.stringify({ error: 'Invalid room code format' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
        applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
        return errResp;
      }

      // Info polling and WebSocket joins have separate budgets so waiting-
      // room presence checks cannot starve a peer trying to join.
      const joinAllowed = (action === 'upload-chunk' || action === 'upload-status' || action === 'attachment-stream')
        ? true
        : await rateAllowed(
          env.ROOM_LIMITER ?? env.RATE_LIMIT, `${action}:${clientIp}`,
          action === 'info' ? roomInfoLimiter : joinAttemptLimiter,
        );
      if (!joinAllowed) {
        const errResp = new Response(
          JSON.stringify({ error: 'Too many attempts. Please wait a moment.' }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
        applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
        return errResp;
      }

      const doId = roomsNs(env).idFromName(roomCode);
      const roomStub = roomsNs(env).get(doId);

      if (action === 'ensure' && request.method === 'POST') {
        const auth = await verifyAuth(request, env);
        if (!auth) {
          const headers = new Headers({ 'Content-Type': 'application/json' });
          applySecurityHeaders(headers, effectiveCorsOrigin);
          return unauthorized(headers);
        }
        // Code-as-room (Abhishek, 2026-12-14): any typed code joins —
        // if the room does not exist yet, create it as a group room.
        // Personal/Saved codes are deterministic (P/S + hash): never
        // let ensure squat one as an ad-hoc group room.
        if (/^[PS][0-9A-F]{11}$/.test(roomCode)) {
          const headers = new Headers({ 'Content-Type': 'application/json' });
          applySecurityHeaders(headers, effectiveCorsOrigin);
          return new Response(JSON.stringify({ error: 'Invalid room code' }), { status: 400, headers });
        }
        const infoRes = await roomStub.fetch(new Request(`https://do/info?code=${roomCode}`));
        if (infoRes.ok) {
          const info = await infoRes.json() as { isExpired?: boolean };
          if (!info.isExpired) {
            const headers = new Headers({ 'Content-Type': 'application/json' });
            applySecurityHeaders(headers, effectiveCorsOrigin);
            return new Response(JSON.stringify({ roomCode, created: false }), { status: 200, headers });
          }
        }
        const initResponse = await roomStub.fetch(new Request('https://do/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode, mode: 'group' }),
        }));
        const headers = new Headers({ 'Content-Type': 'application/json' });
        applySecurityHeaders(headers, effectiveCorsOrigin);
        if (initResponse.ok || initResponse.status === 409) {
          return new Response(JSON.stringify({ roomCode, created: initResponse.ok, mode: 'group', maxParticipants: 10 }), { status: initResponse.ok ? 201 : 200, headers });
        }
        return new Response(JSON.stringify({ error: 'Could not create room. Please retry.' }), { status: 503, headers });
      }

      if (action === 'history' || action === 'post' || action === 'poll' || action === 'poll-vote' || action === 'polls' || action === 'approval' || action === 'approval-decide' || action === 'approvals' || action === 'attachment' || action === 'attachment-stream' || action === 'upload-init' || action === 'upload-chunk' || action === 'upload-status' || action === 'upload-complete' || action === 'upload-abort' || action === 'delete-message' || action === 'edit-message' || action === 'clear-history' || action === 'pin' || action === 'pinned' || action === 'react' || action === 'delete-for-me' || action === 'schedule' || action === 'scheduled' || action === 'schedule-cancel' || action === 'receipts' || action === 'search') {
        const auth = await verifyAuth(request, env);
        if (!auth) {
          const headers = new Headers({ 'Content-Type': 'application/json' });
          applySecurityHeaders(headers, effectiveCorsOrigin);
          return unauthorized(headers);
        }
        // Known group/channel rooms: membership required for history,
        // polls and posting; onlyAdminsPost/channel-owner enforced via
        // canPost. Unknown codes are ad-hoc/personal rooms, gated by
        // allowedUsers inside the room DO.
        const access = await roomAccess(env, roomCode, auth.username);
        const gateHeaders = new Headers({ 'Content-Type': 'application/json' });
        applySecurityHeaders(gateHeaders, effectiveCorsOrigin);
        if (access.known && !access.allowed) {
          return new Response(JSON.stringify({ error: 'Join this group/channel first' }), { status: 403, headers: gateHeaders });
        }
        if (access.known && action === 'clear-history' && !(access as { isAdmin?: boolean }).isAdmin) {
          return new Response(JSON.stringify({ error: 'Only admins/the channel owner can clear history here' }), { status: 403, headers: gateHeaders });
        }
        if (access.known && action === 'pin' && access.kind === 'channel' && !access.canPost) {
          return new Response(JSON.stringify({ error: 'Only the channel owner can pin here' }), { status: 403, headers: gateHeaders });
        }
        if (access.known && (action === 'post' || action === 'poll' || action === 'approval' || action === 'schedule' || action === 'upload-init' || action === 'upload-complete') && !access.canPost) {
          return new Response(JSON.stringify({ error: 'Only admins/the channel owner can post here' }), { status: 403, headers: gateHeaders });
        }
        // Block gate (personal chats): opening a chat checks blocks,
        // but an already-open chat kept accepting posts after a block.
        // Freeze visible writes (post/poll/vote/edit/pin/react/delete) and
        // clear-history (a blocked peer must not wipe both sides' chat) when
        // either side has blocked the other; history and deleting your
        // own messages stay available. Group behaviour is unchanged.
        if (/^P[0-9A-F]{11}$/.test(roomCode) &&
            (action === 'post' || action === 'poll' || action === 'poll-vote' || action === 'approval' || action === 'approval-decide' || action === 'upload-init' || action === 'upload-complete' ||
             action === 'edit-message' || action === 'pin' || action === 'react' ||
             action === 'delete-message' || action === 'clear-history' || action === 'schedule')) {
          const me = auth.username.toLowerCase();
          let peer = '';
          try {
            const auRes = await roomStub.fetch(new Request('https://do/allowed-users'));
            const au = (await auRes.json().catch(() => ({}))) as { allowedUsers?: unknown };
            const list = Array.isArray(au.allowedUsers)
              ? au.allowedUsers.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase())
              : [];
            peer = list.find((u) => u !== me) || '';
          } catch (err) {
            console.error(JSON.stringify({ level: 'error', event: 'personal_block_gate_failed', error: String(err) }));
            return new Response(JSON.stringify({ error: 'Could not send. Please retry.' }), { status: 503, headers: gateHeaders });
          }
          if (peer) {
            let peerBlockedMe = false;
            try {
              const accounts = accountsNs(env).get(accountsNs(env).idFromName('accounts'));
              const exRes = await accounts.fetch(new Request(`https://do/exists?u=${encodeURIComponent(peer)}`));
              const ex = (await exRes.json().catch(() => ({}))) as { blocked?: unknown };
              peerBlockedMe = Array.isArray(ex.blocked) &&
                ex.blocked.some((u) => typeof u === 'string' && u.toLowerCase() === me);
            } catch (err) {
              console.error(JSON.stringify({ level: 'error', event: 'personal_block_gate_failed', error: String(err) }));
              return new Response(JSON.stringify({ error: 'Could not send. Please retry.' }), { status: 503, headers: gateHeaders });
            }
            if ((auth.blocked || []).some((u) => u.toLowerCase() === peer) || peerBlockedMe) {
              return new Response(JSON.stringify({ error: 'Chat unavailable' }), { status: 403, headers: gateHeaders });
            }
          }
        }
        // Upload chunks are binary (1 MiB); everything else JSON.
        // Poster thumbnails ride upload-init, hence its larger cap.
        const isChunk = action === 'upload-chunk';
        const roomBody = request.method === 'POST'
          ? (isChunk
            ? await readBinaryCapped(request, 1024 * 1024 + 64 * 1024)
            : await readBodyCapped(request, action === 'post' ? 6 * 1024 * 1024 : action === 'upload-init' ? 256 * 1024 : 64 * 1024))
          : undefined;
        if (roomBody === null) return tooLarge(gateHeaders);
        const fwdHeaders: Record<string, string> = {
          'Content-Type': isChunk ? 'application/octet-stream' : 'application/json',
          'X-Username': auth.username,
        };
        const rangeHeader = request.headers.get('Range');
        if (rangeHeader) fwdHeaders.Range = rangeHeader;
        const chunkHash = request.headers.get('X-Chunk-Sha256');
        if (chunkHash) fwdHeaders['X-Chunk-Sha256'] = chunkHash;
        const keepSearch = action === 'attachment' || action === 'attachment-stream'
          || action === 'history' || action === 'upload-chunk' || action === 'upload-status' || action === 'search';
        const doResponse = await roomStub.fetch(new Request(`https://do/${action}${keepSearch ? url.search : ''}`, {
          method: request.method,
          headers: fwdHeaders,
          body: roomBody,
        }));
        const headers = new Headers(doResponse.headers);
        applySecurityHeaders(headers, effectiveCorsOrigin);
        return new Response(doResponse.body, { status: doResponse.status, headers });
      }
      if (action === 'info') {
        const doResponse = await roomStub.fetch(new Request(`https://do/info?code=${roomCode}`));
        const headers = new Headers(doResponse.headers);
        applySecurityHeaders(headers, effectiveCorsOrigin);
        return new Response(doResponse.body, {
          status: doResponse.status,
          headers,
        });
      }

      if (action === 'ws') {
        // Forward WebSocket upgrade request to the Durable Object
        const doUrl = new URL(request.url);
        doUrl.pathname = '/ws';
        return roomStub.fetch(new Request(doUrl.toString(), request));
      }
    }

    // Default 404 for unknown API endpoints
    if (url.pathname.startsWith('/api/')) {
      const errHeaders = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(errHeaders, effectiveCorsOrigin);
      return new Response(JSON.stringify({ error: 'Endpoint not found' }), {
        status: 404,
        headers: errHeaders,
      });
    }

    // Serve static frontend assets from dist/ with SPA fallback only for
    // navigation-like paths. A missing .js/.css asset must 404, not return
    // HTML that the browser then tries to execute as a script.
    if (env.ASSETS) {
      let response = await env.ASSETS.fetch(request);
      const looksLikeFile = /\.[A-Za-z0-9]{1,12}$/.test(url.pathname);
      if (
        response.status === 404 &&
        request.method === 'GET' &&
        !url.pathname.startsWith('/api/') &&
        !looksLikeFile
      ) {
        const indexUrl = new URL('/index.html', request.url);
        response = await env.ASSETS.fetch(new Request(indexUrl.toString(), request));
      }

      const newHeaders = new Headers(response.headers);
      applySecurityHeaders(newHeaders);
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('text/html')) {
        newHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (url.pathname.startsWith('/assets/')) {
        // Vite asset filenames are content-hashed.
        newHeaders.set('Cache-Control', 'public, max-age=31536000, immutable');
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      });
    }

    const gatewayHeaders = new Headers();
    applySecurityHeaders(gatewayHeaders, effectiveCorsOrigin);
    return new Response('VoidChat API Gateway', { status: 200, headers: gatewayHeaders });
}
