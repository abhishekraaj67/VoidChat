/**
 * Bot/agent REST API (v1.2.62) — see docs/API.md.
 *
 * Two surfaces:
 * - /api/bots*  owner-session management (create/list/rotate/revoke/
 *   update/audit). Plain token + webhook secret are returned once,
 *   by the Auth DO, at create/rotate time only.
 * - /api/v1/*   bot-token API. A token acts as its owner ONLY inside
 *   the conversations approved for that bot; scope is checked before
 *   any room is touched, then live membership/canPost/block gates run
 *   exactly like a normal user post. Sends require an
 *   Idempotency-Key and derive their message id from it, so a replay
 *   can never post twice.
 */
import { Env } from './types.ts';
import { normalizeRoomCode, isValidRoomCode } from '../src/utils/room-code.ts';
import { botApiLimiter, botSendLimiter, botChunkLimiter } from './rate-limit.ts';
import { UPLOAD_CHUNK_BYTES } from '../src/utils/file-types.ts';
import { sha256Hex } from './bot-api.ts';
import { computeTickStatus, sanitizeReceipts } from '../src/utils/receipts.ts';

export interface RoomAccessInfo { allowed?: boolean; canPost?: boolean; known?: boolean; kind?: string; isAdmin?: boolean }
export interface BotRouteDeps {
  accountsStub(env: Env): { fetch(r: Request): Promise<Response> };
  roomStub(env: Env, roomCode: string): { fetch(r: Request): Promise<Response> };
  verifyAuth(request: Request, env: Env): Promise<{ username: string; blocked: string[]; sessionCreatedAt?: number } | null>;
  roomAccess(env: Env, roomCode: string, username: string): Promise<RoomAccessInfo>;
  readBodyCapped(request: Request, maxBytes: number): Promise<string | null>;
  readBinaryCapped(request: Request, maxBytes: number): Promise<ArrayBuffer | null>;
  applySecurityHeaders(headers: Headers, allowedOrigin?: string | null): void;
  corsOrigin: string | null;
}

interface BotIdentity { id: string; owner: string; name: string; conversations: string[] }

function baseHeaders(deps: BotRouteDeps): Headers {
  const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  deps.applySecurityHeaders(headers, deps.corsOrigin);
  return headers;
}
function err(deps: BotRouteDeps, status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: baseHeaders(deps) });
}
function ok(deps: BotRouteDeps, body: unknown, status = 200, extra?: Record<string, string>): Response {
  const headers = baseHeaders(deps);
  for (const [k, v] of Object.entries(extra || {})) headers.set(k, v);
  return new Response(JSON.stringify(body), { status, headers });
}
async function audit(
  deps: BotRouteDeps, env: Env, botId: string, action: string,
  conversationId: string | undefined, status: number, detail?: string,
): Promise<void> {
  try {
    await deps.accountsStub(env).fetch(new Request('https://do/bot-audit', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId, action, conversationId, status, detail }),
    }));
  } catch { /* audit is best-effort; the API result stands */ }
}
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

/** Owner may approve a conversation for a bot only if the owner can
 *  actually access it right now (known group/channel membership, or
 *  personal/Saved allowedUsers, or an existing ad-hoc room). */
export async function ownerCanApprove(
  deps: BotRouteDeps, env: Env, owner: string, roomCode: string,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  const access = await deps.roomAccess(env, roomCode, owner);
  if (access.known) {
    return access.allowed
      ? { ok: true }
      : { ok: false, status: 403, message: `You are not a member of conversation ${roomCode}` };
  }
  // Saved Messages: the deterministic code is derivable from the
  // owner alone, so approving it never needs a prior open; init the
  // room exactly like /api/saved does.
  const savedCode = `S${(await sha256Hex(`saved:${owner.toLowerCase()}`)).slice(0, 11).toUpperCase()}`;
  if (roomCode === savedCode) {
    const stub = deps.roomStub(env, roomCode);
    const initRes = await stub.fetch(new Request('https://do/init', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomCode, mode: 'group', allowedUsers: [owner.toLowerCase()], persistent: true }),
    })).catch(() => null);
    if (initRes && (initRes.ok || initRes.status === 409)) return { ok: true };
    return { ok: false, status: 503, message: 'Could not open Saved Messages. Please retry.' };
  }
  const stub = deps.roomStub(env, roomCode);
  try {
    const auRes = await stub.fetch(new Request('https://do/allowed-users'));
    const au = (await auRes.json().catch(() => ({}))) as { allowedUsers?: unknown };
    const list = Array.isArray(au.allowedUsers)
      ? au.allowedUsers.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase()) : [];
    if (list.length) {
      return list.includes(owner.toLowerCase())
        ? { ok: true }
        : { ok: false, status: 403, message: `You are not a member of conversation ${roomCode}` };
    }
    const info = await stub.fetch(new Request(`https://do/info?code=${roomCode}`));
    if (!info.ok) return { ok: false, status: 404, message: `Conversation ${roomCode} not found` };
    return { ok: true };
  } catch {
    return { ok: false, status: 503, message: 'Could not verify conversation. Please retry.' };
  }
}

