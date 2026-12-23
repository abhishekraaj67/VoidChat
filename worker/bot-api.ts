/**
 * Bot/agent API core (v1.2.62): scoped bot tokens, signed webhooks,
 * idempotency records and the bot audit log.
 *
 * Security model:
 * - A bot token acts as its owner account, but ONLY inside the
 *   conversations the owner approved at creation/update time. The
 *   worker re-checks scope + live membership/canPost on every call,
 *   so removing the owner from a group also cuts the bot off.
 * - Only the SHA-256 hash of a token is stored. The plain token is
 *   returned exactly once (create/rotate) and never logged.
 * - Webhook payloads are signed HMAC-SHA256 over `<timestamp>.<body>`
 *   with a per-bot secret (also shown once). The secret itself must
 *   live server-side to sign, so it is stored in the Auth DO only —
 *   never in the repo, logs, or any later API response.
 * - Every event carries a stable event id that survives retries, so
 *   receivers can dedupe. Delivery retries back off and give up
 *   after WEBHOOK_MAX_ATTEMPTS; every outcome lands in the audit log.
 */
import { DurableObjectStorage } from './types.ts';

export const BOT_EVENT_TYPES = [
  'message.created',
  'message.edited',
  'message.deleted',
  'message.delivered',
  'message.read',
  'approval.created',
  'approval.decided',
] as const;
export type BotEventType = (typeof BOT_EVENT_TYPES)[number];

export const MAX_BOTS_PER_OWNER = 10;
export const MAX_BOT_CONVERSATIONS = 50;
export const WEBHOOK_MAX_ATTEMPTS = 6;
/** Delay before retry #1..#5 (the first attempt is immediate). */
export const WEBHOOK_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000];
export const IDEMPOTENCY_TTL_MS = 7 * 24 * 3600_000;
const AUDIT_KEEP = 200;

export interface BotRecord {
  id: string;
  owner: string;
  name: string;
  tokenHash: string;
  tokenPrefix: string;
  conversations: string[];
  webhookUrl: string | null;
  webhookSecret: string | null;
  /** null = all event types. */
  events: string[] | null;
  createdAt: number;
  rotatedAt?: number;
  revokedAt: number | null;
}

export interface BotPublic {
  id: string;
  name: string;
  owner: string;
  tokenPrefix: string;
  conversations: string[];
  webhookUrl: string | null;
  webhookConfigured: boolean;
  events: string[] | null;
  createdAt: number;
  rotatedAt?: number;
  revokedAt: number | null;
}

export function botPublic(bot: BotRecord): BotPublic {
  return {
    id: bot.id, name: bot.name, owner: bot.owner, tokenPrefix: bot.tokenPrefix,
    conversations: [...bot.conversations], webhookUrl: bot.webhookUrl,
    webhookConfigured: Boolean(bot.webhookUrl && bot.webhookSecret),
    events: bot.events ? [...bot.events] : null,
    createdAt: bot.createdAt, rotatedAt: bot.rotatedAt, revokedAt: bot.revokedAt,
  };
}

const enc = new TextEncoder();
function base64url(bytes: Uint8Array): string {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function generateBotToken(): string {
  return `vcbot_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}
export function generateWebhookSecret(): string {
  return `vcwhsec_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
}
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export const botTokenHash = (token: string): Promise<string> => sha256Hex(`voidchat-bot:${token}`);

/** Constant-time string comparison (no early exit on mismatch). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Webhook URL gate: https only, no credentials, no private/loopback
 *  literal hosts. (A public name that resolves privately is the
 *  platform fetch layer's problem; we never follow redirects.) */
export function validateWebhookUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500) {
    return { ok: false, error: 'webhookUrl must be an https URL (max 500 chars)' };
  }
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { ok: false, error: 'webhookUrl is not a valid URL' }; }
  if (u.protocol !== 'https:') return { ok: false, error: 'webhookUrl must use https' };
  if (u.username || u.password) return { ok: false, error: 'webhookUrl must not contain credentials' };
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: 'webhookUrl host is not allowed' };
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254)) {
      return { ok: false, error: 'webhookUrl host is not allowed' };
    }
  }
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
    return { ok: false, error: 'webhookUrl host is not allowed' };
  }
  return { ok: true, url: u.toString() };
}

