/**
 * VoidChat Cloudflare Worker
 *
 * Edge router routing HTTP and WebSocket connections to isolated Room Durable Objects.
 */

import { Env } from './types.ts';
import { RoomDurableObject } from './room-do.ts';
import { AuthDurableObject } from './auth-do.ts';
import { generateRoomCode, normalizeRoomCode, isValidRoomCode } from '../src/utils/room-code.ts';
import { roomCreationLimiter, joinAttemptLimiter, roomInfoLimiter } from './rate-limit.ts';
import { isRoomMode, maxParticipantsForMode, RoomMode } from '../src/types/protocol.ts';

export { RoomDurableObject, AuthDurableObject };

function getClientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    '127.0.0.1';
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
    "default-src 'self'; connect-src 'self' https: http: ws: wss: blob:; font-src 'self' https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';"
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
    if (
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const clientIp = getClientIp(request);
    const origin = request.headers.get('Origin');

    // Trusted CORS Origins (strict verification, no arbitrary origin reflection)
    const originAllowed = isOriginAllowed(origin, url);
    const effectiveCorsOrigin = origin && originAllowed ? origin : null;

    // Handle preflight CORS requests
    if (request.method === 'OPTIONS') {
      if (originAllowed) {
        const headers = new Headers({
          'Access-Control-Allow-Origin': effectiveCorsOrigin || url.origin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Upgrade, Authorization, X-Requested-With',
          'Access-Control-Max-Age': '86400',
          'Vary': 'Origin',
        });
        return new Response(null, { headers, status: 204 });
      }
      return new Response('CORS Preflight Forbidden', { status: 403 });
    }

    // Strict CORS check on API endpoints: block unauthorized cross-origin requests
    if (url.pathname.startsWith('/api/') && origin && !originAllowed) {
      return new Response(
        JSON.stringify({ error: 'Origin not allowed by CORS policy' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Auth: POST /api/auth/signup | /api/auth/login
    if ((url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/login') && request.method === 'POST') {
      const stub = env.ACCOUNTS.get(env.ACCOUNTS.idFromName('accounts'));
      const action = url.pathname.endsWith('signup') ? '/signup' : '/login';
      const res = await stub.fetch(new Request(`https://do${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: await request.text(),
      }));
      const headers = new Headers(res.headers);
      applySecurityHeaders(headers, effectiveCorsOrigin);
      return new Response(res.body, { status: res.status, headers });
    }

    // Code-free chats (Abhishek): users, groups, personal open by username.
    if (url.pathname === '/api/profile' || url.pathname === '/api/sessions' || url.pathname === '/api/sessions/revoke' || url.pathname.startsWith('/api/2fa/') || url.pathname === '/api/stories' || url.pathname === '/api/bots' || url.pathname === '/api/users' || url.pathname === '/api/groups' || url.pathname === '/api/groups/join' || url.pathname === '/api/groups/manage' || url.pathname === '/api/groups/invite' || url.pathname === '/api/channels' || url.pathname === '/api/channels/subscribe') {
      const stub = env.ACCOUNTS.get(env.ACCOUNTS.idFromName('accounts'));
      const path = url.pathname.replace('/api', '') + url.search;
      const res = await stub.fetch(new Request(`https://do${path}`, {
        method: request.method,
        headers: { 'Content-Type': 'application/json', Authorization: request.headers.get('Authorization') || '' },
        body: request.method === 'POST' ? await request.text() : undefined,
      }));
      const headers = new Headers(res.headers);
      applySecurityHeaders(headers, effectiveCorsOrigin);
      return new Response(res.body, { status: res.status, headers });
    }
    if (url.pathname === '/api/personal' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { me?: unknown; other?: unknown };
      const me = typeof b.me === 'string' ? b.me.trim().toLowerCase() : '';
      const other = typeof b.other === 'string' ? b.other.trim().toLowerCase() : '';
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      if (!me || !other || me === other) {
        return new Response(JSON.stringify({ error: 'Pick another user' }), { status: 400, headers });
      }
      const pair = [me, other].sort().join(':');
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`personal:${pair}`));
      const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      const roomCode = `P${hex.slice(0, 11)}`;
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomCode));
      const info = await stub.fetch(new Request(`https://do/info?code=${roomCode}`));
      if (!info.ok) {
        await stub.fetch(new Request('https://do/init', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode, mode: 'private' }),
        }));
      }
      return new Response(JSON.stringify({ roomCode, mode: 'private' }), { headers });
    }
    if ((url.pathname === '/api/group-open' || url.pathname === '/api/channel-open') && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { roomCode?: unknown };
      const roomCode = normalizeRoomCode(typeof b.roomCode === 'string' ? b.roomCode : '');
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      if (!isValidRoomCode(roomCode)) return new Response(JSON.stringify({ error: 'Invalid group' }), { status: 400, headers });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomCode));
      const info = await stub.fetch(new Request(`https://do/info?code=${roomCode}`));
      if (!info.ok) {
        await stub.fetch(new Request('https://do/init', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode, mode: 'group' }),
        }));
      }
      return new Response(JSON.stringify({ roomCode, mode: 'group' }), { headers });
    }

    // Saved Messages (Phase 2): personal self-chat, deterministic room.
    if (url.pathname === '/api/saved' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { me?: unknown };
      const me = typeof b.me === 'string' ? b.me.trim().toLowerCase() : '';
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applySecurityHeaders(headers, effectiveCorsOrigin);
      if (!me) return new Response(JSON.stringify({ error: 'Login required' }), { status: 400, headers });
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`saved:${me}`));
      const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      const roomCode = `S${hex.slice(0, 11)}`;
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomCode));
      const info = await stub.fetch(new Request(`https://do/info?code=${roomCode}`));
      if (!info.ok) {
        await stub.fetch(new Request('https://do/init', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode, mode: 'group' }),
        }));
      }
      return new Response(JSON.stringify({ roomCode, mode: 'group' }), { headers });
    }

    // 1. POST /api/rooms - Create a new ephemeral room
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      const rateCheck = roomCreationLimiter.check(clientIp);
      if (!rateCheck.allowed) {
        const rateLimitHeaders = new Headers({
          'Content-Type': 'application/json',
          'Retry-After': Math.ceil(rateCheck.retryAfterMs / 1000).toString(),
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
      const rawBody = await request.text().catch(() => '');
      if (rawBody.length > 64 * 1024) {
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
        const doId = env.ROOMS.idFromName(roomCode);
        const roomStub = env.ROOMS.get(doId);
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
    const match = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)(?:\/(ws|info|ensure|history|post|poll|poll-vote|polls))?$/);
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
      const rateCheck = action === 'info'
        ? roomInfoLimiter.check(clientIp)
        : joinAttemptLimiter.check(clientIp);
      if (!rateCheck.allowed) {
        const errResp = new Response(
          JSON.stringify({ error: 'Too many attempts. Please wait a moment.' }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
        applySecurityHeaders(errResp.headers, effectiveCorsOrigin);
        return errResp;
      }

      const doId = env.ROOMS.idFromName(roomCode);
      const roomStub = env.ROOMS.get(doId);

      if (action === 'ensure' && request.method === 'POST') {
        // Code-as-room (Abhishek, 2026-12-14): any typed code joins —
        // if the room does not exist yet, create it as a group room.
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

      if (action === 'history') {
        const doResponse = await roomStub.fetch(new Request('https://do/history'));
        const headers = new Headers(doResponse.headers);
        applySecurityHeaders(headers, effectiveCorsOrigin);
        return new Response(doResponse.body, { status: doResponse.status, headers });
      }

      if (action === 'post' && request.method === 'POST') {
        // Stored post (channels / Saved Messages): no peer needed.
        const doResponse = await roomStub.fetch(new Request('https://do/post', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: await request.text(),
        }));
        const headers = new Headers(doResponse.headers);
        applySecurityHeaders(headers, effectiveCorsOrigin);
        return new Response(doResponse.body, { status: doResponse.status, headers });
      }

      if (action === 'poll' || action === 'poll-vote' || action === 'polls') {
        const doResponse = await roomStub.fetch(new Request(`https://do/${action}`, {
          method: request.method, headers: { 'Content-Type': 'application/json' },
          body: request.method === 'POST' ? await request.text() : undefined,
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
  },
};