export async function handleBotManagement(
  request: Request, url: URL, env: Env, deps: BotRouteDeps,
): Promise<Response | null> {
  if (!/^\/api\/bots(?:\/[A-Za-z0-9_-]{4,40}(?:\/(?:rotate|revoke|update|audit))?)?$/.test(url.pathname)) return null;
  const auth = await deps.verifyAuth(request, env);
  if (!auth) return err(deps, 401, 'unauthorized', 'Login required');
  if (!botApiLimiter.check(`mgmt:${auth.username.toLowerCase()}`).allowed) {
    return err(deps, 429, 'rate_limited', 'Too many requests. Please wait a moment.');
  }
  let body: string | undefined;
  if (request.method === 'POST') {
    const raw = await deps.readBodyCapped(request, 64 * 1024);
    if (raw === null) return err(deps, 413, 'body_too_large', 'Request body too large');
    body = raw || '{}';
    // Approving conversations: verify the owner can access each one
    // before the scope is stored (create + update only).
    if (url.pathname === '/api/bots' || url.pathname.endsWith('/update')) {
      let parsed: { conversations?: unknown } = {};
      try { parsed = JSON.parse(body) as { conversations?: unknown }; } catch {
        return err(deps, 400, 'invalid_json', 'Invalid JSON body');
      }
      if (Array.isArray(parsed.conversations)) {
        for (const item of parsed.conversations.slice(0, 50)) {
          if (typeof item !== 'string') continue; // Auth DO validates shape
          const code = normalizeRoomCode(item);
          if (!isValidRoomCode(code)) continue;
          const verdict = await ownerCanApprove(deps, env, auth.username, code);
          if (!verdict.ok) return err(deps, verdict.status, 'conversation_not_accessible', verdict.message);
        }
      }
    }
  }
  const path = url.pathname.replace('/api', '') + url.search;
  const res = await deps.accountsStub(env).fetch(new Request(`https://do${path}`, {
    method: request.method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: request.headers.get('Authorization') || '',
      Cookie: request.headers.get('Cookie') || '',
    },
    body,
  }));
  const headers = new Headers(res.headers);
  deps.applySecurityHeaders(headers, deps.corsOrigin);
  headers.set('Cache-Control', 'no-store');
  return new Response(res.body, { status: res.status, headers });
}

// --- Bot-token API ---------------------------------------------------------

async function verifyBot(
  request: Request, env: Env, deps: BotRouteDeps,
): Promise<BotIdentity | null> {
  const header = request.headers.get('Authorization') || '';
  const token = /^Bearer\s+(vcbot_[A-Za-z0-9_-]{20,80})$/i.exec(header.trim())?.[1] || '';
  if (!token) return null;
  try {
    const res = await deps.accountsStub(env).fetch(new Request('https://do/bot-verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    }));
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as { bot?: BotIdentity };
    return data.bot && typeof data.bot.id === 'string' ? data.bot : null;
  } catch {
    return null; // fail closed
  }
}

/** Scope first (before any room touch), then live membership /
 *  canPost / personal-block gates, mirroring a normal user post. */
async function gateConversation(
  deps: BotRouteDeps, env: Env, bot: BotIdentity, roomCode: string, write: boolean,
): Promise<Response | null> {
  if (!bot.conversations.includes(roomCode)) {
    return err(deps, 403, 'conversation_not_approved',
      'This bot is not approved for that conversation');
  }
  const access = await deps.roomAccess(env, roomCode, bot.owner);
  if (access.known && !access.allowed) {
    return err(deps, 403, 'not_a_member', 'The bot owner is no longer a member of this conversation');
  }
  if (write && access.known && !access.canPost) {
    return err(deps, 403, 'cannot_post', 'Only admins/the channel owner can post here');
  }
  if (access.known && access.allowed) {
    // Fresh group/channel: the room DO is created on first open.
    // A bot may be the first to touch it, so init like group-open.
    try {
      const stub = deps.roomStub(env, roomCode);
      const info = await stub.fetch(new Request(`https://do/info?code=${roomCode}`));
      if (!info.ok) {
        const initRes = await stub.fetch(new Request('https://do/init', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode, mode: 'group', persistent: true }),
        }));
        if (!initRes.ok && initRes.status !== 409) {
          return err(deps, 503, 'unavailable', 'Could not open conversation. Please retry.');
        }
      }
    } catch {
      return err(deps, 503, 'unavailable', 'Could not open conversation. Please retry.');
    }
  }
  if (write && /^P[0-9A-F]{11}$/.test(roomCode)) {
    // Personal block gate, same rule as the user post path.
    try {
      const stub = deps.roomStub(env, roomCode);
      const auRes = await stub.fetch(new Request('https://do/allowed-users'));
      const au = (await auRes.json().catch(() => ({}))) as { allowedUsers?: unknown };
      const list = Array.isArray(au.allowedUsers)
        ? au.allowedUsers.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase()) : [];
      const me = bot.owner.toLowerCase();
      const peer = list.find((u) => u !== me) || '';
      if (peer) {
        const accounts = deps.accountsStub(env);
        const [mineRes, peerRes] = await Promise.all([
          accounts.fetch(new Request(`https://do/exists?u=${encodeURIComponent(me)}`)),
          accounts.fetch(new Request(`https://do/exists?u=${encodeURIComponent(peer)}`)),
        ]);
        const blockedOf = async (r: Response) => {
          const d = (await r.json().catch(() => ({}))) as { blocked?: unknown };
          return Array.isArray(d.blocked)
            ? d.blocked.filter((u): u is string => typeof u === 'string').map((u) => u.toLowerCase()) : [];
        };
        if ((await blockedOf(mineRes)).includes(peer) || (await blockedOf(peerRes)).includes(me)) {
          return err(deps, 403, 'chat_unavailable', 'Chat unavailable');
        }
      }
    } catch {
      return err(deps, 503, 'unavailable', 'Could not send. Please retry.');
    }
  }
  return null;
}