export function validateEventTypes(raw: unknown): { ok: true; events: string[] | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, events: null };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BOT_EVENT_TYPES.length) {
    return { ok: false, error: `events must be a non-empty subset of: ${BOT_EVENT_TYPES.join(', ')}` };
  }
  const events = [...new Set(raw.filter((e): e is string => typeof e === 'string'))];
  if (events.length !== raw.length || events.some((e) => !(BOT_EVENT_TYPES as readonly string[]).includes(e))) {
    return { ok: false, error: `events must be a subset of: ${BOT_EVENT_TYPES.join(', ')}` };
  }
  return { ok: true, events };
}

// --- Webhook signing -------------------------------------------------------

export async function signWebhook(secret: string, timestampSec: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${timestampSec}.${body}`)));
  return [...sig].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Receiver-side check (also the reference implementation in the docs):
 *  signature header is `sha256=<hex>`, timestamp is unix seconds and
 *  must be fresh, so a captured payload cannot be replayed later. */
export async function verifyWebhookSignature(
  secret: string, timestampHeader: string, body: string, signatureHeader: string,
  nowMs: number = Date.now(), toleranceSec = 300,
): Promise<boolean> {
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts) || ts <= 0) return false;
  if (Math.abs(nowMs / 1000 - ts) > toleranceSec) return false;
  const given = signatureHeader.startsWith('sha256=') ? signatureHeader.slice(7) : '';
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = await signWebhook(secret, ts, body);
  return timingSafeEqualStr(expected, given);
}

// --- Audit log -------------------------------------------------------------

export interface BotAuditEntry {
  at: number;
  botId: string;
  action: string;
  conversationId?: string;
  status: number;
  detail?: string;
}

/** Append one audit entry (never token/body text) and prune to the
 *  newest AUDIT_KEEP. Callers run inside the Auth DO write queue, so
 *  the count key cannot race. */
export async function appendBotAudit(
  storage: DurableObjectStorage, entry: BotAuditEntry,
): Promise<void> {
  const key = `botaudit:${entry.botId}:${String(entry.at).padStart(15, '0')}:${crypto.randomUUID().slice(0, 8)}`;
  await storage.put(key, entry);
  const countKey = `botauditcount:${entry.botId}`;
  const count = ((await storage.get<number>(countKey)) || 0) + 1;
  if (count > AUDIT_KEEP + 50) {
    const rows = await storage.list({ prefix: `botaudit:${entry.botId}:` });
    const keys = [...rows.keys()].sort();
    const drop = keys.slice(0, Math.max(0, keys.length - AUDIT_KEEP));
    if (drop.length) await storage.delete(drop);
    await storage.put(countKey, keys.length - drop.length);
  } else {
    await storage.put(countKey, count);
  }
}

export async function listBotAudit(
  storage: DurableObjectStorage, botId: string, limit = 100,
): Promise<BotAuditEntry[]> {
  const rows = await storage.list<BotAuditEntry>({ prefix: `botaudit:${botId}:`, reverse: true, limit: Math.min(limit, AUDIT_KEEP) });
  return [...rows.values()].filter((e) => e && typeof e.at === 'number');
}

// --- Webhook delivery queue ------------------------------------------------

export interface WebhookDelivery {
  /** Stable event id, identical across retries (receiver dedupe key). */
  id: string;
  botId: string;
  type: string;
  conversationId: string;
  /** Exact JSON body that gets signed and sent. */
  body: string;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  lastStatus?: number;
}

export interface BotEventInput {
  roomCode: string;
  type: BotEventType;
  data: Record<string, unknown>;
  /** Deterministic dedupe seed: re-emitting the same logical event
   *  (e.g. group fan-out copies of one message) enqueues it once. */
  dedupeKey?: string;
}

/** Fan one room event out to every subscribed bot. `mayReceive`
 *  re-checks live membership for the bot owner (group/channel), so a
 *  removed member's bot stops receiving message text at once. */
export async function enqueueBotEvent(
  storage: DurableObjectStorage,
  event: BotEventInput,
  mayReceive: (bot: BotRecord) => boolean,
  now: number = Date.now(),
): Promise<number> {
  const bots = await storage.list<BotRecord>({ prefix: 'bot:' });
  let queued = 0;
  for (const bot of bots.values()) {
    if (!bot || bot.revokedAt || !bot.webhookUrl || !bot.webhookSecret) continue;
    if (!bot.conversations.includes(event.roomCode)) continue;
    if (bot.events && !bot.events.includes(event.type)) continue;
    if (!mayReceive(bot)) continue;
    const eventId = event.dedupeKey
      ? `evt_${(await sha256Hex(`${bot.id}:${event.type}:${event.dedupeKey}`)).slice(0, 32)}`
      : `evt_${crypto.randomUUID().replace(/-/g, '')}`;
    const key = `whdel:${bot.id}:${eventId}`;
    if (await storage.get(key)) continue; // already queued/delivered-pending
    const body = JSON.stringify({
      id: eventId, type: event.type, createdAt: now,
      conversationId: event.roomCode, data: event.data,
    });
    const delivery: WebhookDelivery = {
      id: eventId, botId: bot.id, type: event.type, conversationId: event.roomCode,
      body, attempts: 0, nextAttemptAt: now, createdAt: now,
    };
    await storage.put(key, delivery);
    queued += 1;
  }
  if (queued) await armWebhookAlarm(storage);
  return queued;
}

/** Point the Auth DO alarm at the earliest pending delivery. Never
 *  deletes the alarm here: a concurrent enqueue could be mid-put, and
 *  the alarm handler itself clears it when the queue is empty. */
export async function armWebhookAlarm(storage: DurableObjectStorage): Promise<void> {
  const rows = await storage.list<WebhookDelivery>({ prefix: 'whdel:', limit: 500 });
  let earliest = Infinity;
  for (const d of rows.values()) {
    if (d && typeof d.nextAttemptAt === 'number') earliest = Math.min(earliest, d.nextAttemptAt);
  }
  if (earliest !== Infinity) await storage.setAlarm(earliest);
}

type FetchFn = typeof fetch;

/** One delivery attempt. 2xx = delivered (record deleted). Anything
 *  else retries with backoff until WEBHOOK_MAX_ATTEMPTS, then the
 *  record is dropped and the failure is audit-logged. A revoked bot
 *  or a removed webhook drops pending deliveries immediately. */
export async function attemptWebhookDelivery(
  storage: DurableObjectStorage,
  key: string,
  delivery: WebhookDelivery,
  fetchFn: FetchFn,
  now: number = Date.now(),
): Promise<'delivered' | 'retry' | 'dropped'> {
  const bot = await storage.get<BotRecord>(`bot:${delivery.botId}`);
  if (!bot || bot.revokedAt || !bot.webhookUrl || !bot.webhookSecret) {
    await storage.delete(key);
    return 'dropped';
  }
  const timestampSec = Math.floor(now / 1000);
  const signature = await signWebhook(bot.webhookSecret, timestampSec, delivery.body);
  let status = 0;
  try {
    const res = await fetchFn(bot.webhookUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'VoidChat-Webhook/1.2.62',
        'X-VoidChat-Event-Id': delivery.id,
        'X-VoidChat-Event-Type': delivery.type,
        'X-VoidChat-Timestamp': String(timestampSec),
        'X-VoidChat-Signature': `sha256=${signature}`,
      },
      body: delivery.body,
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
        ? AbortSignal.timeout(5000) : undefined,
    });
    status = res.status;
    // Drain/cancel the body so the connection is not held open.
    try { await res.body?.cancel(); } catch { /* already closed */ }
  } catch {
    status = 0; // network error / timeout: retryable
  }
  if (status >= 200 && status < 300) {
    await storage.delete(key);
    await appendBotAudit(storage, {
      at: now, botId: bot.id, action: 'webhook.delivered',
      conversationId: delivery.conversationId, status, detail: delivery.type,
    }).catch(() => undefined);
    return 'delivered';
  }
  const attempts = delivery.attempts + 1;
  if (attempts >= WEBHOOK_MAX_ATTEMPTS) {
    await storage.delete(key);
    await appendBotAudit(storage, {
      at: now, botId: bot.id, action: 'webhook.failed',
      conversationId: delivery.conversationId, status, detail: `${delivery.type} after ${attempts} attempts`,
    }).catch(() => undefined);
    return 'dropped';
  }
  await storage.put(key, {
    ...delivery, attempts, lastStatus: status,
    nextAttemptAt: now + WEBHOOK_BACKOFF_MS[Math.min(attempts - 1, WEBHOOK_BACKOFF_MS.length - 1)],
  });
  return 'retry';
}

/** Alarm entry: deliver everything due (bounded per wake), re-arm. */
export async function processDueWebhooks(
  storage: DurableObjectStorage, fetchFn: FetchFn, now: number = Date.now(),
): Promise<{ attempted: number; delivered: number }> {
  const rows = await storage.list<WebhookDelivery>({ prefix: 'whdel:', limit: 500 });
  const due = [...rows.entries()]
    .filter(([, d]) => d && typeof d.nextAttemptAt === 'number' && d.nextAttemptAt <= now)
    .sort((a, b) => a[1].nextAttemptAt - b[1].nextAttemptAt)
    .slice(0, 20);
  let delivered = 0;
  for (const [key, delivery] of due) {
    const result = await attemptWebhookDelivery(storage, key, delivery, fetchFn, now);
    if (result === 'delivered') delivered += 1;
  }
  const remaining = await storage.list<WebhookDelivery>({ prefix: 'whdel:', limit: 500 });
  if (remaining.size === 0) {
    await storage.deleteAlarm().catch(() => undefined);
  } else {
    await armWebhookAlarm(storage);
  }
  return { attempted: due.length, delivered };
}

// --- Idempotency -----------------------------------------------------------

export interface IdempotencyRecord {
  status: 'pending' | 'done';
  fingerprint: string;
  httpStatus?: number;
  response?: unknown;
  createdAt: number;
}

const PENDING_STALE_MS = 2 * 60_000;

export async function idempotencyKey(botId: string, scope: string, key: string): Promise<string> {
  return `botidem:${botId}:${await sha256Hex(`${scope}\n${key}`)}`;
}

/** Claim a send. Runs inside the Auth DO write queue (serialized), so
 *  two concurrent replays cannot both claim. A stale pending claim
 *  (crashed sender) may be reclaimed — the deterministic message id
 *  derived from the key still prevents a duplicate post. */
export async function claimIdempotency(
  storage: DurableObjectStorage, storageKey: string, fingerprint: string, now: number = Date.now(),
): Promise<{ outcome: 'claimed' } | { outcome: 'replay'; record: IdempotencyRecord } |
           { outcome: 'pending' } | { outcome: 'fingerprint-mismatch' }> {
  const existing = await storage.get<IdempotencyRecord>(storageKey);
  if (existing) {
    if (existing.fingerprint !== fingerprint) return { outcome: 'fingerprint-mismatch' };
    if (existing.status === 'done') return { outcome: 'replay', record: existing };
    if (now - existing.createdAt < PENDING_STALE_MS) return { outcome: 'pending' };
  }
  await storage.put(storageKey, { status: 'pending', fingerprint, createdAt: now } satisfies IdempotencyRecord);
  return { outcome: 'claimed' };
}

export async function completeIdempotency(
  storage: DurableObjectStorage, storageKey: string, fingerprint: string,
  httpStatus: number, response: unknown, now: number = Date.now(),
): Promise<void> {
  await storage.put(storageKey, {
    status: 'done', fingerprint, httpStatus, response, createdAt: now,
  } satisfies IdempotencyRecord);
}