interface HistoryData {
  messages: Array<Record<string, unknown>>;
  members: string[];
  readReceiptsOn: boolean;
}
async function fetchHistory(
  deps: BotRouteDeps, env: Env, bot: BotIdentity, roomCode: string,
): Promise<HistoryData | Response> {
  const stub = deps.roomStub(env, roomCode);
  const res = await stub.fetch(new Request('https://do/history', {
    headers: { 'X-Username': bot.owner },
  }));
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    return err(deps, res.status === 403 ? 403 : 404,
      res.status === 403 ? 'not_a_member' : 'conversation_not_found',
      typeof data.error === 'string' ? data.error : 'Conversation not found');
  }
  const data = (await res.json().catch(() => ({}))) as {
    messages?: Array<Record<string, unknown>>; members?: unknown; readReceiptsOn?: unknown;
  };
  return {
    messages: Array.isArray(data.messages) ? data.messages : [],
    members: Array.isArray(data.members)
      ? data.members.filter((u): u is string => typeof u === 'string') : [],
    readReceiptsOn: data.readReceiptsOn !== false,
  };
}

function deliveryState(
  entry: Record<string, unknown>, owner: string, members: string[], readReceiptsOn: boolean,
): { state: string; deliveredBy: Record<string, number> | null; readBy: Record<string, number> | null } {
  const sender = (typeof entry.senderName === 'string' && entry.senderName
    ? entry.senderName : String(entry.senderId ?? '')).toLowerCase();
  if (sender !== owner.toLowerCase()) {
    // Receipts are visible to the sender only (same rule as ticks).
    return { state: 'received', deliveredBy: null, readBy: null };
  }
  const receipts = sanitizeReceipts(entry.receipts);
  const others = members.filter((u) => u.toLowerCase() !== owner.toLowerCase());
  return {
    state: computeTickStatus({ base: 'sent', others, receipts, readReceiptsOn }),
    deliveredBy: receipts.delivered,
    readBy: receipts.read,
  };
}

function transformMessage(
  entry: Record<string, unknown>, roomCode: string, bot: BotIdentity,
  members: string[], readReceiptsOn: boolean,
): Record<string, unknown> {
  const rawText = typeof entry.plainText === 'string' ? entry.plainText : null;
  let type = 'text';
  let text: string | null = rawText;
  let approvalId: string | undefined;
  const approvalMatch = rawText ? /^\[\[APPROVAL:([A-Za-z0-9_-]+)\]\]\s?/.exec(rawText) : null;
  const pollMatch = rawText ? /^\[\[POLL:([A-Za-z0-9_-]+)\]\]\s?/.exec(rawText) : null;
  if (approvalMatch) {
    type = 'approval'; approvalId = approvalMatch[1];
    text = rawText!.slice(approvalMatch[0].length);
  } else if (pollMatch) {
    type = 'poll'; text = rawText!.slice(pollMatch[0].length);
  } else if (entry.attachment) type = 'file';
  else if (entry.isVoiceNote === true) type = 'voice';
  else if (rawText === null && entry.deleted !== true) type = 'encrypted';
  const att = (entry.attachment && typeof entry.attachment === 'object')
    ? entry.attachment as Record<string, unknown> : null;
  const state = deliveryState(entry, bot.owner, members, readReceiptsOn);
  return {
    id: String(entry.messageId ?? ''),
    conversationId: roomCode,
    type,
    sender: typeof entry.senderName === 'string' ? entry.senderName : String(entry.senderId ?? ''),
    text: entry.deleted === true ? null : text,
    timestamp: typeof entry.timestamp === 'number' ? entry.timestamp : null,
    edited: entry.isEdited === true,
    deleted: entry.deleted === true,
    forwardedFrom: typeof entry.forwardedFrom === 'string' ? entry.forwardedFrom : null,
    replyTo: entry.replyTo ?? null,
    attachment: att ? {
      name: typeof att.name === 'string' ? att.name : 'file',
      size: typeof att.size === 'number' ? att.size : null,
      type: typeof att.type === 'string' ? att.type : null,
    } : null,
    ...(approvalId ? { approvalId } : {}),
    state: state.state,
    deliveredBy: state.deliveredBy,
    readBy: state.readBy,
  };
}

interface SendOutcome { status: number; body: Record<string, unknown> }

/** Idempotency-Key wrapper for send endpoints. The claim lives in
 *  the Auth DO (serialized); the deterministic message id derived
 *  from the key is the second guard inside the room itself. */
async function idempotentSend(
  request: Request, env: Env, deps: BotRouteDeps, bot: BotIdentity,
  scope: string, parsedBody: unknown,
  run: (derivedId: string) => Promise<SendOutcome>,
): Promise<Response> {
  const key = (request.headers.get('Idempotency-Key') || '').trim();
  if (key.length < 8 || key.length > 200) {
    return err(deps, 400, 'idempotency_key_required',
      'Send endpoints require an Idempotency-Key header (8-200 chars)');
  }
  const fingerprint = await sha256Hex(stableStringify(parsedBody));
  const accounts = deps.accountsStub(env);
  const claimRes = await accounts.fetch(new Request('https://do/bot-idem', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'claim', botId: bot.id, scope, key, fingerprint }),
  })).catch(() => null);
  if (!claimRes?.ok) return err(deps, 503, 'unavailable', 'Could not send. Please retry.');
  const claim = (await claimRes.json().catch(() => ({}))) as {
    outcome?: string; httpStatus?: number; response?: unknown;
  };
  if (claim.outcome === 'replay') {
    return ok(deps, claim.response, claim.httpStatus ?? 200, { 'Idempotent-Replay': 'true' });
  }
  if (claim.outcome === 'pending') {
    return err(deps, 409, 'idempotency_in_progress',
      'A send with this Idempotency-Key is still in progress; retry shortly');
  }
  if (claim.outcome === 'fingerprint-mismatch') {
    return err(deps, 422, 'idempotency_key_reuse',
      'This Idempotency-Key was already used with a different body');
  }
  const derivedId = `bot-${(await sha256Hex(`${bot.id}:${key}`)).slice(0, 32)}`;
  let outcome: SendOutcome;
  try {
    outcome = await run(derivedId);
  } catch {
    outcome = { status: 503, body: { error: { code: 'unavailable', message: 'Could not send. Please retry.' } } };
  }
  if (outcome.status >= 200 && outcome.status < 300) {
    await accounts.fetch(new Request('https://do/bot-idem', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'complete', botId: bot.id, scope, key, fingerprint, httpStatus: outcome.status, response: outcome.body }),
    })).catch(() => undefined);
  } else {
    // Failed send: release the claim so the same key can retry.
    await accounts.fetch(new Request('https://do/bot-idem', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'release', botId: bot.id, scope, key, fingerprint }),
    })).catch(() => undefined);
  }
  return ok(deps, outcome.body, outcome.status);
}

function roomErrorBody(status: number, message: string, codeOverride?: string): SendOutcome {
  const code = codeOverride || (status === 413 ? 'message_too_long'
    : status === 403 ? 'cannot_post'
    : status === 404 ? 'conversation_not_found'
    : status >= 500 ? 'unavailable' : 'invalid_request');
  return { status, body: { error: { code, message } } };
}

/** Map a room-DO upload response onto the bot API error shape,
 *  preserving useful fields (missing chunks on incomplete, etc.).
 *  The internal attachment ref/poster never leave via the bot API. */
async function uploadProxyResponse(deps: BotRouteDeps, r: Response): Promise<Response> {
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (r.ok) {
    const body = { ...data };
    delete body.ref;
    if (body.attachment && typeof body.attachment === 'object') {
      const att = { ...(body.attachment as Record<string, unknown>) };
      delete att.ref;
      delete att.poster;
      body.attachment = att;
    }
    return ok(deps, body, r.status);
  }
  const message = typeof data.error === 'string' ? data.error : 'Upload failed';
  const code = r.status === 413 ? 'file_too_large'
    : r.status === 404 ? 'upload_not_found'
    : r.status === 409 ? 'upload_conflict'
    : r.status === 403 ? 'cannot_post'
    : r.status === 429 ? 'rate_limited'
    : r.status >= 500 ? 'unavailable' : 'invalid_request';
  const body: Record<string, unknown> = { error: { code, message } };
  if (Array.isArray(data.missing)) body.missing = data.missing;
  if (Array.isArray(data.received)) body.received = data.received;
  const res = ok(deps, body, r.status);
  if (r.status === 429) res.headers.set('Retry-After', '60');
  return res;
}

export async function handleBotApi(
  request: Request, url: URL, env: Env, deps: BotRouteDeps,
): Promise<Response | null> {
  if (!url.pathname.startsWith('/api/v1/')) return null;
  const bot = await verifyBot(request, env, deps);
  if (!bot) return err(deps, 401, 'unauthorized', 'Invalid or revoked bot token');
  let segments = url.pathname.split('/').filter(Boolean); // api, v1, ...
  // Chunk writes (50 for one big video) use their own 900/min budget,
  // matching the room DO cap, not the 120/min general API budget.
  const isChunkWrite = request.method === 'POST' && segments[2] === 'conversations'
    && segments[4] === 'uploads' && segments[6] === 'chunks';
  const limiter = isChunkWrite ? botChunkLimiter : botApiLimiter;
  if (!limiter.check(`bot:${bot.id}`).allowed) {
    await audit(deps, env, bot.id, 'api.rate_limited', undefined, 429);
    const res = err(deps, 429, 'rate_limited', 'Too many requests. Please wait a moment.');
    res.headers.set('Retry-After', '60');
    return res;
  }
  const finish = async (action: string, conversationId: string | undefined, res: Response) => {
    await audit(deps, env, bot.id, action, conversationId, res.status,
      res.headers.get('Idempotent-Replay') ? 'replay' : undefined);
    return res;
  };

  if (segments.length === 3 && segments[2] === 'conversations' && request.method === 'GET') {
    const res = await deps.accountsStub(env).fetch(new Request(
      `https://do/bot-conversations?botId=${encodeURIComponent(bot.id)}`)).catch(() => null);
    if (!res?.ok) return finish('api.conversations.list', undefined,
      err(deps, 503, 'unavailable', 'Could not list conversations. Please retry.'));
    const data = await res.json().catch(() => ({}));
    return finish('api.conversations.list', undefined, ok(deps, data));
  }

  // One-chat shortcut (v1.2.86): a bot approved for exactly ONE
  // conversation (the usual personal-chat agent) never has to find
  // or send a conversation id — GET/POST /api/v1/messages and
  // /api/v1/approvals resolve to that sole approved chat and then
  // run the exact same scope/membership/rate-limit/audit/idempotency
  // path below. Zero approved chats, or more than one, is a clear
  // 409 (with the approved list, so the agent can pick the explicit
  // /conversations/{id}/... route) — never a silent guess.
  if (segments.length === 3 && (segments[2] === 'messages' || segments[2] === 'approvals')
    && (request.method === 'GET' || request.method === 'POST')) {
    const approved = [...new Set(bot.conversations)];
    if (approved.length === 0) {
      return finish(`api.${segments[2]}.shortcut`, undefined, err(deps, 409,
        'no_approved_conversation',
        'This bot has no approved conversation yet. Approve one chat for it first (Settings -> Bots / API), then this endpoint works without a conversation id.'));
    }
    if (approved.length > 1) {
      let conversations: unknown = approved.map((id) => ({ id, kind: 'unknown', name: null }));
      const res = await deps.accountsStub(env).fetch(new Request(
        `https://do/bot-conversations?botId=${encodeURIComponent(bot.id)}`)).catch(() => null);
      if (res?.ok) {
        const data = (await res.json().catch(() => ({}))) as { conversations?: unknown };
        if (Array.isArray(data.conversations)) conversations = data.conversations;
      }
      return finish(`api.${segments[2]}.shortcut`, undefined, ok(deps, {
        error: {
          code: 'multiple_approved_conversations',
          message: `This bot is approved for ${approved.length} conversations, so /api/v1/${segments[2]} cannot pick one. Use /api/v1/conversations/{id}/${segments[2]} with one of these ids.`,
        },
        conversations,
      }, 409));
    }
    segments = ['api', 'v1', 'conversations', approved[0], segments[2]];
  }

  if (segments[2] !== 'conversations' || segments.length < 4) {
    return finish('api.unknown', undefined, err(deps, 404, 'not_found', 'Endpoint not found'));
  }
  const roomCode = normalizeRoomCode(segments[3]);
  if (!isValidRoomCode(roomCode)) {
    return finish('api.unknown', undefined, err(deps, 400, 'invalid_conversation', 'Invalid conversation id'));
  }
  const sub = segments[4] || '';
  const arg = segments[5] || '';
  const isSend = request.method === 'POST' && (sub === 'messages' || sub === 'files' || sub === 'approvals');
  if (isSend && !botSendLimiter.check(`botsend:${bot.id}`).allowed) {
    const res = err(deps, 429, 'rate_limited', 'Too many sends. Please wait a moment.');
    res.headers.set('Retry-After', '60');
    return finish(`api.${sub}.send`, roomCode, res);
  }
  const write = request.method === 'POST';
  const gate = await gateConversation(deps, env, bot, roomCode, write);
  if (gate) return finish(`api.${sub || 'conversation'}`, roomCode, gate);
  const stub = deps.roomStub(env, roomCode);
  const roomHeaders = { 'Content-Type': 'application/json', 'X-Username': bot.owner };

  // Chunked/resumable big-file uploads (v1.2.81): same room-DO upload
  // machinery the app uses — video 50 MB / other 25 MB in cloud chats,
  // encrypted rooms refuse (3 MB inline stays), extension+MIME+
  // signature checks, account quota, owner-only records. Scope +
  // membership + canPost were gated above for EVERY step, exactly
  // like a send. Finish with POST files { uploadId, caption }.
  if (sub === 'uploads') {
    const uploadId = arg;
    // POST uploads — init (or resume with the same uploadId)
    if (!arg && request.method === 'POST') {
      const raw = await deps.readBodyCapped(request, 256 * 1024);
      if (raw === null) return finish('api.uploads.init', roomCode,
        err(deps, 413, 'body_too_large', 'Request body too large'));
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw || '{}') as Record<string, unknown>; } catch {
        return finish('api.uploads.init', roomCode, err(deps, 400, 'invalid_json', 'Invalid JSON body'));
      }
      const id = typeof body.uploadId === 'string' && body.uploadId
        ? body.uploadId : `botup-${crypto.randomUUID()}`;
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) {
        return finish('api.uploads.init', roomCode,
          err(deps, 400, 'invalid_request', 'uploadId must be 8-80 chars of A-Za-z0-9_-'));
      }
      const r = await stub.fetch(new Request('https://do/upload-init', {
        method: 'POST', headers: roomHeaders,
        body: JSON.stringify({
          uploadId: id, name: body.name, size: body.size, type: body.type,
          headBase64: body.headBase64, poster: body.poster, durationSec: body.durationSec,
        }),
      }));
      return finish('api.uploads.init', roomCode, await uploadProxyResponse(deps, r));
    }
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(uploadId)) {
      return finish('api.uploads', roomCode, err(deps, 400, 'invalid_request', 'Bad upload id'));
    }
    // POST uploads/{id}/chunks/{index} — one binary chunk (1 MiB)
    if (segments[6] === 'chunks' && request.method === 'POST') {
      const index = Number(segments[7]);
      if (!Number.isInteger(index) || index < 0 || segments.length !== 8) {
        return finish('api.uploads.chunk', roomCode, err(deps, 400, 'invalid_request', 'Bad chunk index'));
      }
      const bytes = await deps.readBinaryCapped(request, UPLOAD_CHUNK_BYTES);
      if (bytes === null) return finish('api.uploads.chunk', roomCode,
        err(deps, 413, 'body_too_large', `Chunk body over ${UPLOAD_CHUNK_BYTES} bytes`));
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream', 'X-Username': bot.owner,
      };
      const claimed = request.headers.get('X-Chunk-Sha256');
      if (claimed) headers['X-Chunk-Sha256'] = claimed;
      const r = await stub.fetch(new Request(
        `https://do/upload-chunk?uploadId=${encodeURIComponent(uploadId)}&index=${index}`,
        { method: 'POST', headers, body: bytes }));
      // Successful chunks are not audit-logged one by one (50 chunks
      // would evict the 200-entry audit trail); failures are.
      const res = await uploadProxyResponse(deps, r);
      if (!res.ok) await audit(deps, env, bot.id, 'api.uploads.chunk', roomCode, res.status);
      return res;
    }
    // GET uploads/{id} — status / resume map
    if (!segments[6] && request.method === 'GET') {
      const r = await stub.fetch(new Request(
        `https://do/upload-status?uploadId=${encodeURIComponent(uploadId)}`,
        { headers: roomHeaders }));
      return finish('api.uploads.status', roomCode, await uploadProxyResponse(deps, r));
    }
    // POST uploads/{id}/complete | abort
    if ((segments[6] === 'complete' || segments[6] === 'abort') && request.method === 'POST') {
      const raw = await deps.readBodyCapped(request, 16 * 1024);
      if (raw === null) return finish(`api.uploads.${segments[6]}`, roomCode,
        err(deps, 413, 'body_too_large', 'Request body too large'));
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw || '{}') as Record<string, unknown>; } catch { body = {}; }
      const r = await stub.fetch(new Request(`https://do/upload-${segments[6]}`, {
        method: 'POST', headers: roomHeaders,
        body: JSON.stringify({ uploadId, sha256: body.sha256 }),
      }));
      return finish(`api.uploads.${segments[6]}`, roomCode, await uploadProxyResponse(deps, r));
    }
    return finish('api.uploads', roomCode, err(deps, 405, 'method_not_allowed', 'Method not allowed'));
  }

  // GET messages (cursor / after message id)
  if (sub === 'messages' && !arg && request.method === 'GET') {
    const history = await fetchHistory(deps, env, bot, roomCode);
    if (history instanceof Response) return finish('api.messages.list', roomCode, history);
    const limitRaw = Number(url.searchParams.get('limit'));
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
    const after = url.searchParams.get('after') || url.searchParams.get('cursor') || '';
    const before = url.searchParams.get('before') || '';
    const all = history.messages;
    let page: Array<Record<string, unknown>>;
    let hasMore: boolean;
    let nextCursor: string | null;
    if (before) {
      const idx = all.findIndex((m) => String(m.messageId) === before);
      if (idx < 0) return finish('api.messages.list', roomCode,
        err(deps, 404, 'unknown_cursor', 'before message id not found in this conversation'));
      page = all.slice(Math.max(0, idx - limit), idx);
      hasMore = idx - page.length > 0;
      nextCursor = hasMore && page.length ? String(page[0].messageId) : null;
    } else if (after) {
      const idx = all.findIndex((m) => String(m.messageId) === after);
      if (idx < 0) return finish('api.messages.list', roomCode,
        err(deps, 404, 'unknown_cursor', 'after message id not found in this conversation'));
      page = all.slice(idx + 1, idx + 1 + limit);
      hasMore = idx + 1 + page.length < all.length;
      nextCursor = hasMore && page.length ? String(page[page.length - 1].messageId) : null;
    } else {
      page = all.slice(-limit);
      hasMore = all.length > page.length;
      nextCursor = hasMore && page.length ? String(page[0].messageId) : null;
    }
    return finish('api.messages.list', roomCode, ok(deps, {
      conversationId: roomCode,
      messages: page.map((m) => transformMessage(m, roomCode, bot, history.members, history.readReceiptsOn)),
      hasMore, nextCursor,
    }));
  }

  // GET one message delivery/read state
  if (sub === 'messages' && arg && segments[6] === 'state' && request.method === 'GET') {
    const history = await fetchHistory(deps, env, bot, roomCode);
    if (history instanceof Response) return finish('api.messages.state', roomCode, history);
    const entry = history.messages.find((m) => String(m.messageId) === arg);
    if (!entry) return finish('api.messages.state', roomCode,
      err(deps, 404, 'message_not_found', 'Message not found in this conversation'));
    const state = deliveryState(entry, bot.owner, history.members, history.readReceiptsOn);
    return finish('api.messages.state', roomCode, ok(deps, {
      conversationId: roomCode, messageId: arg,
      sender: typeof entry.senderName === 'string' ? entry.senderName : String(entry.senderId ?? ''),
      ...state,
    }));
  }

  // POST text / file / approval (idempotent sends)
  if (isSend) {
    const raw = await deps.readBodyCapped(request, sub === 'files' ? 6 * 1024 * 1024 : 64 * 1024);
    if (raw === null) return finish(`api.${sub}.send`, roomCode,
      err(deps, 413, 'body_too_large', 'Request body too large'));
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(raw || '{}') as Record<string, unknown>; } catch {
      return finish(`api.${sub}.send`, roomCode, err(deps, 400, 'invalid_json', 'Invalid JSON body'));
    }
    const res = await idempotentSend(request, env, deps, bot,
      `POST /conversations/${roomCode}/${sub}`, body, async (derivedId) => {
        if (sub === 'approvals') {
          const r = await stub.fetch(new Request('https://do/approval', {
            method: 'POST', headers: roomHeaders,
            body: JSON.stringify({
              title: body.title, detail: body.detail, link: body.link, requestId: derivedId,
            }),
          }));
          const data = (await r.json().catch(() => ({}))) as { approval?: unknown; error?: unknown; duplicate?: unknown };
          if (!r.ok) return roomErrorBody(r.status, typeof data.error === 'string' ? data.error : 'Could not create approval card');
          return { status: data.duplicate ? 200 : 201, body: { approval: data.approval, conversationId: roomCode } };
        }
        let postBody: Record<string, unknown>;
        if (sub === 'files' && typeof body.uploadId === 'string' && body.uploadId) {
          // Completed chunked upload (v1.2.81): consume it exactly
          // once. Idempotency-Key replay answers before this runs, and
          // the room dedupes the derived message id, so a retry after
          // a lost response can never post the file twice.
          if (!/^[A-Za-z0-9_-]{8,80}$/.test(body.uploadId)) {
            return roomErrorBody(400, 'Bad upload id');
          }
          postBody = {
            messageId: derivedId,
            text: typeof body.caption === 'string' ? body.caption : '',
            attachment: { uploadId: body.uploadId },
            ...(body.replyToId !== undefined ? { replyToId: body.replyToId } : {}),
          };
        } else if (sub === 'files') {
          const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl
            : typeof body.dataBase64 === 'string' && typeof body.type === 'string'
              ? `data:${body.type};base64,${body.dataBase64}` : '';
          if (!dataUrl) return roomErrorBody(400, 'File send needs uploadId (chunked upload), dataBase64 (with type) or dataUrl');
          postBody = {
            messageId: derivedId,
            text: typeof body.caption === 'string' ? body.caption : '',
            attachment: { name: body.name, type: body.type, size: body.size, dataUrl },
          };
        } else {
          postBody = {
            messageId: derivedId, text: body.text,
            ...(body.replyToId !== undefined ? { replyToId: body.replyToId } : {}),
          };
        }
        const r = await stub.fetch(new Request('https://do/post', {
          method: 'POST', headers: roomHeaders, body: JSON.stringify(postBody),
        }));
        const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
        if (!r.ok) {
          const uploadCode = sub === 'files' && typeof body.uploadId === 'string'
            ? (r.status === 404 ? 'upload_not_found' : r.status === 409 ? 'upload_conflict' : undefined)
            : undefined;
          return roomErrorBody(r.status, typeof data.error === 'string' ? data.error : 'Could not send', uploadCode);
        }
        return {
          status: data.duplicate ? 200 : 201,
          body: {
            message: {
              id: derivedId, conversationId: roomCode, sender: bot.owner,
              text: typeof postBody.text === 'string' ? postBody.text.trim() : '',
              timestamp: typeof data.timestamp === 'number' ? data.timestamp : null,
              attachment: (() => {
                const att = data.attachment;
                if (!att || typeof att !== 'object') return att ?? null;
                const { poster: _poster, ...rest } = att as Record<string, unknown>;
                return rest;
              })(),
              state: 'sent', duplicate: data.duplicate === true,
            },
          },
        };
      });
    return finish(`api.${sub}.send`, roomCode, res);
  }

  // POST mark read / delivered
  if ((sub === 'read' || sub === 'delivered') && request.method === 'POST') {
    const raw = await deps.readBodyCapped(request, 16 * 1024);
    if (raw === null) return finish(`api.${sub}`, roomCode, err(deps, 413, 'body_too_large', 'Request body too large'));
    let body: { messageId?: unknown } = {};
    try { body = JSON.parse(raw || '{}') as { messageId?: unknown }; } catch { body = {}; }
    const messageId = typeof body.messageId === 'string' ? body.messageId : '';
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(messageId)) {
      return finish(`api.${sub}`, roomCode, err(deps, 400, 'invalid_request', 'messageId required'));
    }
    const r = await stub.fetch(new Request('https://do/receipts', {
      method: 'POST', headers: roomHeaders,
      body: JSON.stringify({ kind: sub === 'read' ? 'read' : 'delivered', messageId }),
    }));
    const data = (await r.json().catch(() => ({}))) as { updated?: unknown; error?: unknown };
    if (!r.ok) return finish(`api.${sub}`, roomCode,
      err(deps, r.status, r.status === 404 ? 'message_not_found' : 'invalid_request',
        typeof data.error === 'string' ? data.error : 'Could not mark read'));
    return finish(`api.${sub}`, roomCode, ok(deps, {
      ok: true, conversationId: roomCode, messageId, kind: sub,
      updated: typeof data.updated === 'number' ? data.updated : 0,
    }));
  }

  // GET approvals list / one decision state
  if (sub === 'approvals' && request.method === 'GET') {
    const r = await stub.fetch(new Request('https://do/approvals', { headers: roomHeaders }));
    const data = (await r.json().catch(() => ({}))) as { approvals?: Array<Record<string, unknown>>; error?: unknown };
    if (!r.ok) return finish('api.approvals.list', roomCode,
      err(deps, r.status, 'not_a_member', typeof data.error === 'string' ? data.error : 'Not a member'));
    const approvals = Array.isArray(data.approvals) ? data.approvals : [];
    if (arg) {
      const approval = approvals.find((a) => a.id === arg);
      if (!approval) return finish('api.approvals.get', roomCode,
        err(deps, 404, 'approval_not_found', 'Approval card not found in this conversation'));
      return finish('api.approvals.get', roomCode, ok(deps, { approval, conversationId: roomCode }));
    }
    return finish('api.approvals.list', roomCode, ok(deps, { approvals, conversationId: roomCode }));
  }

  return finish('api.unknown', roomCode, err(deps, 405, 'method_not_allowed', 'Method not allowed'));
}
