/** Basic accounts: username + PBKDF2-hashed password, session token. */
import { DurableObjectState, Env } from './types.ts';
import { normalizeEmail, generateOtpCode, otpCodeHash, otpSendAllowed, nextOtpRate, sendOtpEmail, OTP_TTL_MS, OTP_MAX_TRIES, OtpPurpose, OtpRecord, OtpRateRecord } from './email-otp.ts';
import { SlidingWindowRateLimiter } from './rate-limit.ts';
import { QUOTA_TOTAL_BYTES, QUOTA_DAILY_BYTES, UPLOAD_INIT_PER_HOUR } from './uploads.ts';
import { ensureDataEpoch } from './data-epoch.ts';
import { normalizeRoomCode, isValidRoomCode } from '../src/utils/room-code.ts';
import {
  BOT_EVENT_TYPES, BotEventType, BotRecord, MAX_BOTS_PER_OWNER, MAX_BOT_CONVERSATIONS,
  appendBotAudit, botPublic, botTokenHash, claimIdempotency, completeIdempotency,
  enqueueBotEvent, generateBotToken, generateWebhookSecret, idempotencyKey,
  listBotAudit, processDueWebhooks, sha256Hex, timingSafeEqualStr,
  validateEventTypes, validateWebhookUrl,
} from './bot-api.ts';

function safeDecode(v: string): string { try { return decodeURIComponent(v); } catch { return v; } }

interface Account { username: string; salt: string; hash: string; createdAt: number;
  iterations?: number; lastTotpCounter?: number;
  displayName?: string; bio?: string; photo?: string; emojiStatus?: string;
  privacy?: { lastSeen: string; photo: string; readReceipts?: boolean }; blocked?: string[];
  totpSecret?: string; totpEnabled?: boolean;
  pendingTotpSecret?: string; pendingTotpExpiresAt?: number;
  recoveryCodeHashes?: string[]; recoveryCodesCreatedAt?: number;
  // Optional email OTP login: only a verified email is indexed for
  // login; pendingEmail waits for its verification code.
  email?: string; pendingEmail?: string }

// Cloudflare Workers hard-caps PBKDF2 at 100,000 iterations:
// deriveBits throws NotSupportedError above that (local workerd does
// not enforce it, so tests pass while production 500s). 100k is the
// platform maximum; compensated by 10-char minimum + auth rate limit.
export const PBKDF2_ITERATIONS = 100_000;
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** Live sessions kept per account (v1.2.52). Minting was uncapped:
 *  the 20/min/IP auth limit alone allowed ~28,800 new 30-day session
 *  keys a day for one account in the shared Auth DO, and every
 *  sessions/revoke endpoint scans the whole session: prefix, so one
 *  account's growth slowed those endpoints for everyone. 20 devices
 *  is generous; the oldest session is evicted beyond it. */
export const MAX_SESSIONS_PER_USER = 20;

const enc = new TextEncoder();
function b64(bytes: Uint8Array): string {
  let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s);
}
async function hashPassword(password: string, saltB64: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return b64(new Uint8Array(bits));
}

/** Session storage key: sha256(token), never the bearer token itself.
 *  A storage dump/list leak must not hand out live session tokens.
 *  Legacy plaintext keys (`session:<token>`) are migrated on first use. */
export async function sessionStorageKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(token));
  const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `session:${hex}`;
}

/** Constant-time string comparison (no early exit on mismatch). */
export function timingSafeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Only raster image data URIs may be stored as photo/story media (no SVG). */
export function isSafeImageDataUri(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.length < maxLen &&
    /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value);
}
/** Unguessable code from CSPRNG (never derived from name/creator/time). */
const CODE_CHARSET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function randomCode(prefix: string, length: number): string {
  let out = prefix;
  const buf = new Uint8Array(32);
  let i = buf.length;
  while (out.length < prefix.length + length) {
    if (i >= buf.length) { crypto.getRandomValues(buf); i = 0; }
    const b = buf[i++];
    if (b < 248) out += CODE_CHARSET[b % CODE_CHARSET.length];
  }
  return out;
}
interface GroupRecord { id: string; name: string; createdBy: string; members: string[]; admins?: string[]; onlyAdminsPost?: boolean; topics?: string[]; inviteCode?: string; roomCode: string; createdAt?: number; memberCount?: number; visibility?: 'public' | 'private'; banned?: string[] }
/** What a viewer may see of a group. Invite code + ban list are
 *  admin-only (Abhishek 2026-12-17: invite sirf admin de); plain
 *  members never receive either, non-members get counts only. */
function viewGroup(g: GroupRecord, username: string): GroupRecord {
  const members = g.members || [];
  const isAdmin = g.createdBy === username || (g.admins || []).includes(username);
  if (isAdmin) return { ...g, banned: g.banned || [], memberCount: members.length };
  if (members.includes(username)) return { ...g, inviteCode: undefined, banned: undefined, memberCount: members.length };
  return { ...g, members: [], admins: [], topics: [], roomCode: '', inviteCode: undefined, banned: undefined, memberCount: members.length };
}
function isBanned(g: GroupRecord, username: string): boolean {
  return (g.banned || []).includes(username.toLowerCase());
}
interface ChannelRecord { id: string; name: string; owner: string; subscribers: string[]; roomCode: string; createdAt?: number; subscriberCount?: number }
function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...extraHeaders } });
}

// Per-account login backoff: 4 free typos, then lock 30s doubling to a
// 15-minute cap. Counter lives under its own storage key (never on the
// account record, which whole-object profile puts could clobber), and
// unknown usernames get a shadow counter with identical responses so
// lock state never reveals whether an account exists. Attempts during
// a lock neither count nor extend it (no permanent victim lockout).
interface LoginFail { fails: number; lockedUntil: number; lastFailAt: number }
const LOGIN_FAIL_FREE = 4;
const LOGIN_FAIL_DECAY_MS = 3600_000;
function loginLockSeconds(fails: number): number {
  return fails <= LOGIN_FAIL_FREE ? 0 : Math.min(30 * 2 ** (fails - LOGIN_FAIL_FREE - 1), 900);
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(bytes: Uint8Array): string {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function unbase32(s: string): Uint8Array {
  let bits = 0, val = 0; const out: number[] = [];
  for (const c of s.toUpperCase().replace(/[^A-Z2-7]/g, '')) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
async function totpCode(secret: string, at = Date.now()): Promise<string> {
  const counter = Math.floor(at / 30000);
  const msg = new Uint8Array(8); let c = counter;
  for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
  const key = await crypto.subtle.importKey('raw', unbase32(secret) as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg as BufferSource));
  const off = sig[sig.length - 1] & 15;
  const code = ((sig[off] & 127) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3];
  return String(code % 1000000).padStart(6, '0');
}
async function totpValid(secret: string, code: string): Promise<number | null> {
  for (const drift of [-30000, 0, 30000]) {
    const at = Date.now() + drift;
    if (timingSafeEqual(await totpCode(secret, at), code)) return Math.floor(at / 30000);
  }
  return null;
}

// 2FA recovery codes: substitute for TOTP only, password still required
// first (not password recovery). 10 codes x 12 chars from the
// unambiguous charset (~59 bits each), shown once as XXXX-XXXX-XXXX,
// stored only as SHA-256 hashes. Fast hash is safe at this entropy;
// PBKDF2 x10 inside the serialized login queue would be a DoS lever.
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[-\s]/g, '');
}
async function recoveryHash(normalized: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`voidchat-recovery:${normalized}`));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function makeRecoveryCodes(): Promise<{ plain: string[]; hashes: string[] }> {
  const plain: string[] = []; const hashes: string[] = [];
  while (plain.length < 10) {
    const raw = randomCode('', 12);
    const shown = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
    if (plain.includes(shown)) continue;
    plain.push(shown); hashes.push(await recoveryHash(raw));
  }
  return { plain, hashes };
}
/** Single-use: splices the match out of the account (caller persists).
 *  Compares against every stored hash, no early exit. */
async function consumeRecoveryCode(me: Account, code: string): Promise<boolean> {
  const normalized = normalizeRecoveryCode(code);
  if (!/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/.test(normalized)) return false;
  const candidate = await recoveryHash(normalized);
  let match = -1;
  (me.recoveryCodeHashes || []).forEach((h, i) => { if (timingSafeEqual(h, candidate)) match = i; });
  if (match < 0) return false;
  me.recoveryCodeHashes = (me.recoveryCodeHashes || []).filter((_, i) => i !== match);
  return true;
}
/** Fresh TOTP counter OR a recovery code, for re-setup/disable/
 *  regenerate: without this, losing the authenticator means burning
 *  one code per login and never being able to turn 2FA off. */
async function secondFactorOk(me: Account, code: unknown): Promise<boolean> {
  if (typeof code !== 'string' || !code.trim()) return false;
  if (/^\d{6}$/.test(code.trim()) && me.totpSecret) {
    const counter = await totpValid(me.totpSecret, code.trim());
    if (counter !== null && counter > (me.lastTotpCounter ?? -1)) { me.lastTotpCounter = counter; return true; }
    return false;
  }
  return consumeRecoveryCode(me, code);
}


// NOTE: production code does not filter "test" names out of lists; test
// accounts are data to clean up, not logic to ship.

/** Login/signup work done BEFORE the write queue: body parse,
 *  validation and the PBKDF2 hash (the expensive part). The commit
 *  still runs inside the queue on fresh re-reads, so backoff/TOTP/
 *  session semantics are unchanged — but a login (or login spam with
 *  dummy hashes) no longer blocks every other POST in the app. */
interface AuthPrecompute {
  username: string; password: string; code?: unknown; email?: string;
  snapshotSalt?: string; snapshotHash?: string; candidate?: string;
  upgradeSalt?: string; upgradeHash?: string;
  signupSalt?: string; signupHash?: string;
}

interface ReauthPrecompute {
  body: Record<string, unknown>; username?: string; sessionKey?: string;
  supplied?: unknown; snapshotSalt?: string; snapshotHash?: string;
  snapshotIterations?: number; candidate?: string;
  newSalt?: string; newHash?: string;
}
const REAUTH_PATHS = new Set(['/auth/change-password','/sessions/revoke-others','/2fa/setup','/2fa/enable','/2fa/disable','/2fa/recovery/regenerate','/email/request','/email/remove']);

export class AuthDurableObject {
  /** Serializes mutations: signup check+put and read-modify-write puts
   *  cannot interleave (no account overwrite, no lost updates). */
  // Keyed write queues. Slice-3 (v1.2.15): group join/manage and
  // channel subscribe run on group:<id> / channel:<id>. Slice-4
  // (v1.2.18): the whole account family (login/signup/logout/
  // profile/change-password/session revoke/2FA) runs on
  // account:<username-lower> — every one of those handlers does a
  // whole-record read-modify-write of user:<lower>, so they must
  // move together or a login consuming a recovery code could race
  // a profile put and resurrect it. Group/channel CREATE and
  // stories stay global (allocation check-then-put + GC sweep).
  private queues = new Map<string, Promise<unknown>>();
  private enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return run;
  }
  private creationLimiter = new SlidingWindowRateLimiter({ windowMs: 3600_000, maxRequests: 30 });
  constructor(private state: DurableObjectState, private env?: Env) {}

  /** Report-queue admins from ADMIN_USERNAMES (comma-separated). */
  private isAdmin(username: string): boolean {
    const list = (this.env?.ADMIN_USERNAMES || '')
      .split(',').map((u) => u.trim().toLowerCase()).filter(Boolean);
    return list.includes(username.toLowerCase());
  }

  // Opportunistic GC: expired sessions / decayed login-fail counters /
  // old idempotency records / expired stories used to accumulate
  // forever (deleted only when the same user came back). One bounded
  // prefix scan per hour, piggybacked on a POST inside the write queue
  // (no race with mint/revoke), cursor persisted so progress survives
  // eviction. GC failure must never fail the user request.
  private gcLastAt = 0;
  private gcPrefixIdx = 0;
  private async maybeGc(): Promise<void> {
    const now = Date.now();
    if (now - this.gcLastAt < 3600_000) return;
    this.gcLastAt = now;
    const prefixes = ['session:', 'loginfail:', 'idem:', 'story:', 'otp:', 'otprate:', 'botidem:'];
    const prefix = prefixes[this.gcPrefixIdx++ % prefixes.length];
    try {
      const cursorKey = `meta:gc-cursor:${prefix.slice(0, -1)}`;
      const cursor = (await this.state.storage.get<string>(cursorKey)) || '';
      const batch = await this.state.storage.list<Record<string, unknown>>({
        prefix, limit: 100, ...(cursor ? { startAfter: cursor } : {}),
      });
      const dead: string[] = [];
      let stamps = 0;
      for (const [k, v] of batch.entries()) {
        if (dead.length >= 50) break;
        if (prefix === 'session:') {
          const exp = typeof v?.expiresAt === 'number' ? v.expiresAt
            : typeof v?.createdAt === 'number' ? v.createdAt + SESSION_TTL_MS : 0;
          if (exp < now) dead.push(k); // incl. abandoned legacy plaintext-token keys
        } else if (prefix === 'loginfail:') {
          const f = v as unknown as LoginFail;
          if (f && f.lockedUntil <= now && now - f.lastFailAt > LOGIN_FAIL_DECAY_MS) dead.push(k);
        } else if (prefix === 'idem:' || prefix === 'botidem:') {
          const createdAt = typeof v?.createdAt === 'number' ? v.createdAt : 0;
          if (createdAt && now - createdAt > 7 * 24 * 3600_000) dead.push(k);
          else if (!createdAt && stamps < 20) {
            // Legacy record, age unknown: stamp it, never guess-delete
            // a possibly-recent dedupe record. It expires in 7 days.
            stamps++;
            await this.state.storage.put(k, { ...v, createdAt: now });
          }
        } else if (prefix === 'otp:') {
          if (typeof v?.expiresAt !== 'number' || v.expiresAt < now) dead.push(k);
        } else if (prefix === 'otprate:') {
          if (typeof v?.lastSentAt !== 'number' || now - v.lastSentAt > 24 * 3600_000) dead.push(k);
        } else if (prefix === 'story:') {
          if (typeof v?.createdAt === 'number' && now - v.createdAt >= 24 * 3600_000) {
            dead.push(k);
            if (typeof v.id === 'string') dead.push(`storyphoto:${v.id}`);
          }
        }
      }
      if (dead.length) {
        // GC runs on the global queue while login/session writes now
        // run on account keys: re-read each candidate right before
        // deleting so a fresh loginfail counter or renewed session
        // written after the scan is never wiped.
        const stillDead: string[] = [];
        for (const k of dead) {
          if (k.startsWith('storyphoto:')) { stillDead.push(k); continue; }
          const cur = await this.state.storage.get<Record<string, unknown>>(k);
          if (!cur) continue;
          if (prefix === 'session:') {
            const exp = typeof cur.expiresAt === 'number' ? cur.expiresAt
              : typeof cur.createdAt === 'number' ? cur.createdAt + SESSION_TTL_MS : 0;
            if (exp < now) stillDead.push(k);
          } else if (prefix === 'loginfail:') {
            const f = cur as unknown as LoginFail;
            if (f.lockedUntil <= now && now - f.lastFailAt > LOGIN_FAIL_DECAY_MS) stillDead.push(k);
          } else if (prefix === 'otp:') {
            if (typeof cur.expiresAt !== 'number' || cur.expiresAt < now) stillDead.push(k);
          } else stillDead.push(k);
        }
        if (stillDead.length) await this.state.storage.delete(stillDead);
      }
      const keys = [...batch.keys()];
      await this.state.storage.put(cursorKey, batch.size < 100 ? '' : keys[keys.length - 1]);
    } catch { /* GC is best-effort; the user request proceeds */ }
  }

  async fetch(request: Request): Promise<Response> {
    await ensureDataEpoch(this.state.storage);
    if (request.method === 'POST') {
      const pathname = new URL(request.url).pathname;
      // Bot token verify is read-only and runs on every bot API call:
      // it must not serialize behind the global write queue.
      if (pathname === '/bot-verify') return this.handleFetch(request);
      if (pathname === '/login' || pathname === '/signup') {
        const pre = await this.precomputeAuth(request, pathname);
        if (pre instanceof Response) return pre; // validation error
        // Account key: login spam against one user no longer blocks
        // every other POST; same-account commits stay serialized.
        return this.enqueue(`account:${pre.username.toLowerCase()}`,
          () => this.handleFetch(request, pre, undefined, true));
      }
      // Optional email OTP login. Request queues per email (rate +
      // code store); verify queues on the account the email belongs
      // to (2FA counters/recovery codes are account writes), or per
      // email when unknown so tries stay serialized either way.
      if (pathname === '/auth/otp/request' || pathname === '/auth/otp/verify') {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const email = normalizeEmail(body.email);
        let key = `otp:${email || 'invalid'}`;
        if (pathname === '/auth/otp/verify' && email) {
          const owner = await this.state.storage.get<string>(`emailidx:${email}`);
          if (owner) key = `account:${owner}`;
        }
        return this.enqueue(key, () => this.handleFetch(request, undefined, undefined, true, body));
      }
      // Group/channel record ops: body is parsed once here (routing
      // only — auth + record are re-read fresh inside the handler),
      // then queued per record. TEAM12/invalid ids keep the global
      // queue. GC stays global-only: it scans session:/idem:/story:
      // prefixes and must not race login/revoke on the global queue.
      // inQueue=false below means "does not hold the account queue",
      // so a legacy-session migration inside auth serializes through
      // account:<username> and can never resurrect a revoked session.
      if (pathname === '/groups/join' || pathname === '/groups/manage' || pathname === '/channels/subscribe') {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const id = typeof body.id === 'string' ? body.id : '';
        if (id && id !== 'TEAM12' && id.length <= 64) {
          const key = `${pathname === '/channels/subscribe' ? 'channel' : 'group'}:${id}`;
          return this.enqueue(key, () => this.handleFetch(request, undefined, undefined, false, body));
        }
        return this.enqueue('global', async () => { await this.maybeGc(); return this.handleFetch(request, undefined, undefined, true, body); });
      }
      // Re-auth PBKDF2 (verify + new-password hash) runs BEFORE the
      // queue like login: one user's password check must not block
      // every other POST. Commit still re-verifies session + fresh
      // account state inside the queue (see verifyPassword).
      const reauth = REAUTH_PATHS.has(pathname) ? await this.precomputeReauth(request, pathname) : undefined;
      // Account-family POSTs queue per account. The routing username
      // comes from the session peek (never the body); the handler
      // still re-reads fresh session + account inside the queue.
      // Peek miss (no/unknown token) falls back to global so 401
      // behaviour is unchanged.
      if (reauth || pathname === '/logout' || pathname === '/profile' || pathname === '/sessions/revoke' || pathname === '/read-marker' || pathname === '/email/confirm') {
        const who = reauth?.username?.toLowerCase() ?? await this.peekSessionUsername(request);
        if (who) {
          return this.enqueue(`account:${who}`,
            () => this.handleFetch(request, undefined, reauth, true));
        }
      }
      return this.enqueue('global', async () => { await this.maybeGc(); return this.handleFetch(request, undefined, reauth, true); });
    }
    return this.handleFetch(request);
  }

  /** Routing-only session peek: which account queue should this
   *  authenticated POST join? Checks hashed key, then legacy key.
   *  Never authorizes anything — handler re-verifies inside. */
  private async peekSessionUsername(request: Request): Promise<string | null> {
    const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const cookie = /(?:^|;\s*)voidchat_session=([^;]+)/.exec(request.headers.get('Cookie') || '')?.[1] || '';
    const token = bearer || safeDecode(cookie);
    if (!token) return null;
    type Sess = { username: string };
    const sess = await this.state.storage.get<Sess>(await sessionStorageKey(token))
      ?? await this.state.storage.get<Sess>(`session:${token}`);
    return sess?.username ? sess.username.toLowerCase() : null;
  }

  /** Outside-queue phase for /login and /signup. Reads here are
   *  snapshots only; every decision is re-checked on fresh state
   *  inside the queue. Returns a Response for validation errors. */
  private async precomputeAuth(request: Request, pathname: string): Promise<AuthPrecompute | Response> {
    const body = (await request.json().catch(() => ({}))) as { username?: unknown; password?: unknown; code?: unknown; email?: unknown };
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) return json({ error: 'Username 3-24 letters, numbers or _' }, 400);
    if (pathname === '/signup' && password.length < 6) return json({ error: 'Password at least 6 characters' }, 400);
    if (pathname === '/signup' && password.length > 128) return json({ error: 'Password at most 128 characters' }, 400);
    if (!password) return json({ error: 'Password required' }, 400);
    // Email is optional at signup and only ever an extra login
    // route; a supplied-but-invalid one is a plain validation error.
    let email: string | undefined;
    if (pathname === '/signup' && typeof body.email === 'string' && body.email.trim()) {
      email = normalizeEmail(body.email);
      if (!email) return json({ error: 'Enter a valid email address, or leave it blank' }, 400);
    }
    if (pathname === '/signup') {
      const signupSalt = b64(crypto.getRandomValues(new Uint8Array(16)));
      return { username, password, email, signupSalt, signupHash: await hashPassword(password, signupSalt) };
    }
    const account = await this.state.storage.get<Account>(`user:${username.toLowerCase()}`);
    // Legacy accounts were hashed at lower iterations; verify with
    // their stored count, then transparently upgrade (precomputed
    // here, applied inside the queue only if still current).
    const iterations = Math.min(account ? (account.iterations ?? 100_000) : PBKDF2_ITERATIONS, PBKDF2_ITERATIONS);
    // Dummy hash for missing accounts: same PBKDF2 cost either way, so
    // response timing does not reveal whether the username exists.
    const candidate = await hashPassword(password, account?.salt ?? 'ZHVtbXktc2FsdC0wMDAwMDA=', iterations);
    const pre: AuthPrecompute = { username, password, code: body.code, candidate,
      snapshotSalt: account?.salt, snapshotHash: account?.hash };
    if (account && iterations < PBKDF2_ITERATIONS) {
      pre.upgradeSalt = b64(crypto.getRandomValues(new Uint8Array(16)));
      pre.upgradeHash = await hashPassword(password, pre.upgradeSalt);
    }
    return pre;
  }

  /** Outside-queue phase for re-auth POSTs: parse body once, snapshot
   *  the account (salt/hash/iterations only — never put back), hash
   *  the supplied password. No early 401: the decision is made inside
   *  the queue on fresh session + account state, so a session revoked
   *  meanwhile cannot commit and a password changed meanwhile is
   *  re-verified there. No session / non-string password = no hash
   *  (no unauthenticated CPU burn). */
  private async precomputeReauth(request: Request, pathname: string): Promise<ReauthPrecompute> {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const out: ReauthPrecompute = { body };
    const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const cookie = /(?:^|;\s*)voidchat_session=([^;]+)/.exec(request.headers.get('Cookie') || '')?.[1] || '';
    const token = bearer || safeDecode(cookie);
    if (!token) return out;
    const sessionKey = await sessionStorageKey(token);
    const sess = await this.state.storage.get<{ username: string; createdAt?: number; expiresAt?: number }>(sessionKey);
    if (!sess) return out; // legacy/expired: in-queue path decides
    if (Date.now() > (sess.expiresAt ?? ((sess.createdAt || 0) + SESSION_TTL_MS))) return out;
    const account = await this.state.storage.get<Account>(`user:${sess.username.toLowerCase()}`);
    if (!account) return out;
    const supplied = pathname === '/auth/change-password' ? body.currentPassword : body.password;
    out.username = account.username; out.sessionKey = sessionKey; out.supplied = supplied;
    out.snapshotSalt = account.salt; out.snapshotHash = account.hash;
    out.snapshotIterations = Math.min(account.iterations ?? PBKDF2_ITERATIONS, PBKDF2_ITERATIONS);
    if (typeof supplied === 'string' && supplied) {
      out.candidate = await hashPassword(supplied, account.salt, out.snapshotIterations);
      // New-password hash also outside, only when verify will pass
      // and the new password is valid (error order stays in-queue).
      const np = body.newPassword;
      if (pathname === '/auth/change-password' && timingSafeEqual(out.candidate, account.hash)
        && typeof np === 'string' && np.length >= 6 && np.length <= 128 && np !== supplied) {
        out.newSalt = b64(crypto.getRandomValues(new Uint8Array(16)));
        out.newHash = await hashPassword(np, out.newSalt);
      }
    }
    return out;
  }

  private async handleFetch(request: Request, pre?: AuthPrecompute, reauth?: ReauthPrecompute, inQueue = false, parsedBody?: Record<string, unknown>): Promise<Response> {
    const url = new URL(request.url);
    const authSession = async (): Promise<{ me: Account; sessionKey: string; sessionCreatedAt: number } | null> => {
      const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const cookie = /(?:^|;\s*)voidchat_session=([^;]+)/.exec(request.headers.get('Cookie') || '')?.[1] || '';
      const token = bearer || safeDecode(cookie);
      if (!token) return null;
      const hashedKey = await sessionStorageKey(token);
      type Sess = { username: string; createdAt?: number; expiresAt?: number };
      let sess: Sess | null | undefined = await this.state.storage.get<Sess>(hashedKey);
      if (!sess) {
        // Legacy plaintext key: migrate on hit so old sessions survive
        // the upgrade but the bearer token stops living in storage.
        // The migration WRITE goes through the write queue (unless this
        // request already holds it): a queued logout/revoke/change-
        // password sweep must never be undone by a concurrent GET
        // putting the hashed key back after the sweep deleted both
        // keys. Inside the queue everything is re-read fresh — if the
        // legacy key is gone, the revocation won and we return null.
        const migrate = async (): Promise<Sess | null> => {
          const current = await this.state.storage.get<Sess>(hashedKey);
          if (current) return current;
          const legacy = await this.state.storage.get<Sess>(`session:${token}`);
          if (!legacy) return null;
          const exp = legacy.expiresAt ?? ((legacy.createdAt || 0) + SESSION_TTL_MS);
          if (Date.now() > exp) { await this.state.storage.delete(`session:${token}`); return null; }
          await this.state.storage.put(hashedKey, legacy);
          await this.state.storage.delete(`session:${token}`);
          return legacy;
        };
        // Cheap pre-check so normal (non-legacy) GETs never enqueue.
        const legacyPeek = await this.state.storage.get<Sess>(`session:${token}`);
        if (!legacyPeek) return null;
        // Serialize migration on the account key: revoke/change-
        // password sweeps run there now, so a global-queued put
        // could resurrect a just-revoked session. Account ops never
        // wait on group/global keys, so waiting here cannot deadlock.
        sess = inQueue ? await migrate()
          : await this.enqueue(`account:${legacyPeek.username.toLowerCase()}`, migrate);
        if (!sess) return null;
      }
      const expiresAt = sess.expiresAt ?? ((sess.createdAt || 0) + SESSION_TTL_MS);
      if (Date.now() > expiresAt) { await this.state.storage.delete(hashedKey); return null; }
      const me = (await this.state.storage.get<Account>(`user:${sess.username.toLowerCase()}`)) || null;
      return me ? { me, sessionKey: hashedKey, sessionCreatedAt: sess.createdAt || 0 } : null;
    };
    const authUser = async (): Promise<Account | null> => (await authSession())?.me ?? null;
    // Re-auth proof for sensitive actions: a stolen session alone must
    // not plant/disable 2FA or change the password (permanent lockout).
    const verifyPassword = async (me: Account, supplied: unknown): Promise<boolean> => {
      if (typeof supplied !== 'string' || !supplied) return false;
      // Precomputed candidate is valid only for the same account,
      // same supplied value and unchanged salt/hash/iterations;
      // anything else (password changed meanwhile) re-verifies here.
      if (reauth?.candidate && reauth.username === me.username && reauth.supplied === supplied
        && reauth.snapshotSalt === me.salt && reauth.snapshotHash === me.hash
        && reauth.snapshotIterations === Math.min(me.iterations ?? PBKDF2_ITERATIONS, PBKDF2_ITERATIONS)) {
        return timingSafeEqual(reauth.candidate, me.hash);
      }
      const iters = Math.min(me.iterations ?? PBKDF2_ITERATIONS, PBKDF2_ITERATIONS);
      return timingSafeEqual(await hashPassword(supplied, me.salt, iters), me.hash);
    };
    if (url.pathname === '/logout' && request.method === 'POST') {
      const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const cookie = /(?:^|;\s*)voidchat_session=([^;]+)/.exec(request.headers.get('Cookie') || '')?.[1] || '';
      const token = bearer || safeDecode(cookie);
      if (token) {
        await this.state.storage.delete(await sessionStorageKey(token));
        await this.state.storage.delete(`session:${token}`); // legacy key
      }
      return new Response(JSON.stringify({ ok: true }), { headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': 'voidchat_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
      }});
    }
    // Internal only (never routed publicly by the worker): token -> username.
    if (url.pathname === '/verify') {
      const sess = await authSession();
      if (!sess) return json({ error: 'Login required' }, 401);
      return json({ username: sess.me.username, blocked: sess.me.blocked || [],
        sessionCreatedAt: sess.sessionCreatedAt });
    }
    if (url.pathname === '/exists') {
      const u = (url.searchParams.get('u') || '').toLowerCase();
      const acc = u ? await this.state.storage.get<Account>(`user:${u}`) : null;
      return json({ exists: Boolean(acc), blocked: acc?.blocked || [], readReceipts: acc?.privacy?.readReceipts !== false });
    }
    // Internal only (worker/room DO via binding, never routed publicly):
    // may this user open/post in this group/channel room? `u` is the
    // worker-verified username; without it the bearer/cookie token is used.
    if (url.pathname === '/room-access') {
      const roomCode = url.searchParams.get('roomCode') || '';
      let username = (url.searchParams.get('u') || '').trim();
      if (!username) {
        const me = await authUser();
        if (!me) return json({ error: 'Login required' }, 401);
        username = me.username;
      }
      if (roomCode === 'TEAM12') return json({ allowed: true, canPost: true, known: true, kind: 'group', username });
      // Fast path: roomCode index; legacy groups/channels have id==roomCode.
      const idx = await this.state.storage.get<{ kind: 'group' | 'channel'; id: string }>(`roomidx:${roomCode}`);
      const group = idx?.kind === 'group'
        ? await this.state.storage.get<GroupRecord>(`group:${idx.id}`)
        : await this.state.storage.get<GroupRecord>(`group:${roomCode}`);
      if (group && group.roomCode === roomCode) {
        const isAdmin = group.createdBy === username || (group.admins || []).includes(username);
        const allowed = !isBanned(group, username) && (group.members.includes(username) || isAdmin);
        return json({ allowed, known: true, kind: 'group', username,
          canPost: allowed && (!group.onlyAdminsPost || isAdmin), isAdmin });
      }
      const channel = idx?.kind === 'channel'
        ? await this.state.storage.get<ChannelRecord>(`channel:${idx.id}`)
        : await this.state.storage.get<ChannelRecord>(`channel:${roomCode}`);
      if (channel && channel.roomCode === roomCode) {
        const allowed = channel.subscribers.includes(username);
        // Channels are broadcast: only the owner posts.
        return json({ allowed, known: true, kind: 'channel', username,
          canPost: channel.owner === username, isAdmin: channel.owner === username });
      }
      return json({ allowed: false, canPost: false, known: false, username });
    }
    // Internal only (room DO via binding): member usernames of a
    // group/channel room, the denominator for delivery/read ticks
    // (v1.2.60). Never routed publicly; the room DO only surfaces it
    // to verified members of that room. Banned users are excluded.
    if (url.pathname === '/room-members') {
      const roomCode = url.searchParams.get('roomCode') || '';
      const idx = await this.state.storage.get<{ kind: 'group' | 'channel'; id: string }>(`roomidx:${roomCode}`);
      const group = idx?.kind === 'group'
        ? await this.state.storage.get<GroupRecord>(`group:${idx.id}`)
        : await this.state.storage.get<GroupRecord>(`group:${roomCode}`);
      if (group && group.roomCode === roomCode) {
        const banned = new Set((group.banned || []).map((u) => u.toLowerCase()));
        const members = [...new Set([...(group.members || []), group.createdBy, ...(group.admins || [])]
          .map((u) => u.toLowerCase()).filter((u) => u && !banned.has(u)))].slice(0, 1000);
        return json({ known: true, kind: 'group', members });
      }
      const channel = idx?.kind === 'channel'
        ? await this.state.storage.get<ChannelRecord>(`channel:${idx.id}`)
        : await this.state.storage.get<ChannelRecord>(`channel:${roomCode}`);
      if (channel && channel.roomCode === roomCode) {
        const members = [...new Set([...(channel.subscribers || []), channel.owner]
          .map((u) => u.toLowerCase()).filter(Boolean))].slice(0, 1000);
        return json({ known: true, kind: 'channel', members });
      }
      return json({ known: false, members: [] });
    }
    // Attachment quota ledger (v1.2.63, internal only — room DO via
    // binding, never routed publicly). One ledger per account:
    // committed bytes (posted files) + reservations (open uploads)
    // count against the total cap; reservations also count against
    // the daily upload cap. Reserve/release/commit/refund are all
    // idempotent by uploadId so retries and double-aborts are safe.
    if (url.pathname === '/quota' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { action?: unknown; username?: unknown; uploadId?: unknown; bytes?: unknown };
      const action = typeof b.action === 'string' ? b.action : '';
      const username = typeof b.username === 'string' ? b.username.trim().toLowerCase() : '';
      const uploadId = typeof b.uploadId === 'string' ? b.uploadId.slice(0, 100) : '';
      const bytes = typeof b.bytes === 'number' && Number.isFinite(b.bytes) ? Math.floor(b.bytes) : 0;
      if (!username || !uploadId || !['reserve', 'release', 'commit', 'refund'].includes(action)) {
        return json({ error: 'Bad quota request' }, 400);
      }
      type Ledger = { committed: number; day: string; dayBytes: number;
        reservations: Record<string, { bytes: number; at: number }>;
        refunded: string[]; initAt: number[] };
      const key = `quota:${username}`;
      const today = new Date().toISOString().slice(0, 10);
      const led = (await this.state.storage.get<Ledger>(key)) || {
        committed: 0, day: today, dayBytes: 0, reservations: {}, refunded: [], initAt: [],
      };
      if (led.day !== today) { led.day = today; led.dayBytes = 0; }
      const now = Date.now();
      // Stale reservations (upload abandoned, room DO expiry normally
      // releases them) stop counting after 48h so quota cannot leak.
      for (const [id, r] of Object.entries(led.reservations)) {
        if (now - r.at > 48 * 3600_000) delete led.reservations[id];
      }
      led.initAt = led.initAt.filter((t) => now - t < 3600_000);
      const reservedBytes = Object.values(led.reservations).reduce((n, r) => n + r.bytes, 0);
      const usage = () => ({ committed: led.committed, reserved: reservedBytes,
        totalCap: QUOTA_TOTAL_BYTES, dayBytes: led.dayBytes, dailyCap: QUOTA_DAILY_BYTES });
      if (action === 'reserve') {
        if (bytes <= 0) return json({ error: 'Bad quota request' }, 400);
        const existing = led.reservations[uploadId];
        if (existing) {
          if (existing.bytes !== bytes) return json({ error: 'Upload id already used for a different file' }, 409);
          await this.state.storage.put(key, led);
          return json({ ok: true, duplicate: true, ...usage() });
        }
        if (led.initAt.length >= UPLOAD_INIT_PER_HOUR) {
          return json({ error: 'Too many uploads started this hour \u2014 wait a bit and retry.' }, 429);
        }
        if (led.committed + reservedBytes + bytes > QUOTA_TOTAL_BYTES) {
          return json({ error: `Storage quota full: your files use ${Math.round((led.committed + reservedBytes) / (1024 * 1024))} MB of the ${Math.round(QUOTA_TOTAL_BYTES / (1024 * 1024))} MB account limit. Delete some big files first.` }, 413);
        }
        if (led.dayBytes + bytes > QUOTA_DAILY_BYTES) {
          return json({ error: `Daily upload limit reached (${Math.round(QUOTA_DAILY_BYTES / (1024 * 1024))} MB per day). Try again tomorrow.` }, 413);
        }
        led.reservations[uploadId] = { bytes, at: now };
        led.dayBytes += bytes;
        led.initAt.push(now);
        await this.state.storage.put(key, led);
        return json({ ok: true, ...usage(), reserved: reservedBytes + bytes });
      }
      if (action === 'release') {
        const r = led.reservations[uploadId];
        if (r) {
          delete led.reservations[uploadId];
          // Freed before posting: the daily budget comes back too
          // (same-day only; a cross-midnight release must not mint
          // budget for the new day).
          if (new Date(r.at).toISOString().slice(0, 10) === today) {
            led.dayBytes = Math.max(0, led.dayBytes - r.bytes);
          }
          await this.state.storage.put(key, led);
        }
        return json({ ok: true, ...usage() });
      }
      if (action === 'commit') {
        const r = led.reservations[uploadId];
        if (r) {
          delete led.reservations[uploadId];
          led.committed += r.bytes;
          await this.state.storage.put(key, led);
        }
        return json({ ok: true, ...usage() });
      }
      // refund: a posted file was deleted — committed bytes come back,
      // once per uploadId (double-delete cannot mint quota).
      if (bytes > 0 && !led.refunded.includes(uploadId)) {
        led.committed = Math.max(0, led.committed - bytes);
        led.refunded = [...led.refunded.slice(-499), uploadId];
        await this.state.storage.put(key, led);
      }
      return json({ ok: true, ...usage() });
    }
    // Server personal registry + read markers (v1.2.30): personal
    // chats used to exist only in one device's localStorage, so a new
    // device showed no personal rows and unread badges never synced.
    // Per-entry keys (personal:<me>:<peer>, read:<me>:<chatKey>) so
    // concurrent devices never whole-map overwrite each other.
    // /personal-register is internal only (worker calls it after a
    // verified personal open / inbox backfill); it is never routed
    // publicly, and both accounts + block state are re-checked here.
    if (url.pathname === '/personal-register' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { a?: unknown; b?: unknown; oneWay?: unknown };
      const a = typeof b.a === 'string' ? b.a.trim().toLowerCase() : '';
      const peer = typeof b.b === 'string' ? b.b.trim().toLowerCase() : '';
      if (!/^[a-z0-9_]{3,24}$/.test(a) || !/^[a-z0-9_]{3,24}$/.test(peer) || a === peer) {
        return json({ error: 'Invalid users' }, 400);
      }
      const accA = await this.state.storage.get<Account>(`user:${a}`);
      const accB = await this.state.storage.get<Account>(`user:${peer}`);
      if (!accA || !accB) return json({ error: 'User not found' }, 404);
      const blocked = (acc: Account, who: string) =>
        (acc.blocked || []).map((u) => u.toLowerCase()).includes(who);
      if (blocked(accA, peer) || blocked(accB, a)) return json({ error: 'Chat unavailable' }, 403);
      const now = Date.now();
      const put = async (me: string, other: Account) => {
        const key = `personal:${me}:${other.username.toLowerCase()}`;
        if (await this.state.storage.get(key)) return; // keep first-seen order
        const existing = await this.state.storage.list({ prefix: `personal:${me}:`, limit: 500 });
        if (existing.size >= 500) return; // cap: never grow unbounded
        await this.state.storage.put(key, { peer: other.username, at: now });
      };
      await put(a, accB);
      if (b.oneWay !== true) await put(peer, accA);
      return json({ ok: true });
    }
    if (url.pathname === '/personal-registry' && request.method === 'GET') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const rows = await this.state.storage.list<{ peer?: unknown; at?: unknown }>({
        prefix: `personal:${me.username.toLowerCase()}:`, limit: 500,
      });
      const peers = [...rows.values()]
        .filter((r) => typeof r?.peer === 'string' && /^[A-Za-z0-9_]{3,24}$/.test(r.peer))
        .sort((x, y) => (typeof y.at === 'number' ? y.at : 0) - (typeof x.at === 'number' ? x.at : 0))
        .map((r) => r.peer as string);
      return json({ peers });
    }
    // Delete chat (v1.2.32): removing a personal chat must also drop
    // my registry row + read marker, otherwise the row resurrects on
    // every device at the next inbox fetch. Only MY row goes — the
    // peer keeps theirs (their history copy decision is theirs), and
    // re-opening the chat re-registers it. Idempotent.
    if (url.pathname === '/personal/remove' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { peer?: unknown };
      const peer = typeof b.peer === 'string' ? b.peer.trim().toLowerCase() : '';
      if (!/^[a-z0-9_]{3,24}$/.test(peer) || peer === me.username.toLowerCase()) {
        return json({ error: 'Invalid user' }, 400);
      }
      const mine = me.username.toLowerCase();
      await this.state.storage.delete(`personal:${mine}:${peer}`);
      await this.state.storage.delete(`read:${mine}:${encodeURIComponent(`personal:${peer}`)}`);
      return json({ ok: true });
    }
    if (url.pathname === '/read-marker' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { key?: unknown; ts?: unknown };
      const key = typeof b.key === 'string' ? b.key : '';
      if (!/^(saved|group:[A-Za-z0-9_-]{1,64}|channel:[A-Za-z0-9_-]{1,64}|personal:[a-z0-9_]{3,24})$/.test(key)) {
        return json({ error: 'Invalid chat' }, 400);
      }
      if (typeof b.ts !== 'number' || !Number.isFinite(b.ts) || b.ts <= 0) {
        return json({ error: 'Invalid timestamp' }, 400);
      }
      // Sender clocks skew: never let a marker run far into the future
      // (it would hide genuinely new messages as already-read).
      const ts = Math.min(b.ts, Date.now() + 5 * 60_000);
      const storageKey = `read:${me.username.toLowerCase()}:${encodeURIComponent(key)}`;
      const prev = await this.state.storage.get<{ ts?: unknown }>(storageKey);
      const prevTs = typeof prev?.ts === 'number' ? prev.ts : 0;
      // Cap distinct markers per user (v1.2.51): keys are only
      // shape-validated, so without a bound one account could mint
      // unlimited permanent entries in the shared Auth DO. 500 matches
      // the /read-markers read limit; existing markers still update.
      if (!prev) {
        const existing = await this.state.storage.list({
          prefix: `read:${me.username.toLowerCase()}:`, limit: 500,
        });
        if (existing.size >= 500) return json({ error: 'Too many read markers' }, 429);
      }
      // Monotonic: a stale device can never move the marker backwards
      // and resurrect unread badges the user already cleared.
      if (ts > prevTs) await this.state.storage.put(storageKey, { key, ts });
      return json({ ok: true, ts: Math.max(ts, prevTs) });
    }
    if (url.pathname === '/read-markers' && request.method === 'GET') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const rows = await this.state.storage.list<{ key?: unknown; ts?: unknown }>({
        prefix: `read:${me.username.toLowerCase()}:`, limit: 500,
      });
      const markers: Record<string, number> = {};
      for (const r of rows.values()) {
        if (typeof r?.key === 'string' && typeof r.ts === 'number' && r.ts > 0) markers[r.key] = r.ts;
      }
      return json({ markers });
    }
    // Bot/agent API (v1.2.62): management (session) + internal
    // verify/audit/idempotency/event endpoints (worker/room DO only,
    // never routed publicly). See docs/API.md.
    const botRes = await this.handleBotRoutes(request, url, authUser, authSession, verifyPassword);
    if (botRes) return botRes;
    // Phase 4: profile / privacy / blocked / sessions / 2FA (token required)
    if (url.pathname === '/profile' || url.pathname === '/sessions' || url.pathname.startsWith('/2fa') || url.pathname === '/sessions/revoke' || url.pathname === '/sessions/revoke-others' || url.pathname === '/auth/change-password' || url.pathname.startsWith('/email/') || url.pathname === '/reports' || url.pathname === '/reports/resolve') {
      const sessInfo = await authSession();
      if (!sessInfo) return json({ error: 'Login required' }, 401);
      // A re-auth request precomputed for a session that has since
      // been revoked/rotated must not commit on the fresh session.
      if (reauth?.sessionKey && reauth.sessionKey !== sessInfo.sessionKey) return json({ error: 'Login required' }, 401);
      const me = sessInfo.me;
      const key = `user:${me.username.toLowerCase()}`;
      if (url.pathname === '/profile' && request.method === 'GET') {
        return json({ profile: { username: me.username, displayName: me.displayName || me.username, bio: me.bio || '', photo: me.photo || '', emojiStatus: me.emojiStatus || '', privacy: { lastSeen: me.privacy?.lastSeen || 'everyone', photo: me.privacy?.photo || 'everyone', readReceipts: me.privacy?.readReceipts !== false }, blocked: me.blocked || [], totpEnabled: Boolean(me.totpEnabled), recoveryCodesRemaining: me.recoveryCodeHashes?.length ?? 0, email: me.email || '', emailPending: me.pendingEmail || '', emailServiceConfigured: Boolean(this.env?.RESEND_API_KEY?.trim()), isAdmin: this.isAdmin(me.username) } });
      }
      if (url.pathname === '/profile' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof b.displayName === 'string') me.displayName = b.displayName.trim().slice(0, 60) || me.username;
        if (typeof b.bio === 'string') me.bio = b.bio.trim().slice(0, 160);
        // Emoji status syncs across the owner's devices. Allowlist only:
        // arbitrary strings must never land in the account record.
        if (typeof b.emojiStatus === 'string') {
          const EMOJI_STATUS = ['\u{1F600}','\u{1F525}','\u{1F4BB}','\u{1F3AE}','\u{1F3A7}','\u{2708}\u{FE0F}','\u{2615}','\u{1F4A4}','\u{1F680}'];
          me.emojiStatus = EMOJI_STATUS.includes(b.emojiStatus) ? b.emojiStatus : '';
        }
        if (isSafeImageDataUri(b.photo, 300000)) me.photo = b.photo;
        if (b.privacy && typeof b.privacy === 'object') {
          const pv = b.privacy as Record<string, unknown>;
          // Allowlist like emojiStatus: arbitrary strings (up to the
          // 600KB body cap) must never park in the account record.
          const PRIVACY = ['everyone', 'contacts', 'nobody'];
          me.privacy = {
            lastSeen: PRIVACY.includes(pv.lastSeen as string) ? (pv.lastSeen as string) : 'everyone',
            photo: PRIVACY.includes(pv.photo as string) ? (pv.photo as string) : 'everyone',
            // Read receipts (v1.2.60): boolean only; absent = keep the
            // current value so an old client saving lastSeen/photo
            // cannot silently re-enable receipts.
            readReceipts: typeof pv.readReceipts === 'boolean'
              ? pv.readReceipts
              : me.privacy?.readReceipts !== false,
          };
        }
        if (typeof b.block === 'string' && /^[A-Za-z0-9_]{3,24}$/.test(b.block.trim())) {
          // Cap the list: the account record is loaded on every auth
          // check, so unbounded growth would slow every request.
          // Case-insensitive dedupe; at the cap the newest block
          // wins (oldest rotates out) instead of silently dropping.
          const nb = b.block.trim();
          me.blocked = [...(me.blocked || []).filter((u) => u.toLowerCase() !== nb.toLowerCase()), nb].slice(-500);
        }
        if (typeof b.unblock === 'string') { const t = b.unblock.trim().toLowerCase(); me.blocked = (me.blocked || []).filter((u) => u.toLowerCase() !== t); }
        await this.state.storage.put(key, me);
        return json({ ok: true, blocked: me.blocked || [] });
      }
      if (url.pathname === '/reports' && request.method === 'POST') {
        // Report flow (v1.2.69): stored for the admin queue. Block
        // stays the immediate self-protection; a report never
        // notifies the reported user.
        const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const target = typeof b.target === 'string' ? b.target.trim() : '';
        const reason = typeof b.reason === 'string' ? b.reason : '';
        const detail = typeof b.detail === 'string' ? b.detail.trim().slice(0, 500) : '';
        const roomCode = typeof b.roomCode === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(b.roomCode) ? b.roomCode : '';
        const messageId = typeof b.messageId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(b.messageId) ? b.messageId : '';
        if (!/^[A-Za-z0-9_]{3,24}$/.test(target)) return json({ error: 'Who are you reporting?' }, 400);
        if (target.toLowerCase() === me.username.toLowerCase()) return json({ error: 'You cannot report yourself.' }, 400);
        if (!['spam', 'harassment', 'inappropriate', 'scam', 'other'].includes(reason)) {
          return json({ error: 'Pick a reason for the report.' }, 400);
        }
        const existing = await this.state.storage.list<Record<string, unknown>>({ prefix: 'report:', reverse: true, limit: 500 });
        const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
        let today = 0;
        for (const r of existing.values()) {
          if (String(r.reporter).toLowerCase() !== me.username.toLowerCase()) continue;
          if (typeof r.createdAt === 'number' && r.createdAt > dayAgo) today += 1;
          if (r.status === 'open'
            && String(r.target).toLowerCase() === target.toLowerCase()
            && String(r.messageId || '') === messageId) {
            return json({ ok: true, id: r.id, duplicate: true });
          }
        }
        if (today >= 10) return json({ error: 'Report limit reached for today (10). Blocking still works right away.' }, 429);
        const id = `rep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        const record = {
          id, reporter: me.username, target, reason, detail, roomCode, messageId,
          status: 'open', createdAt: Date.now(),
        };
        await this.state.storage.put(`report:${String(record.createdAt).padStart(15, '0')}:${id}`, record);
        return json({ ok: true, id });
      }
      if (url.pathname === '/reports' && request.method === 'GET') {
        if (!this.isAdmin(me.username)) return json({ error: 'Admins only.' }, 403);
        const all = await this.state.storage.list<Record<string, unknown>>({ prefix: 'report:', reverse: true, limit: 200 });
        const reports = [...all.values()].sort((a, b2) =>
          (a.status === 'open' ? 0 : 1) - (b2.status === 'open' ? 0 : 1)
          || Number(b2.createdAt || 0) - Number(a.createdAt || 0));
        return json({ reports });
      }
      if (url.pathname === '/reports/resolve' && request.method === 'POST') {
        if (!this.isAdmin(me.username)) return json({ error: 'Admins only.' }, 403);
        const b = (await request.json().catch(() => ({}))) as { id?: unknown; status?: unknown };
        const id = typeof b.id === 'string' ? b.id : '';
        const status = b.status === 'dismissed' ? 'dismissed' : 'resolved';
        const all = await this.state.storage.list<Record<string, unknown>>({ prefix: 'report:', reverse: true, limit: 500 });
        for (const [k, r] of all.entries()) {
          if (r.id !== id) continue;
          r.status = status;
          r.resolvedBy = me.username;
          r.resolvedAt = Date.now();
          await this.state.storage.put(k, r);
          return json({ ok: true, id, status });
        }
        return json({ error: 'Report not found.' }, 404);
      }
      if (url.pathname === '/sessions' && request.method === 'GET') {
        const all = await this.state.storage.list<{ username: string; createdAt: number; expiresAt?: number }>({ prefix: 'session:' });
        const mine = [];
        for (const [k, v] of all.entries()) {
          if (v.username !== me.username) continue;
          const expiresAt = v.expiresAt ?? ((v.createdAt || 0) + SESSION_TTL_MS);
          if (Date.now() > expiresAt) { await this.state.storage.delete(k); continue; }
          // Never expose a token prefix: id is a truncated hash of it.
          const digest = await crypto.subtle.digest('SHA-256', enc.encode(k.slice(8)));
          const id = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 12);
          mine.push({ id, createdAt: v.createdAt, expiresAt, current: k === sessInfo.sessionKey });
        }
        return json({ sessions: mine });
      }
      if (url.pathname === '/auth/change-password' && request.method === 'POST') {
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { currentPassword?: unknown; newPassword?: unknown };
        if (typeof b.newPassword !== 'string' || b.newPassword.length < 6) return json({ error: 'New password at least 6 characters' }, 400);
        if (b.newPassword.length > 128) return json({ error: 'New password at most 128 characters' }, 400);
        if (b.newPassword === b.currentPassword) return json({ error: 'New password must be different' }, 400);
        if (!(await verifyPassword(me, b.currentPassword))) return json({ error: 'Current password is wrong' }, 401);
        if (reauth?.newSalt && reauth.newHash && reauth.username === me.username) {
          me.salt = reauth.newSalt; me.hash = reauth.newHash;
        } else {
          me.salt = b64(crypto.getRandomValues(new Uint8Array(16)));
          me.hash = await hashPassword(b.newPassword as string, me.salt);
        }
        me.iterations = PBKDF2_ITERATIONS;
        await this.state.storage.put(key, me);
        await this.state.storage.delete(`loginfail:${me.username.toLowerCase()}`);
        // Keep this session, revoke every other one: a password change
        // after a compromise must evict the attacker's sessions.
        const all = await this.state.storage.list<{ username: string }>({ prefix: 'session:' });
        let revoked = 0;
        for (const [k, v] of all.entries()) {
          if (v.username === me.username && k !== sessInfo.sessionKey) { await this.state.storage.delete(k); revoked += 1; }
        }
        return json({ ok: true, revoked });
      }
      if (url.pathname === '/sessions/revoke' && request.method === 'POST') {
        const all = await this.state.storage.list<{ username: string }>({ prefix: 'session:' });
        let revoked = 0;
        for (const [k, v] of all.entries()) if (v.username === me.username) { await this.state.storage.delete(k); revoked += 1; }
        return json({ ok: true, revoked });
      }
      if (url.pathname === '/sessions/revoke-others' && request.method === 'POST') {
        // Compromise response without signing yourself out. Password
        // required: a stolen session must not evict the owner's devices
        // and keep itself as the only session.
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { password?: unknown };
        if (!(await verifyPassword(me, b.password))) return json({ error: 'Enter your password to terminate other sessions' }, 401);
        const all = await this.state.storage.list<{ username: string; createdAt: number; expiresAt?: number }>({ prefix: 'session:' });
        let revoked = 0;
        for (const [k, v] of all.entries()) {
          if (v.username !== me.username || k === sessInfo.sessionKey) continue;
          const expiresAt = v.expiresAt ?? ((v.createdAt || 0) + SESSION_TTL_MS);
          await this.state.storage.delete(k);
          if (Date.now() <= expiresAt) revoked += 1; // expired ones were already dead
        }
        return json({ ok: true, revoked });
      }
      if (url.pathname === '/2fa/setup' && request.method === 'POST') {
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { code?: unknown; password?: unknown };
        if (!(await verifyPassword(me, b.password))) return json({ error: 'Enter your password to set up 2FA' }, 401);
        if (me.totpEnabled) {
          if (!(await secondFactorOk(me, b.code))) return json({ error: 'Enter current 2FA or recovery code to re-setup' }, 400);
        }
        // Pending secret only: the active secret keeps working for login
        // until enable promotes the pending one (abandoned re-setup must
        // not lock the owner out).
        me.pendingTotpSecret = base32(crypto.getRandomValues(new Uint8Array(20)));
        me.pendingTotpExpiresAt = Date.now() + 10 * 60_000;
        await this.state.storage.put(key, me);
        return json({ secret: me.pendingTotpSecret, otpauth: `otpauth://totp/VoidChat:${me.username}?secret=${me.pendingTotpSecret}&issuer=VoidChat` });
      }
      if (url.pathname === '/2fa/enable' && request.method === 'POST') {
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { code?: unknown; password?: unknown };
        if (!(await verifyPassword(me, b.password))) return json({ error: 'Enter your password to enable 2FA' }, 401);
        // Legacy in-flight setups stored the pending secret in totpSecret
        // with 2FA still off; accept that only while disabled.
        const pending = me.pendingTotpSecret && (me.pendingTotpExpiresAt ?? 0) > Date.now()
          ? me.pendingTotpSecret
          : (!me.totpEnabled ? me.totpSecret : undefined);
        if (!pending) return json({ error: '2FA setup expired — start again' }, 400);
        const counter = typeof b.code === 'string' ? await totpValid(pending, b.code.trim()) : null;
        if (counter === null || counter <= (me.lastTotpCounter ?? -1)) return json({ error: 'Wrong 2FA code' }, 400);
        me.lastTotpCounter = counter;
        me.totpSecret = pending;
        me.pendingTotpSecret = undefined; me.pendingTotpExpiresAt = undefined;
        me.totpEnabled = true;
        // Fresh set on every enable: old codes must not bypass a new
        // secret. Plaintext returned exactly once, never stored.
        const recovery = await makeRecoveryCodes();
        me.recoveryCodeHashes = recovery.hashes;
        me.recoveryCodesCreatedAt = Date.now();
        await this.state.storage.put(key, me);
        return json({ ok: true, totpEnabled: true, recoveryCodes: recovery.plain }, 200, { 'Cache-Control': 'no-store' });
      }
      if (url.pathname === '/2fa/disable' && request.method === 'POST') {
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { code?: unknown; password?: unknown };
        if (!(await verifyPassword(me, b.password))) return json({ error: 'Enter your password to disable 2FA' }, 401);
        if (me.totpEnabled && me.totpSecret) {
          if (!(await secondFactorOk(me, b.code))) return json({ error: 'Enter 2FA or recovery code to disable' }, 400);
        }
        me.totpEnabled = false; me.totpSecret = undefined;
        me.recoveryCodeHashes = undefined; me.recoveryCodesCreatedAt = undefined;
        me.pendingTotpSecret = undefined; me.pendingTotpExpiresAt = undefined;
        await this.state.storage.put(key, me);
        return json({ ok: true });
      }
      if (url.pathname === '/2fa/recovery/regenerate' && request.method === 'POST') {
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { code?: unknown; password?: unknown };
        if (!me.totpEnabled) return json({ error: '2FA is not enabled' }, 400);
        if (!(await verifyPassword(me, b.password))) return json({ error: 'Enter your password to regenerate recovery codes' }, 401);
        if (!(await secondFactorOk(me, b.code))) return json({ error: 'Enter 2FA or recovery code to regenerate' }, 400);
        const recovery = await makeRecoveryCodes();
        me.recoveryCodeHashes = recovery.hashes;
        me.recoveryCodesCreatedAt = Date.now();
        await this.state.storage.put(key, me);
        return json({ ok: true, recoveryCodes: recovery.plain }, 200, { 'Cache-Control': 'no-store' });
      }
      // Optional email OTP login: adding an email is a credential
      // change (it becomes a login route), so request/remove need
      // the password; confirm needs the code sent to that inbox.
      if (url.pathname === '/email/request' && request.method === 'POST') {
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { email?: unknown; password?: unknown };
        if (!(await verifyPassword(me, b.password))) return json({ error: 'Enter your password to add an email' }, 401);
        const email = normalizeEmail(b.email);
        if (!email) return json({ error: 'Enter a valid email address' }, 400);
        if (me.email === email) return json({ ok: true, alreadyVerified: true });
        const owner = await this.state.storage.get<string>(`emailidx:${email}`);
        if (owner && owner !== me.username.toLowerCase()) return json({ error: 'That email is already used by another account' }, 409);
        const issued = await this.issueOtp(email, 'verify', me.username);
        if (issued === 'not-configured') return json({ error: 'Email service is not set up yet, so codes cannot be sent. Username and password login works as before.' }, 503);
        if (issued === 'rate-limited') return json({ error: 'Please wait a minute before asking for another code.' }, 429);
        if (issued === 'send-failed') return json({ error: 'Could not send the code. Try again later.' }, 502);
        me.pendingEmail = email;
        await this.state.storage.put(key, me);
        return json({ ok: true, emailPending: email });
      }
      if (url.pathname === '/email/confirm' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as { code?: unknown };
        const email = me.pendingEmail || '';
        if (!email) return json({ error: 'No email is waiting for verification' }, 400);
        const code = typeof b.code === 'string' ? b.code.trim() : '';
        const checkedHash = await this.checkOtp(email, 'verify', code, me.username);
        if (!checkedHash) {
          return json({ error: 'Invalid or expired code' }, 401);
        }
        const owner = await this.state.storage.get<string>(`emailidx:${email}`);
        if (owner && owner !== me.username.toLowerCase()) {
          await this.consumeOtp(email, 'verify', checkedHash);
          return json({ error: 'That email is already used by another account' }, 409);
        }
        // Claim the exact code that was checked before mutating the
        // account: a re-issued code (different hash) must survive, and
        // a parallel confirm of the same code must lose here.
        if (!(await this.consumeOtp(email, 'verify', checkedHash))) {
          return json({ error: 'Invalid or expired code' }, 401);
        }
        const oldEmail = me.email;
        me.email = email;
        me.pendingEmail = undefined;
        await this.state.storage.put(key, me);
        await this.state.storage.put(`emailidx:${email}`, me.username.toLowerCase());
        if (oldEmail && oldEmail !== email) {
          const oldOwner = await this.state.storage.get<string>(`emailidx:${oldEmail}`);
          if (oldOwner === me.username.toLowerCase()) await this.state.storage.delete(`emailidx:${oldEmail}`);
        }
        return json({ ok: true, email });
      }
      if (url.pathname === '/email/remove' && request.method === 'POST') {
        const b = (reauth?.body ?? await request.json().catch(() => ({}))) as { password?: unknown };
        if (!(await verifyPassword(me, b.password))) return json({ error: 'Enter your password to remove your email' }, 401);
        for (const email of [me.email, me.pendingEmail]) {
          if (!email) continue;
          const owner = await this.state.storage.get<string>(`emailidx:${email}`);
          if (owner === me.username.toLowerCase()) await this.state.storage.delete(`emailidx:${email}`);
          await this.state.storage.delete([`otp:login:${email}`, `otp:verify:${email}`]);
        }
        me.email = undefined;
        me.pendingEmail = undefined;
        await this.state.storage.put(key, me);
        return json({ ok: true });
      }
    }
    // User search/list: logged-in only, usernames only, never credentials.
    if (url.pathname === '/users') {
      if (!(await authUser())) return json({ error: 'Login required' }, 401);
      const q = (url.searchParams.get('q') || '').toLowerCase();
      // Lightweight username index: listing full Account records loads
      // every hash/TOTP secret/photo just to return names. One-time
      // backfill, flag set last; signup maintains the index after that.
      if (!(await this.state.storage.get('meta:username-index-v1'))) {
        const all = await this.state.storage.list<Account>({ prefix: 'user:' });
        for (const a of all.values()) await this.state.storage.put(`username:${a.username.toLowerCase()}`, a.username);
        await this.state.storage.put('meta:username-index-v1', 1);
      }
      const idx = await this.state.storage.list<string>({ prefix: 'username:' });
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 500, 1), 500);
      const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
      const users = [...idx.values()]
        .filter((u) => !u.endsWith('_bot') && (!q || u.toLowerCase().includes(q)))
        .sort((a, b) => Number(b.toLowerCase() === q) - Number(a.toLowerCase() === q) || a.localeCompare(b))
        .slice(offset, offset + limit);
      return json({ users });
    }
    // Group registry: name, createdBy, members, internal roomCode.
    if (url.pathname === '/groups' && request.method === 'GET') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      return json({ groups: await this.listGroups(me.username, url.searchParams) });
    }
    if (url.pathname === '/groups' && request.method === 'POST') {
      const creator = await authUser();
      if (!creator) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { name?: unknown; visibility?: unknown; requestId?: unknown };
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      const createdBy = creator.username; // identity from token, never body
      if (!name) return json({ error: 'Group name required' }, 400);
      // Default stays public (owner decision pending); only an exact
      // 'private' opt-in makes an invite-only group.
      const visibility = b.visibility === 'private' ? 'private' as const : 'public' as const;
      const requestId = typeof b.requestId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.requestId) ? b.requestId : '';
      if (requestId) {
        const prior = await this.state.storage.get<{ kind: string; id: string }>(`idem:${createdBy.toLowerCase()}:${requestId}`);
        if (prior) {
          if (prior.kind !== 'group') return json({ error: 'Request id already used' }, 409);
          const existing = await this.state.storage.get<GroupRecord>(`group:${prior.id}`);
          if (existing) {
            // Repair any index a crash mid-create left missing.
            await this.state.storage.put(`roomidx:${existing.roomCode}`, { kind: 'group', id: existing.id });
            if (existing.inviteCode) await this.state.storage.put(`invite:${existing.inviteCode}`, existing.id);
            return json({ group: viewGroup(existing, createdBy), duplicate: true }, 200);
          }
        }
      }
      if (!this.creationLimiter.check(`create:${createdBy.toLowerCase()}`).allowed) {
        return json({ error: 'Too many groups/channels created. Try later.' }, 429);
      }
      // id, roomCode and inviteCode are independent CSPRNG values: knowing
      // the (discoverable) id reveals neither the room nor the invite.
      let group: GroupRecord | null = null;
      for (let attempt = 0; attempt < 5 && !group; attempt++) {
        const candidate: GroupRecord = { id: randomCode('G', 10), name, createdBy, members: [createdBy], admins: [createdBy], onlyAdminsPost: false, topics: [], inviteCode: randomCode('', 10), roomCode: randomCode('G', 11), createdAt: Date.now(), visibility };
        if (!(await this.state.storage.get(`group:${candidate.id}`)) &&
            !(await this.state.storage.get(`roomidx:${candidate.roomCode}`)) &&
            !(await this.state.storage.get(`invite:${candidate.inviteCode}`))) group = candidate;
      }
      if (!group) return json({ error: 'Could not allocate group. Retry.' }, 503);
      await this.state.storage.put(`group:${group.id}`, group);
      await this.state.storage.put(`roomidx:${group.roomCode}`, { kind: 'group', id: group.id, createdAt: Date.now() });
      await this.state.storage.put(`invite:${group.inviteCode}`, group.id);
      if (requestId) await this.state.storage.put(`idem:${createdBy.toLowerCase()}:${requestId}`, { kind: 'group', id: group.id, createdAt: Date.now() });
      return json({ group: viewGroup(group, createdBy) }, 201);
    }
    // Product model: public groups are discoverable and joinable by id
    // (client joins from the discovery list); the history/post/poll/WS
    // gate is membership via /room-access. Private groups (opt-in at
    // create, or admin toggle) are invite-only: not listed to
    // non-members, and joining needs the invite code.
    if (url.pathname === '/groups/join' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (parsedBody ?? await request.json().catch(() => ({}))) as { id?: unknown; inviteCode?: unknown };
      const id = typeof b.id === 'string' ? b.id : '';
      const username = me.username;
      if (id === 'TEAM12') return json({ group: { id: 'TEAM12', name: 'TEAM12', createdBy: 'Manager 12', members: username ? [username] : [], roomCode: 'TEAM12' } });
      const group = await this.state.storage.get<GroupRecord>(`group:${id}`);
      if (!group) return json({ error: 'Group not found' }, 404);
      if (isBanned(group, username)) return json({ error: 'You were removed from this group by an admin' }, 403);
      const alreadyMember = group.members.includes(username) || group.createdBy === username;
      if (group.visibility === 'private' && !alreadyMember) {
        const supplied = typeof b.inviteCode === 'string' ? b.inviteCode.toUpperCase() : '';
        if (!group.inviteCode || !timingSafeEqual(supplied, group.inviteCode)) {
          return json({ error: 'This group is private — an invite link is required' }, 403);
        }
      }
      if (username && !group.members.some((m) => m.toLowerCase() === username.toLowerCase())) {
        if (group.members.length >= 1000) return json({ error: 'This group is full (1000 members).' }, 400);
        group.members.push(username);
        await this.state.storage.put(`group:${id}`, group);
      }
      return json({ group: viewGroup(group, username) });
    }
    // Phase 5: group admins / permissions / topics / invite / members
    if (url.pathname === '/groups/manage' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (parsedBody ?? await request.json().catch(() => ({}))) as { id?: unknown; action?: unknown; target?: unknown; value?: unknown };
      const id = typeof b.id === 'string' ? b.id : '';
      const action = typeof b.action === 'string' ? b.action : '';
      const target = typeof b.target === 'string' ? b.target.trim() : '';
      const group = await this.state.storage.get<GroupRecord>(`group:${id}`);
      if (!group) return json({ error: 'Group not found' }, 404);
      group.admins = group.admins || [group.createdBy];
      group.topics = group.topics || [];
      group.banned = group.banned || [];
      let rotateOldCode: string | undefined;
      let evictUsername: string | undefined;
      const rotateInvite = async (): Promise<boolean> => {
        let fresh = '';
        for (let attempt = 0; attempt < 5 && !fresh; attempt++) {
          const candidate = randomCode('', 10);
          if (candidate !== group.inviteCode && !(await this.state.storage.get(`invite:${candidate}`))) fresh = candidate;
        }
        if (!fresh) return false;
        await this.state.storage.put(`invite:${fresh}`, id);
        rotateOldCode = group.inviteCode;
        group.inviteCode = fresh;
        return true;
      };
      // Canonicalize target to the stored spelling: members keep
      // signup case, so 'alice' must still remove/ban member 'Alice'
      // (and must not bypass the admin-target guard by case variant).
      const canonical = [...group.members, ...group.admins, group.createdBy]
        .find((u) => u.toLowerCase() === target.toLowerCase());
      const tgt = canonical || target;
      const isAdmin = group.admins.includes(me.username) || group.createdBy === me.username;
      const isMember = group.members.includes(me.username) || isAdmin;
      if (isBanned(group, me.username)) return json({ error: 'You were removed from this group by an admin' }, 403);
      if (action === 'leave') {
        // Telegram pattern: any member can leave; ownership passes to
        // the next admin/member, last one out deletes the group.
        if (!isMember) return json({ error: 'Members only' }, 403);
        group.members = group.members.filter((m) => m.toLowerCase() !== me.username.toLowerCase());
        group.admins = group.admins.filter((a) => a.toLowerCase() !== me.username.toLowerCase());
        if (group.members.length === 0) {
          await this.state.storage.delete(`group:${id}`);
          if (group.inviteCode) await this.state.storage.delete(`invite:${group.inviteCode}`);
          await this.state.storage.delete(`roomidx:${group.roomCode}`);
          return json({ group: viewGroup(group, me.username), left: true, deleted: true, evict: me.username });
        }
        if (group.createdBy.toLowerCase() === me.username.toLowerCase()) {
          group.createdBy = group.admins[0] || group.members[0];
          if (!group.admins.includes(group.createdBy)) group.admins.push(group.createdBy);
        }
        await this.state.storage.put(`group:${id}`, group);
        return json({ group: viewGroup(group, me.username), left: true, evict: me.username });
      }
      if (action === 'topic' && !isMember) return json({ error: 'Members only' }, 403);
      if (action === 'topic') {
        if (!target) return json({ error: 'Topic name required' }, 400);
        const topic = target.slice(0, 60);
        const existsTopic = group.topics.some((t) => t.toLowerCase() === topic.toLowerCase());
        if (!existsTopic && group.topics.length >= 50) return json({ error: 'Topic limit reached (50)' }, 400);
        if (!existsTopic) group.topics.push(topic);
      } else {
        if (!isAdmin) return json({ error: 'Admin only' }, 403);
        const targetIsAdmin = group.admins.includes(tgt) || group.createdBy === tgt;
        // Only the creator can demote/remove/ban another admin; nobody
        // can remove/ban the creator or themselves via manage.
        const guardAdminTarget = ['demote', 'remove', 'ban'].includes(action) && targetIsAdmin && group.createdBy !== me.username;
        if (guardAdminTarget) return json({ error: 'Only the group creator can do that to an admin' }, 403);
        if ((action === 'remove' || action === 'ban') && (tgt === group.createdBy || tgt === me.username)) {
          return json({ error: 'Cannot remove the creator or yourself' }, 400);
        }
        if (action === 'add') {
          // Adding by username is an invite: admin-only, like the link.
          if (!/^[A-Za-z0-9_]{3,24}$/.test(target)) return json({ error: 'Username required' }, 400);
          if (isBanned(group, tgt)) return json({ error: 'This user is banned from the group — unban first' }, 403);
          // Original signup case wins: adding 'abhishek' when the account
          // is 'Abhishek' must not create a second, case-variant member.
          const account = await this.state.storage.get<Account>(`user:${tgt.toLowerCase()}`);
          if (!account) return json({ error: 'User not found' }, 404);
          const memberName = account.username;
          if (!group.members.some((m) => m.toLowerCase() === memberName.toLowerCase())) {
            if (group.members.length >= 1000) return json({ error: 'This group is full (1000 members).' }, 400);
            group.members.push(memberName);
          }
        }
        else if (action === 'promote' && tgt) {
          if (isBanned(group, tgt)) return json({ error: 'This user is banned from the group — unban first' }, 403);
          const account = await this.state.storage.get<Account>(`user:${tgt.toLowerCase()}`);
          if (!account && !canonical) return json({ error: 'User not found' }, 404);
          const memberName = account?.username || tgt;
          if (!group.members.some((m) => m.toLowerCase() === memberName.toLowerCase()) && group.members.length >= 1000) return json({ error: 'This group is full (1000 members).' }, 400);
          if (!group.admins.some((a) => a.toLowerCase() === memberName.toLowerCase())) group.admins.push(memberName);
          if (!group.members.some((m) => m.toLowerCase() === memberName.toLowerCase())) group.members.push(memberName);
        }
        else if (action === 'demote' && tgt) group.admins = group.admins.filter((a) => a !== tgt);
        else if (action === 'remove' && tgt) {
          group.members = group.members.filter((m) => m !== tgt);
          group.admins = group.admins.filter((a) => a !== tgt);
          evictUsername = tgt;
        }
        else if (action === 'ban' && tgt) {
          if (!group.banned.includes(tgt.toLowerCase()) && group.banned.length >= 500) return json({ error: 'Ban list is full (500) — unban someone first' }, 400);
          group.members = group.members.filter((m) => m !== tgt);
          group.admins = group.admins.filter((a) => a !== tgt);
          if (!group.banned.includes(tgt.toLowerCase())) group.banned = [...group.banned, tgt.toLowerCase()];
          evictUsername = tgt;
        }
        else if (action === 'unban' && tgt) group.banned = group.banned.filter((u) => u !== tgt.toLowerCase());
        else if (action === 'permission') group.onlyAdminsPost = Boolean(b.value);
        else if (action === 'visibility') {
          const next = b.value ? 'private' as const : 'public' as const;
          // Going private: links shared while public must die, else
          // "private" is theatre. Rotate before saving the record.
          if (next === 'private' && group.visibility !== 'private' && group.inviteCode) {
            if (!(await rotateInvite())) return json({ error: 'Could not rotate invite. Retry.' }, 503);
          }
          group.visibility = next;
        }
        else if (action === 'rotate-invite') {
          // Removed members keep the old invite link; rotating kills it.
          // Write order is crash-safe: new index first, record second,
          // old index delete last (lookup guard makes a stale index dead).
          if (!(await rotateInvite())) return json({ error: 'Could not rotate invite. Retry.' }, 503);
        }
        else return json({ error: 'Unknown action' }, 400);
      }
      await this.state.storage.put(`group:${id}`, group);
      if (rotateOldCode) await this.state.storage.delete(`invite:${rotateOldCode}`);
      // evict: worker closes the removed/banned user's live socket.
      return json({ group: viewGroup(group, me.username), ...(evictUsername ? { evict: evictUsername } : {}) });
    }
    if (url.pathname === '/groups/invite' && request.method === 'GET') {
      const inviteViewer = await authUser();
      if (!inviteViewer) return json({ error: 'Login required' }, 401);
      const code = (url.searchParams.get('code') || '').toUpperCase();
      // Invite codes are 10 chars from the code charset; anything else
      // is a miss without touching storage (no scan amplification).
      if (!/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10}$/.test(code)) return json({ error: 'Invite not found' }, 404);
      const indexedId = await this.state.storage.get<string>(`invite:${code}`);
      let group = indexedId ? await this.state.storage.get<GroupRecord>(`group:${indexedId}`) : undefined;
      if (!group && !(await this.state.storage.get('meta:invite-index-v1'))) {
        // Legacy groups predate the invite index: one scan backfills
        // every group, flag set last; after that a miss is just a miss.
        const all = await this.state.storage.list<GroupRecord>({ prefix: 'group:' });
        for (const g of all.values()) if (g.inviteCode) await this.state.storage.put(`invite:${g.inviteCode}`, g.id);
        await this.state.storage.put('meta:invite-index-v1', 1);
        group = [...all.values()].find((g) => g.inviteCode === code);
      }
      if (!group || group.inviteCode !== code || isBanned(group, inviteViewer.username)) return json({ error: 'Invite not found' }, 404);
      // Invite lookup is pre-join: member/admin lists stay private.
      // roomCode is kept — the client needs it to open after joining.
      return json({ group: { ...group, members: [], admins: [], topics: [], inviteCode: undefined, banned: undefined, memberCount: group.members.length } });
    }
    // Phase 6: stories (24h) + bots
    if (url.pathname === '/stories' && request.method === 'GET') {
      if (!(await authUser())) return json({ error: 'Login required' }, 401);
      // Single story (photo fetched on open): photos live under
      // storyphoto:<id>, never in the list — the list used to return
      // up to 200 x 400KB data URIs (~80MB worst case) to every client.
      const wantId = url.searchParams.get('id') || '';
      if (wantId) {
        if (!/^story-[a-z0-9]{12}$/.test(wantId)) return json({ error: 'Story not found' }, 404);
        const st = await this.state.storage.get<{ id: string; username: string; text: string; photo?: string; hasPhoto?: boolean; createdAt: number }>(`story:${wantId}`);
        if (!st) return json({ error: 'Story not found' }, 404);
        if (Date.now() - st.createdAt >= 24 * 3600_000) {
          await this.state.storage.delete([`story:${wantId}`, `storyphoto:${wantId}`]);
          return json({ error: 'Story not found' }, 404);
        }
        const photo = st.photo || (await this.state.storage.get<string>(`storyphoto:${wantId}`));
        return json({ story: { id: st.id, username: st.username, text: st.text, photo, hasPhoto: Boolean(photo), createdAt: st.createdAt } });
      }
      const all = await this.state.storage.list<{ id: string; username: string; text: string; photo?: string; hasPhoto?: boolean; createdAt: number }>({ prefix: 'story:' });
      const stories = [];
      for (const [k, st] of all.entries()) {
        if (Date.now() - st.createdAt >= 24 * 3600_000) {
          await this.state.storage.delete([k, `storyphoto:${st.id}`]); // sweep: expired stories are deleted, not just hidden
        } else {
          stories.push({ id: st.id, username: st.username, text: st.text, hasPhoto: Boolean(st.hasPhoto || st.photo), createdAt: st.createdAt });
        }
      }
      stories.sort((a, b) => b.createdAt - a.createdAt);
      return json({ stories: stories.slice(0, 50) });
    }
    if (url.pathname === '/stories' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { text?: unknown; photo?: unknown };
      const text = typeof b.text === 'string' ? b.text.trim().slice(0, 200) : '';
      const photo = isSafeImageDataUri(b.photo, 400000) ? b.photo : undefined;
      if (!text && !photo) return json({ error: 'Story text or photo required' }, 400);
      if (!this.creationLimiter.check(`story:${me.username.toLowerCase()}`).allowed) {
        return json({ error: 'Too many stories. Try later.' }, 429);
      }
      const allStories = await this.state.storage.list<{ id: string; username?: string; createdAt: number }>({ prefix: 'story:' });
      let myLiveStories = 0;
      for (const [k, st] of allStories.entries()) {
        if (Date.now() - st.createdAt >= 24 * 3600_000) await this.state.storage.delete([k, `storyphoto:${st.id}`]);
        else if (st.username?.toLowerCase() === me.username.toLowerCase()) myLiveStories += 1;
      }
      // Live-count cap: rate limit alone allowed ~720 photo stories
      // (30/hr x 24h, ~400KB each) in the shared Auth DO per account.
      if (myLiveStories >= 20) return json({ error: 'Story limit reached (20 live) — wait for older stories to expire.' }, 429);
      const story = { id: `story-${randomCode('', 12).toLowerCase()}`, username: me.username, text, hasPhoto: Boolean(photo), createdAt: Date.now() };
      await this.state.storage.put(`story:${story.id}`, story);
      if (photo) await this.state.storage.put(`storyphoto:${story.id}`, photo);
      return json({ story: { ...story, photo } }, 201);
    }
    // Channel registry (Phase 2): name, owner, subscribers, internal roomCode.
    if (url.pathname === '/channels' && request.method === 'GET') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const all = await this.state.storage.list<{ id: string; name: string; owner: string; subscribers: string[]; roomCode: string; createdAt?: number }>({ prefix: 'channel:' });
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 500, 1), 500);
      const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
      const channels = [...all.values()]
        .filter((c) => !q || c.name.toLowerCase().includes(q))
        // Subscribed first: the 500 cap must never hide the user's own channels.
        .sort((a, b) => Number(b.subscribers.includes(me.username)) - Number(a.subscribers.includes(me.username)) || (a.createdAt || 0) - (b.createdAt || 0))
        .slice(offset, offset + limit)
        .map((c) => c.subscribers.includes(me.username)
          ? { ...c, subscriberCount: c.subscribers.length }
          : { ...c, subscribers: [], roomCode: '', subscriberCount: c.subscribers.length });
      return json({ channels });
    }
    if (url.pathname === '/channels' && request.method === 'POST') {
      const creator = await authUser();
      if (!creator) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { name?: unknown; requestId?: unknown };
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      const owner = creator.username; // identity from token, never body
      if (!name) return json({ error: 'Channel name required' }, 400);
      const requestId = typeof b.requestId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(b.requestId) ? b.requestId : '';
      if (requestId) {
        const prior = await this.state.storage.get<{ kind: string; id: string }>(`idem:${owner.toLowerCase()}:${requestId}`);
        if (prior) {
          if (prior.kind !== 'channel') return json({ error: 'Request id already used' }, 409);
          const existing = await this.state.storage.get<ChannelRecord>(`channel:${prior.id}`);
          if (existing) {
            await this.state.storage.put(`roomidx:${existing.roomCode}`, { kind: 'channel', id: existing.id });
            return json({ channel: existing, duplicate: true }, 200);
          }
        }
      }
      if (!this.creationLimiter.check(`create:${owner.toLowerCase()}`).allowed) {
        return json({ error: 'Too many groups/channels created. Try later.' }, 429);
      }
      let channel: ChannelRecord | null = null;
      for (let attempt = 0; attempt < 5 && !channel; attempt++) {
        const candidate: ChannelRecord = { id: randomCode('C', 10), name, owner, subscribers: [owner], roomCode: randomCode('C', 11), createdAt: Date.now() };
        if (!(await this.state.storage.get(`channel:${candidate.id}`)) &&
            !(await this.state.storage.get(`roomidx:${candidate.roomCode}`))) channel = candidate;
      }
      if (!channel) return json({ error: 'Could not allocate channel. Retry.' }, 503);
      await this.state.storage.put(`channel:${channel.id}`, channel);
      await this.state.storage.put(`roomidx:${channel.roomCode}`, { kind: 'channel', id: channel.id, createdAt: Date.now() });
      if (requestId) await this.state.storage.put(`idem:${owner.toLowerCase()}:${requestId}`, { kind: 'channel', id: channel.id, createdAt: Date.now() });
      return json({ channel }, 201);
    }
    if (url.pathname === '/channels/subscribe' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (parsedBody ?? await request.json().catch(() => ({}))) as { id?: unknown };
      const id = typeof b.id === 'string' ? b.id : '';
      const username = me.username;
      const channel = await this.state.storage.get<{ id: string; name: string; owner: string; subscribers: string[]; roomCode: string }>(`channel:${id}`);
      if (!channel) return json({ error: 'Channel not found' }, 404);
      if (username && !channel.subscribers.includes(username)) {
        if (channel.subscribers.length >= 5000) return json({ error: 'This channel is full (5000 subscribers).' }, 400);
        channel.subscribers.push(username);
        await this.state.storage.put(`channel:${id}`, channel);
      }
      return json({ channel });
    }
    // Optional email OTP login (public). The request answer never
    // reveals whether the email belongs to an account; the one plain
    // exception is the email service itself being unconfigured,
    // which says nothing about any account.
    if (url.pathname === '/auth/otp/request' && request.method === 'POST') {
      const b = (parsedBody ?? await request.json().catch(() => ({}))) as { email?: unknown };
      const email = normalizeEmail(b.email);
      if (!email) return json({ error: 'Enter a valid email address' }, 400);
      if (!this.env?.RESEND_API_KEY?.trim()) {
        return json({ error: 'Email service is not set up yet, so OTP login is unavailable. Use your username and password.' }, 503);
      }
      const owner = await this.state.storage.get<string>(`emailidx:${email}`);
      if (owner) {
        const account = await this.state.storage.get<Account>(`user:${owner}`);
        if (account && account.email === email) await this.issueOtp(email, 'login');
      }
      return json({ ok: true, message: 'If an account uses this email, a login code is on its way.' });
    }
    if (url.pathname === '/auth/otp/verify' && request.method === 'POST') {
      const b = (parsedBody ?? await request.json().catch(() => ({}))) as { email?: unknown; otp?: unknown; code?: unknown };
      const email = normalizeEmail(b.email);
      const otp = typeof b.otp === 'string' ? b.otp.trim() : '';
      const invalid = () => json({ error: 'Invalid or expired code' }, 401);
      if (!email || !/^\d{6}$/.test(otp)) return invalid();
      const checkedHash = await this.checkOtp(email, 'login', otp);
      if (!checkedHash) return invalid();
      const owner = await this.state.storage.get<string>(`emailidx:${email}`);
      const account = owner ? await this.state.storage.get<Account>(`user:${owner}`) : undefined;
      if (!account || account.email !== email) {
        await this.consumeOtp(email, 'login', checkedHash);
        return invalid();
      }
      const failKey = `loginfail:${account.username.toLowerCase()}`;
      const fail = await this.state.storage.get<LoginFail>(failKey);
      if (fail && fail.lockedUntil > Date.now()) {
        const wait = Math.ceil((fail.lockedUntil - Date.now()) / 1000);
        return json({ error: `Too many failed attempts. Try again in ${wait}s.` }, 429, { 'Retry-After': String(wait) });
      }
      if (account.totpEnabled && account.totpSecret) {
        // 2FA applies to OTP login exactly like password login. The
        // email code is consumed only once both factors pass; a
        // wrong second factor spends one of the code's tries.
        const code = typeof b.code === 'string' ? b.code.trim() : '';
        if (!code) return json({ need2fa: true, error: 'Enter 2FA code' }, 401);
        let factorOk = false;
        if (/^\d{6}$/.test(code)) {
          const counter = await totpValid(account.totpSecret, code);
          if (counter !== null && counter > (account.lastTotpCounter ?? -1)) {
            account.lastTotpCounter = counter;
            factorOk = true;
          }
        } else {
          factorOk = await consumeRecoveryCode(account, code);
        }
        if (!factorOk) {
          await this.spendOtpTry(email, 'login', checkedHash);
          return json({ need2fa: true, error: 'Wrong 2FA or recovery code' }, 401);
        }
        await this.state.storage.put(`user:${account.username.toLowerCase()}`, account);
      }
      // Single-use claim on the exact checked code: if a newer code
      // was issued meanwhile (different hash) it stays alive and this
      // stale login is refused; a parallel verify of the same code
      // loses here instead of minting a second session.
      if (!(await this.consumeOtp(email, 'login', checkedHash))) return invalid();
      await this.state.storage.delete(failKey);
      return this.sessionResponse(account.username, 200);
    }
    // /login and /signup arrive here (inside the write queue) with the
    // expensive PBKDF2 already done outside it; everything below is
    // the commit phase on fresh re-reads.
    if (!pre) {
      const body = (await request.json().catch(() => ({}))) as { username?: unknown; password?: unknown };
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) return json({ error: 'Username 3-24 letters, numbers or _' }, 400);
      if (!password) return json({ error: 'Password required' }, 400);
      return json({ error: 'Not found' }, 404);
    }
    const { username, password } = pre;
    const key = `user:${username.toLowerCase()}`;

    if (url.pathname === '/signup') {
      const existing = await this.state.storage.get<Account>(key);
      if (existing) return json({ error: 'Username already taken' }, 409);
      if (pre.email && (await this.state.storage.get<string>(`emailidx:${pre.email}`))) {
        return json({ error: 'That email is already used by another account' }, 409);
      }
      const account: Account = { username, salt: pre.signupSalt!, hash: pre.signupHash!, iterations: PBKDF2_ITERATIONS, createdAt: Date.now(),
        ...(pre.email ? { pendingEmail: pre.email } : {}) };
      await this.state.storage.put(key, account);
      await this.state.storage.put(`username:${username.toLowerCase()}`, username);
      // Clear any shadow fail counter so a pre-locked future username
      // cannot DoS the brand-new account's first login.
      await this.state.storage.delete(`loginfail:${username.toLowerCase()}`);
      if (pre.email) {
        // Optional email starts unverified: send the verification
        // code if the email service is set up, and say plainly in
        // the response whether it went. Login by password is
        // unaffected either way; Settings can resend/confirm later.
        const issued = await this.issueOtp(pre.email, 'verify', username);
        return this.sessionResponse(username, 201, {
          emailPending: pre.email,
          emailVerificationSent: issued === 'sent',
        });
      }
      return this.sessionResponse(username, 201);
    }
    if (url.pathname === '/login') {
      const failKey = `loginfail:${username.toLowerCase()}`;
      const now = Date.now();
      // Fresh counter inside the queue: parallel guesses each hashed
      // outside, but only attempts that reach here in order spend
      // budget — the lock check below caps definitive answers at the
      // threshold no matter how many hashes ran concurrently.
      let fail = await this.state.storage.get<LoginFail>(failKey);
      if (fail && fail.lockedUntil <= now && now - fail.lastFailAt > LOGIN_FAIL_DECAY_MS) {
        await this.state.storage.delete(failKey);
        fail = undefined;
      }
      if (fail && fail.lockedUntil > now) {
        // Locked: 429 without counting, even for the correct password
        // (answering would be an oracle and a backoff bypass).
        const wait = Math.ceil((fail.lockedUntil - now) / 1000);
        return json({ error: `Too many failed attempts. Try again in ${wait}s.` }, 429, { 'Retry-After': String(wait) });
      }
      const recordFail = async (): Promise<number> => {
        const fails = (fail?.fails || 0) + 1;
        const lockSec = loginLockSeconds(fails);
        fail = { fails, lockedUntil: lockSec ? Date.now() + lockSec * 1000 : 0, lastFailAt: Date.now() };
        await this.state.storage.put(failKey, fail);
        return lockSec;
      };
      const account = await this.state.storage.get<Account>(key);
      let candidate = pre.candidate!;
      if (account && (account.salt !== pre.snapshotSalt || account.hash !== pre.snapshotHash)) {
        // Password changed between snapshot and commit (rare): the
        // precomputed candidate proves nothing against the new hash,
        // so re-verify here rather than fail a correct password.
        const iterations = Math.min(account.iterations ?? PBKDF2_ITERATIONS, PBKDF2_ITERATIONS);
        candidate = await hashPassword(password, account.salt, iterations);
      }
      if (!account || !timingSafeEqual(candidate, account.hash)) {
        const lockSec = await recordFail();
        if (lockSec) return json({ error: `Too many failed attempts. Try again in ${lockSec}s.` }, 429, { 'Retry-After': String(lockSec) });
        return json({ error: 'Wrong username or password' }, 401);
      }
      if (account.totpEnabled && account.totpSecret) {
        const code = typeof pre.code === 'string' ? pre.code.trim() : '';
        if (!code) return json({ need2fa: true, error: 'Enter 2FA code' }, 401);
        // 6 digits = TOTP; anything else is tried as a recovery code
        // (single-use, same guessing budget, no oracle in the error).
        let factorOk = false;
        if (/^\d{6}$/.test(code)) {
          const counter = await totpValid(account.totpSecret, code);
          if (counter !== null && counter > (account.lastTotpCounter ?? -1)) {
            account.lastTotpCounter = counter;
            factorOk = true;
          }
        } else {
          factorOk = await consumeRecoveryCode(account, code);
        }
        if (!factorOk) {
          // Wrong code spends from the same guessing budget as a wrong
          // password; the no-code prompt above spends nothing.
          const lockSec = await recordFail();
          if (lockSec) return json({ need2fa: true, error: `Too many failed attempts. Try again in ${lockSec}s.` }, 429, { 'Retry-After': String(lockSec) });
          return json({ need2fa: true, error: 'Wrong 2FA or recovery code' }, 401);
        }
        await this.state.storage.put(key, account);
      }
      if (pre.upgradeSalt && pre.upgradeHash && account.hash === pre.snapshotHash) {
        account.salt = pre.upgradeSalt;
        account.hash = pre.upgradeHash;
        account.iterations = PBKDF2_ITERATIONS;
        await this.state.storage.put(key, account);
      }
      await this.state.storage.delete(failKey);
      return this.sessionResponse(account.username, 200);
    }
    return json({ error: 'Not found' }, 404);
  }

  private async listGroups(username: string, params?: URLSearchParams) {
    const all = await this.state.storage.list<GroupRecord>({ prefix: 'group:' });
    const q = (params?.get('q') || '').toLowerCase();
    const limit = Math.min(Math.max(Number(params?.get('limit')) || 500, 1), 500);
    const offset = Math.max(Number(params?.get('offset')) || 0, 0);
    const joined = (g: GroupRecord) => (g.members || []).includes(username) || g.createdBy === username;
    return [...all.values()]
      // Private groups are invisible to non-members (not even the name).
      .filter((g) => !isBanned(g, username) && (g.visibility !== 'private' || joined(g)) && (!q || g.name.toLowerCase().includes(q)))
      // Joined first: the 500 cap must never hide the user's own chats.
      .sort((a, b) => Number(joined(b)) - Number(joined(a)) || (a.createdAt || 0) - (b.createdAt || 0))
      .slice(offset, offset + limit)
      .map((g) => viewGroup(g, username));
  }

  /** Issue + send one OTP. Rate limits are per email across purposes.
   *  A failed send deletes the code (it can never be used) but keeps
   *  the rate record, so retry spam stays bounded.
   *  v1.2.42: issuance is serialized per email HERE, whatever queue the
   *  caller ran on (signup queues per new username, /email/request per
   *  account, only /auth/otp/request per email) — parallel signups
   *  naming one victim email used to race the otprate read-modify-write
   *  and send many codes, undercounting the daily cap too. The queue
   *  key is otp-issue:, NOT otp: — /auth/otp/request already holds
   *  otp:<email> while calling this, so reusing it would self-deadlock. */
  private issueOtp(email: string, purpose: OtpPurpose, username?: string):
    Promise<'sent' | 'rate-limited' | 'not-configured' | 'send-failed'> {
    return this.enqueue(`otp-issue:${email}`, () => this.issueOtpLocked(email, purpose, username));
  }

  private async issueOtpLocked(email: string, purpose: OtpPurpose, username?: string):
    Promise<'sent' | 'rate-limited' | 'not-configured' | 'send-failed'> {
    if (!this.env?.RESEND_API_KEY?.trim()) return 'not-configured';
    const rateKey = `otprate:${email}`;
    const rate = await this.state.storage.get<OtpRateRecord>(rateKey);
    if (!otpSendAllowed(rate)) return 'rate-limited';
    const code = generateOtpCode();
    const record: OtpRecord = {
      hash: await otpCodeHash(purpose, email, code),
      expiresAt: Date.now() + OTP_TTL_MS,
      tries: 0,
      ...(username ? { username } : {}),
    };
    // Store under the same per-code lock consume/spend use, so a
    // claim of the previous code can never delete this fresh record
    // between its re-read and delete.
    await this.enqueue(`otp-code:${purpose}:${email}`, async () => {
      await this.state.storage.put(`otp:${purpose}:${email}`, record);
    });
    await this.state.storage.put(rateKey, nextOtpRate(rate));
    const sent = await sendOtpEmail(this.env, email, code, purpose);
    if (!sent.ok) {
      await this.consumeOtp(email, purpose, record.hash);
      return sent.reason;
    }
    return 'sent';
  }

  /** Check a code without consuming it on success (the caller
   *  consumes after any second factor passes). Returns the checked
   *  record's hash so the caller can claim/spend THAT code only:
   *  issuance runs on a different queue than verify/confirm, so a
   *  re-issued code can land between check and consume — an
   *  unconditional delete/spend would kill or burn tries on the
   *  fresh code the user just received. Wrong codes spend tries;
   *  at the cap the code is destroyed. Expired = destroyed. */
  private async checkOtp(email: string, purpose: OtpPurpose, code: string, username?: string): Promise<string | null> {
    const key = `otp:${purpose}:${email}`;
    const record = await this.state.storage.get<OtpRecord>(key);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) { await this.consumeOtp(email, purpose, record.hash); return null; }
    if (username && record.username !== username) return null;
    const candidate = await otpCodeHash(purpose, email, code);
    if (timingSafeEqual(candidate, record.hash)) return record.hash;
    await this.spendOtpTry(email, purpose, record.hash);
    return null;
  }

  /** Delete the stored code only if it is still the checked one.
   *  Serialized per code (issuance stores under the same lock), so
   *  the re-read + delete is atomic against re-issue and against a
   *  parallel claim of the same code. */
  private consumeOtp(email: string, purpose: OtpPurpose, expectedHash: string): Promise<boolean> {
    return this.enqueue(`otp-code:${purpose}:${email}`, async () => {
      const key = `otp:${purpose}:${email}`;
      const record = await this.state.storage.get<OtpRecord>(key);
      if (!record || !timingSafeEqual(record.hash, expectedHash)) return false;
      await this.state.storage.delete(key);
      return true;
    });
  }

  private spendOtpTry(email: string, purpose: OtpPurpose, expectedHash: string): Promise<void> {
    return this.enqueue(`otp-code:${purpose}:${email}`, async () => {
      const key = `otp:${purpose}:${email}`;
      const record = await this.state.storage.get<OtpRecord>(key);
      if (!record || !timingSafeEqual(record.hash, expectedHash)) return;
      record.tries += 1;
      if (record.tries >= OTP_MAX_TRIES) await this.state.storage.delete(key);
      else await this.state.storage.put(key, record);
    });
  }

  /** Webhook delivery alarm (v1.2.62): the Auth DO alarm exists only
   *  for bot webhook retries; first attempts are armed for "now" by
   *  enqueueBotEvent, so delivery lands within seconds. */
  async alarm(): Promise<void> {
    await processDueWebhooks(this.state.storage, this.env?.WEBHOOK_FETCH ?? fetch);
  }

  private async roomRecord(roomCode: string): Promise<
    { kind: 'group'; group: GroupRecord } | { kind: 'channel'; channel: ChannelRecord } | null> {
    const idx = await this.state.storage.get<{ kind: 'group' | 'channel'; id: string }>(`roomidx:${roomCode}`);
    const group = idx?.kind === 'group'
      ? await this.state.storage.get<GroupRecord>(`group:${idx.id}`)
      : await this.state.storage.get<GroupRecord>(`group:${roomCode}`);
    if (group && group.roomCode === roomCode) return { kind: 'group', group };
    const channel = idx?.kind === 'channel'
      ? await this.state.storage.get<ChannelRecord>(`channel:${idx.id}`)
      : await this.state.storage.get<ChannelRecord>(`channel:${roomCode}`);
    if (channel && channel.roomCode === roomCode) return { kind: 'channel', channel };
    return null;
  }

  /** May this bot's owner still receive events from this room?
   *  Group/channel membership is re-checked live; personal/Saved/
   *  ad-hoc rooms have no registry record, so the owner's approved
   *  scope (exact room code) is the authority there. */
  private async botMayReceive(bot: BotRecord, roomCode: string): Promise<boolean> {
    const rec = await this.roomRecord(roomCode);
    if (!rec) return true;
    if (rec.kind === 'group') {
      const g = rec.group;
      return !isBanned(g, bot.owner) &&
        (g.members.includes(bot.owner) || g.createdBy === bot.owner || (g.admins || []).includes(bot.owner));
    }
    return rec.channel.subscribers.includes(bot.owner) || rec.channel.owner === bot.owner;
  }

  private parseBotConversations(raw: unknown): { ok: true; conversations: string[] } | { ok: false; error: string } {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BOT_CONVERSATIONS) {
      return { ok: false, error: `conversations must list 1-${MAX_BOT_CONVERSATIONS} conversation ids` };
    }
    const conversations: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') return { ok: false, error: 'conversation ids must be strings' };
      const code = normalizeRoomCode(item);
      if (!isValidRoomCode(code)) return { ok: false, error: `Invalid conversation id: ${item.slice(0, 24)}` };
      if (!conversations.includes(code)) conversations.push(code);
    }
    return { ok: true, conversations };
  }

  private async handleBotRoutes(
    request: Request, url: URL, authUser: () => Promise<Account | null>,
    authSession?: () => Promise<{ me: Account; sessionKey: string; sessionCreatedAt: number } | null>,
    verifyPassword?: (me: Account, supplied: unknown) => Promise<boolean>,
  ): Promise<Response | null> {
    const storage = this.state.storage;
    const path = url.pathname;

    // --- Internal: token verify (worker only, read-only) ---
    if (path === '/bot-verify' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { token?: unknown };
      const token = typeof b.token === 'string' ? b.token : '';
      if (!/^vcbot_[A-Za-z0-9_-]{20,80}$/.test(token)) return json({ error: 'Invalid bot token' }, 401);
      const botId = await storage.get<string>(`botidx:${await botTokenHash(token)}`);
      const bot = botId ? await storage.get<BotRecord>(`bot:${botId}`) : undefined;
      if (!bot || bot.revokedAt) return json({ error: 'Invalid bot token' }, 401);
      const owner = await storage.get<Account>(`user:${bot.owner.toLowerCase()}`);
      if (!owner) return json({ error: 'Invalid bot token' }, 401);
      return json({ bot: { id: bot.id, owner: bot.owner, name: bot.name, conversations: bot.conversations } });
    }
    // --- Internal: audit append (worker only) ---
    if (path === '/bot-audit' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const botId = typeof b.botId === 'string' ? b.botId : '';
      if (!botId || !(await storage.get(`bot:${botId}`))) return json({ error: 'Unknown bot' }, 404);
      await appendBotAudit(storage, {
        at: Date.now(), botId,
        action: typeof b.action === 'string' ? b.action.slice(0, 60) : 'api',
        conversationId: typeof b.conversationId === 'string' ? b.conversationId.slice(0, 16) : undefined,
        status: typeof b.status === 'number' ? b.status : 0,
        detail: typeof b.detail === 'string' ? b.detail.slice(0, 120) : undefined,
      });
      return json({ ok: true });
    }
    // --- Internal: idempotency claim/complete/release (worker only) ---
    if (path === '/bot-idem' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const botId = typeof b.botId === 'string' ? b.botId : '';
      const scope = typeof b.scope === 'string' ? b.scope.slice(0, 120) : '';
      const key = typeof b.key === 'string' ? b.key : '';
      const fingerprint = typeof b.fingerprint === 'string' ? b.fingerprint : '';
      if (!botId || !scope || key.length < 8 || key.length > 200 || !/^[0-9a-f]{64}$/.test(fingerprint)) {
        return json({ error: 'Invalid idempotency request' }, 400);
      }
      const storageKey = await idempotencyKey(botId, scope, key);
      if (b.op === 'claim') {
        const result = await claimIdempotency(storage, storageKey, fingerprint);
        if (result.outcome === 'replay') {
          return json({ outcome: 'replay', httpStatus: result.record.httpStatus ?? 200, response: result.record.response });
        }
        return json({ outcome: result.outcome });
      }
      if (b.op === 'complete') {
        await completeIdempotency(storage, storageKey, fingerprint,
          typeof b.httpStatus === 'number' ? b.httpStatus : 200, b.response ?? null);
        return json({ ok: true });
      }
      if (b.op === 'release') {
        const existing = await storage.get<{ status?: string; fingerprint?: string }>(storageKey);
        if (existing?.status === 'pending' && existing.fingerprint === fingerprint) {
          await storage.delete(storageKey);
        }
        return json({ ok: true });
      }
      return json({ error: 'Unknown op' }, 400);
    }
    // --- Internal: room event fan-out to webhooks (room DO only) ---
    if (path === '/bot-event' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const roomCode = typeof b.roomCode === 'string' ? normalizeRoomCode(b.roomCode) : '';
      const type = typeof b.type === 'string' ? b.type : '';
      if (!isValidRoomCode(roomCode) || !(BOT_EVENT_TYPES as readonly string[]).includes(type)) {
        return json({ error: 'Invalid event' }, 400);
      }
      const data = (b.data && typeof b.data === 'object' && !Array.isArray(b.data))
        ? b.data as Record<string, unknown> : {};
      if (JSON.stringify(data).length > 16384) return json({ error: 'Event too large' }, 413);
      // Membership verdicts are resolved before enqueue (async),
      // then passed as a sync predicate.
      const bots = await storage.list<BotRecord>({ prefix: 'bot:' });
      const allowed = new Set<string>();
      for (const bot of bots.values()) {
        if (bot && !bot.revokedAt && bot.conversations.includes(roomCode) &&
            await this.botMayReceive(bot, roomCode)) allowed.add(bot.id);
      }
      const queued = await enqueueBotEvent(storage, {
        roomCode, type: type as BotEventType, data,
        dedupeKey: typeof b.dedupeKey === 'string' ? b.dedupeKey.slice(0, 200) : undefined,
      }, (bot) => allowed.has(bot.id));
      return json({ ok: true, queued });
    }
    // --- Internal: resolved conversation list for one bot ---
    if (path === '/bot-conversations' && request.method === 'GET') {
      const botId = url.searchParams.get('botId') || '';
      const bot = botId ? await storage.get<BotRecord>(`bot:${botId}`) : undefined;
      if (!bot || bot.revokedAt) return json({ error: 'Unknown bot' }, 404);
      // Personal chats carry the peer's @username as the name (from
      // the owner's registry), so an agent choosing between several
      // approved chats sees who each id is, not just a code.
      const personalNames = new Map<string, string>();
      if (bot.conversations.some((c) => /^P[0-9A-F]{11}$/.test(c))) {
        const owner = bot.owner.toLowerCase();
        const rows = await storage.list<{ peer?: unknown }>({ prefix: `personal:${owner}:`, limit: 500 });
        for (const row of rows.values()) {
          if (typeof row?.peer !== 'string' || !/^[A-Za-z0-9_]{3,24}$/.test(row.peer)) continue;
          const pair = [owner, row.peer.toLowerCase()].sort().join(':');
          const code = `P${(await sha256Hex(`personal:${pair}`)).slice(0, 11).toUpperCase()}`;
          personalNames.set(code, `@${row.peer}`);
        }
      }
      const conversations = [];
      for (const code of bot.conversations) {
        const rec = await this.roomRecord(code);
        if (rec?.kind === 'group') conversations.push({ id: code, kind: 'group', name: rec.group.name });
        else if (rec?.kind === 'channel') conversations.push({ id: code, kind: 'channel', name: rec.channel.name });
        else if (/^S[0-9A-F]{11}$/.test(code)) conversations.push({ id: code, kind: 'saved', name: 'Saved Messages' });
        else if (/^P[0-9A-F]{11}$/.test(code)) conversations.push({ id: code, kind: 'personal', name: personalNames.get(code) ?? null });
        else conversations.push({ id: code, kind: 'room', name: null });
      }
      return json({ conversations });
    }

    // --- OAuth provider internals (v1.2.84, worker/oauth.ts) ---
    // Dynamic client registration. Redirect URIs are stored exact
    // and matched byte-for-byte at authorize time (the allowlist);
    // https only (http only for localhost dev), no fragment, no
    // credentials in the URI. Client secret hash-only, shown once.
    if (path === '/oauth-register' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const clientName = typeof b.client_name === 'string' ? b.client_name.trim().slice(0, 80) : '';
      if (!clientName) return json({ error: 'invalid_client_metadata', error_description: 'client_name required' }, 400);
      const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
      if (!uris.length || uris.length > 5) {
        return json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must list 1-5 URIs' }, 400);
      }
      const redirectUris: string[] = [];
      for (const item of uris) {
        if (typeof item !== 'string' || item.length > 500) {
          return json({ error: 'invalid_redirect_uri', error_description: 'Bad redirect URI' }, 400);
        }
        let u: URL;
        try { u = new URL(item); } catch {
          return json({ error: 'invalid_redirect_uri', error_description: 'redirect_uri is not a valid URL' }, 400);
        }
        const localDev = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
        if ((u.protocol !== 'https:' && !localDev) || u.hash || u.username || u.password) {
          return json({ error: 'invalid_redirect_uri', error_description: 'redirect_uri must be https (http only for localhost), without fragment or credentials' }, 400);
        }
        if (!redirectUris.includes(item)) redirectUris.push(item);
      }
      const method = typeof b.token_endpoint_auth_method === 'string'
        ? b.token_endpoint_auth_method : 'none';
      if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
        return json({ error: 'invalid_client_metadata', error_description: 'Unsupported token_endpoint_auth_method' }, 400);
      }
      const clients = await storage.list<{ createdAt?: number }>({ prefix: 'oauthclient:' });
      if (clients.size >= 200) {
        // Registration is unauthenticated, so a hard cap is a
        // permanent DoS: 200 junk clients would block every real
        // connect forever. A client record is only needed while a
        // connect flow is in flight (the issued bot token stands
        // alone), so evict the oldest records to make room — an
        // evicted in-flight flow just re-registers.
        const oldest = [...clients.entries()]
          .sort((a, b) => (a[1]?.createdAt || 0) - (b[1]?.createdAt || 0))
          .slice(0, clients.size - 199);
        for (const [key] of oldest) await storage.delete(key);
      }
      const clientId = `vcclient_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const secret = method === 'none' ? null : generateWebhookSecret().replace('vcwhsec_', 'vcsecret_');
      await storage.put(`oauthclient:${clientId}`, {
        clientId, clientName, redirectUris, tokenEndpointAuthMethod: method,
        secretHash: secret ? await sha256Hex(`voidchat-oauth-secret:${secret}`) : null,
        createdAt: Date.now(),
      });
      return json({
        client_id: clientId, client_name: clientName, redirect_uris: redirectUris,
        grant_types: ['authorization_code'], response_types: ['code'],
        token_endpoint_auth_method: method,
        ...(secret ? { client_secret: secret } : {}),
      }, 201);
    }
    if (path === '/oauth-client' && request.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const client = id ? await storage.get<Record<string, unknown>>(`oauthclient:${id}`) : undefined;
      if (!client) return json({ error: 'Unknown client' }, 404);
      return json({ client: {
        clientId: client.clientId, clientName: client.clientName,
        redirectUris: client.redirectUris,
        tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      } });
    }
    // Chat options for the consent page: only chats the owner is in
    // right now (personal registry, joined groups, subscribed
    // channels, Saved Messages). Internal only — the worker calls
    // this after verifying the session, it is never routed publicly.
    if (path === '/oauth-chats' && request.method === 'GET') {
      const username = (url.searchParams.get('username') || '').toLowerCase();
      const me = username ? await storage.get<Account>(`user:${username}`) : undefined;
      if (!me) return json({ error: 'Unknown user' }, 404);
      const chats: Array<{ id: string; label: string; kind: string }> = [];
      const roomCodeFor = async (prefix: string, seed: string) =>
        `${prefix}${(await sha256Hex(seed)).slice(0, 11).toUpperCase()}`;
      chats.push({ id: await roomCodeFor('S', `saved:${username}`), label: 'Saved Messages', kind: 'saved' });
      const personal = await storage.list<{ peer?: unknown }>({ prefix: `personal:${username}:`, limit: 100 });
      for (const row of personal.values()) {
        if (typeof row?.peer !== 'string' || !/^[A-Za-z0-9_]{3,24}$/.test(row.peer)) continue;
        const pair = [username, row.peer.toLowerCase()].sort().join(':');
        chats.push({ id: await roomCodeFor('P', `personal:${pair}`), label: `@${row.peer}`, kind: 'personal' });
      }
      const groups = await storage.list<GroupRecord>({ prefix: 'group:' });
      for (const g of groups.values()) {
        if (g && g.roomCode && !isBanned(g, me.username)
          && (g.members.includes(me.username) || g.createdBy === me.username)) {
          chats.push({ id: g.roomCode, label: g.name, kind: 'group' });
        }
      }
      const channels = await storage.list<ChannelRecord>({ prefix: 'channel:' });
      for (const c of channels.values()) {
        if (c && c.roomCode && (c.subscribers.includes(me.username) || c.owner === me.username)) {
          chats.push({ id: c.roomCode, label: c.name, kind: 'channel' });
        }
      }
      return json({ chats: chats.slice(0, 100) });
    }
    // One-time authorization code: hash-stored, 5-minute expiry,
    // bound to owner + client + redirect + PKCE challenge + the exact
    // conversations approved on the consent page.
    if (path === '/oauth-code-create' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const ownerName = typeof b.owner === 'string' ? b.owner : '';
      const owner = ownerName ? await storage.get<Account>(`user:${ownerName.toLowerCase()}`) : undefined;
      if (!owner) return json({ error: 'Unknown user' }, 404);
      const conv = this.parseBotConversations(b.conversations);
      if (!conv.ok) return json({ error: conv.error }, 400);
      // Re-auth parity with Settings bot creation (v1.2.82): on a
      // session older than a day the consent page must re-prove the
      // password, so a long-lived stolen session cannot mint a bot
      // token through OAuth either. The worker computes
      // reauthRequired from the verified session age; the password
      // itself is checked here against the account hash.
      if (b.reauthRequired === true
        && !(verifyPassword && await verifyPassword(owner, b.password))) {
        return json({ error: 'Re-auth required: enter your password to continue' }, 401);
      }
      // Expired codes nobody exchanged would otherwise pile up.
      const stale = await storage.list<{ expiresAt?: number }>({ prefix: 'oauthcode:' });
      for (const [key, rec] of stale.entries()) {
        if (!rec?.expiresAt || Date.now() > rec.expiresAt) await storage.delete(key);
      }
      const code = `vccode_${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      await storage.put(`oauthcode:${await sha256Hex(`voidchat-oauth-code:${code}`)}`, {
        owner: owner.username,
        clientId: typeof b.clientId === 'string' ? b.clientId : '',
        redirectUri: typeof b.redirectUri === 'string' ? b.redirectUri : '',
        codeChallenge: typeof b.codeChallenge === 'string' ? b.codeChallenge : '',
        conversations: conv.conversations,
        botName: typeof b.botName === 'string' ? b.botName.trim().slice(0, 60) : 'Connected bot',
        scope: typeof b.scope === 'string' ? b.scope : 'voidchat.bot',
        expiresAt: Date.now() + 5 * 60_000,
      });
      return json({ code });
    }
    // Code -> scoped bot token. The code record is deleted on the
    // first exchange attempt whatever the outcome (replay and
    // verifier brute-force both die with it); this handler runs on
    // the global write queue, so two parallel exchanges cannot both
    // read the record. The bot created here is an ordinary bot:
    // Settings list/rotate/revoke/audit all apply unchanged.
    if (path === '/oauth-token-exchange' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const code = typeof b.code === 'string' ? b.code : '';
      const invalid = (desc: string) => json({ error: 'invalid_grant', error_description: desc }, 400);
      if (!/^vccode_[A-Za-z0-9]{20,80}$/.test(code)) return invalid('Unknown or expired code');
      const key = `oauthcode:${await sha256Hex(`voidchat-oauth-code:${code}`)}`;
      const record = await storage.get<{
        owner: string; clientId: string; redirectUri: string; codeChallenge: string;
        conversations: string[]; botName: string; scope: string; expiresAt: number;
      }>(key);
      await storage.delete(key); // one-time, consumed now
      if (!record) return invalid('Unknown or expired code');
      if (Date.now() > record.expiresAt) return invalid('Code expired; start the connect flow again');
      const clientId = typeof b.clientId === 'string' ? b.clientId : '';
      if (!clientId || clientId !== record.clientId) return invalid('client_id does not match the code');
      const client = await storage.get<{ secretHash: string | null; tokenEndpointAuthMethod: string }>(
        `oauthclient:${clientId}`);
      if (!client) return invalid('Unknown client');
      if (client.secretHash) {
        const supplied = typeof b.clientSecret === 'string' ? b.clientSecret : '';
        const suppliedHash = supplied ? await sha256Hex(`voidchat-oauth-secret:${supplied}`) : '';
        if (!suppliedHash || !timingSafeEqualStr(suppliedHash, client.secretHash)) {
          return json({ error: 'invalid_client', error_description: 'Bad client secret' }, 401);
        }
      }
      if (typeof b.redirectUri !== 'string' || b.redirectUri !== record.redirectUri) {
        return invalid('redirect_uri does not match the code');
      }
      const verifier = typeof b.codeVerifier === 'string' ? b.codeVerifier : '';
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return invalid('code_verifier required (PKCE)');
      const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      if (!timingSafeEqualStr(challenge, record.codeChallenge)) return invalid('PKCE verification failed');
      const owner = await storage.get<Account>(`user:${record.owner.toLowerCase()}`);
      if (!owner) return invalid('Account no longer exists');
      const bots = await storage.list<BotRecord>({ prefix: 'bot:' });
      const mineActive = [...bots.values()]
        .filter((bot) => bot && !bot.revokedAt && bot.owner.toLowerCase() === owner.username.toLowerCase());
      if (mineActive.length >= MAX_BOTS_PER_OWNER) {
        return json({ error: 'invalid_grant', error_description: `At most ${MAX_BOTS_PER_OWNER} active bots per account; revoke one in Settings → Bots / API` }, 429);
      }
      const token = generateBotToken();
      const bot: BotRecord = {
        id: `bot_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
        owner: owner.username, name: record.botName || 'Connected bot',
        tokenHash: await botTokenHash(token), tokenPrefix: token.slice(0, 12),
        conversations: record.conversations, webhookUrl: null, webhookSecret: null,
        events: null, createdAt: Date.now(), revokedAt: null,
      };
      await storage.put(`bot:${bot.id}`, bot);
      await storage.put(`botidx:${bot.tokenHash}`, bot.id);
      await appendBotAudit(storage, { at: Date.now(), botId: bot.id, action: 'bot.created', status: 201, detail: 'oauth' });
      await appendBotAudit(storage, { at: Date.now(), botId: bot.id, action: 'oauth.connected', status: 200, detail: clientId.slice(0, 40) });
      return json({
        access_token: token, token_type: 'Bearer', scope: record.scope,
        bot_id: bot.id, owner: owner.username,
      });
    }

    // --- Management (owner session) ---
    const manageMatch = /^\/bots(?:\/([A-Za-z0-9_-]{4,40})(?:\/(rotate|revoke|update|audit))?)?$/.exec(path);
    if (!manageMatch) return null;
    const me = await authUser();
    if (!me) return json({ error: 'Login required' }, 401);
    const [, botId, action] = manageMatch;
    // Re-auth (v1.2.82): creating/rotating/revoking a bot token is
    // sensitive. A fresh session (under 24h) proceeds; an older one
    // must re-prove the password, so a long-lived stolen session
    // cannot plant or kill a bot token on its own.
    const reauthOk = async (password: unknown): Promise<boolean> => {
      const sess = authSession ? await authSession() : null;
      const age = sess ? Date.now() - (sess.sessionCreatedAt || 0) : 0;
      if (sess && sess.sessionCreatedAt && age < 24 * 3600_000) return true;
      if (!verifyPassword) return true;
      return verifyPassword(me, password);
    };
    const reauthError = () => json({ error: 'Re-auth required: enter your password to continue' }, 401);

    if (!botId && request.method === 'GET') {
      const bots = await storage.list<BotRecord>({ prefix: 'bot:' });
      const mine = [...bots.values()]
        .filter((bot) => bot && bot.owner.toLowerCase() === me.username.toLowerCase())
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(botPublic);
      return json({ bots: mine });
    }
    if (!botId && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (!(await reauthOk(b.password))) return reauthError();
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      if (!name) return json({ error: 'Bot name required' }, 400);
      const conv = this.parseBotConversations(b.conversations);
      if (!conv.ok) return json({ error: conv.error }, 400);
      const ev = validateEventTypes(b.events);
      if (!ev.ok) return json({ error: ev.error }, 400);
      let webhookUrl: string | null = null;
      if (b.webhookUrl !== undefined && b.webhookUrl !== null && b.webhookUrl !== '') {
        const v = validateWebhookUrl(b.webhookUrl);
        if (!v.ok) return json({ error: v.error }, 400);
        webhookUrl = v.url;
      }
      const bots = await storage.list<BotRecord>({ prefix: 'bot:' });
      const mineActive = [...bots.values()]
        .filter((bot) => bot && !bot.revokedAt && bot.owner.toLowerCase() === me.username.toLowerCase());
      if (mineActive.length >= MAX_BOTS_PER_OWNER) {
        return json({ error: `At most ${MAX_BOTS_PER_OWNER} active bots per account` }, 429);
      }
      const token = generateBotToken();
      const webhookSecret = webhookUrl ? generateWebhookSecret() : null;
      const bot: BotRecord = {
        id: `bot_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
        owner: me.username, name,
        tokenHash: await botTokenHash(token), tokenPrefix: token.slice(0, 12),
        conversations: conv.conversations, webhookUrl, webhookSecret,
        events: ev.events, createdAt: Date.now(), revokedAt: null,
      };
      await storage.put(`bot:${bot.id}`, bot);
      await storage.put(`botidx:${bot.tokenHash}`, bot.id);
      await appendBotAudit(storage, { at: Date.now(), botId: bot.id, action: 'bot.created', status: 201 });
      // Plain token/secret leave the server exactly here, once.
      return json({ bot: botPublic(bot), token, ...(webhookSecret ? { webhookSecret } : {}) }, 201);
    }
    if (!botId) return json({ error: 'Method not allowed' }, 405);

    const bot = await storage.get<BotRecord>(`bot:${botId}`);
    // Another owner's bot reads as absent (no existence leak).
    if (!bot || bot.owner.toLowerCase() !== me.username.toLowerCase()) {
      return json({ error: 'Bot not found' }, 404);
    }
    if (!action && request.method === 'GET') return json({ bot: botPublic(bot) });
    if (action === 'audit' && request.method === 'GET') {
      const limit = Number(url.searchParams.get('limit')) || 100;
      return json({ audit: await listBotAudit(storage, bot.id, limit) });
    }
    if (action === 'rotate' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (!(await reauthOk(b.password))) return reauthError();
      if (bot.revokedAt) return json({ error: 'Bot is revoked; create a new bot' }, 409);
      const token = generateBotToken();
      await storage.delete(`botidx:${bot.tokenHash}`); // old token dies now
      bot.tokenHash = await botTokenHash(token);
      bot.tokenPrefix = token.slice(0, 12);
      bot.rotatedAt = Date.now();
      await storage.put(`bot:${bot.id}`, bot);
      await storage.put(`botidx:${bot.tokenHash}`, bot.id);
      await appendBotAudit(storage, { at: Date.now(), botId: bot.id, action: 'bot.rotated', status: 200 });
      return json({ bot: botPublic(bot), token });
    }
    if (action === 'revoke' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (!(await reauthOk(b.password))) return reauthError();
      if (!bot.revokedAt) {
        bot.revokedAt = Date.now();
        await storage.put(`bot:${bot.id}`, bot);
        await storage.delete(`botidx:${bot.tokenHash}`); // reject from this instant
        const pending = await storage.list({ prefix: `whdel:${bot.id}:` });
        if (pending.size) await storage.delete([...pending.keys()]);
        await appendBotAudit(storage, { at: Date.now(), botId: bot.id, action: 'bot.revoked', status: 200 });
      }
      return json({ bot: botPublic(bot) });
    }
    if (action === 'update' && request.method === 'POST') {
      if (bot.revokedAt) return json({ error: 'Bot is revoked; create a new bot' }, 409);
      const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof b.name === 'string' && b.name.trim()) bot.name = b.name.trim().slice(0, 60);
      if (b.conversations !== undefined) {
        const conv = this.parseBotConversations(b.conversations);
        if (!conv.ok) return json({ error: conv.error }, 400);
        bot.conversations = conv.conversations;
      }
      if (b.events !== undefined) {
        const ev = validateEventTypes(b.events);
        if (!ev.ok) return json({ error: ev.error }, 400);
        bot.events = ev.events;
      }
      let newSecret: string | null = null;
      if (b.webhookUrl !== undefined) {
        if (b.webhookUrl === null || b.webhookUrl === '') {
          bot.webhookUrl = null;
          bot.webhookSecret = null;
        } else {
          const v = validateWebhookUrl(b.webhookUrl);
          if (!v.ok) return json({ error: v.error }, 400);
          bot.webhookUrl = v.url;
          if (!bot.webhookSecret) { bot.webhookSecret = generateWebhookSecret(); newSecret = bot.webhookSecret; }
        }
      }
      if (b.rotateWebhookSecret === true) {
        if (!bot.webhookUrl) return json({ error: 'Set a webhookUrl first' }, 400);
        bot.webhookSecret = generateWebhookSecret();
        newSecret = bot.webhookSecret;
      }
      await storage.put(`bot:${bot.id}`, bot);
      await appendBotAudit(storage, { at: Date.now(), botId: bot.id, action: 'bot.updated', status: 200 });
      return json({ bot: botPublic(bot), ...(newSecret ? { webhookSecret: newSecret } : {}) });
    }
    return json({ error: 'Method not allowed' }, 405);
  }

  private async makeToken(username: string): Promise<string> {
    const token = b64(crypto.getRandomValues(new Uint8Array(24)));
    const now = Date.now();
    const key = await sessionStorageKey(token);
    await this.state.storage.put(key, { username, createdAt: now, expiresAt: now + SESSION_TTL_MS });
    // Per-account cap via a small index of session keys (oldest
    // first). Serialized per account so parallel logins cannot each
    // read a stale index and overshoot. Index entries whose session
    // is gone/expired (logout, revoke, password change) are dropped
    // here, so dead sessions never evict live ones early. Sessions
    // minted before the index existed are not listed and simply
    // expire on their TTL; every new mint is bounded from now on.
    const indexKey = `session-index:${username.toLowerCase()}`;
    await this.enqueue(indexKey, async () => {
      const raw = await this.state.storage.get<unknown>(indexKey);
      const listed = Array.isArray(raw)
        ? [...new Set(raw.filter((k): k is string => typeof k === 'string' && k.startsWith('session:') && k !== key))].slice(-64)
        : [];
      const live: string[] = [];
      for (const k of listed) {
        const sess = await this.state.storage.get<{ expiresAt?: number; createdAt?: number }>(k);
        if (!sess) continue;
        const expiresAt = sess.expiresAt ?? ((sess.createdAt || 0) + SESSION_TTL_MS);
        if (Date.now() > expiresAt) { await this.state.storage.delete(k); continue; }
        live.push(k);
      }
      live.push(key);
      while (live.length > MAX_SESSIONS_PER_USER) {
        const oldest = live.shift() as string;
        await this.state.storage.delete(oldest);
      }
      await this.state.storage.put(indexKey, live);
    });
    return token;
  }

  /** Login/signup response: token in body (Capacitor) + HttpOnly cookie (web). */
  private async sessionResponse(username: string, status: number, extra?: Record<string, unknown>): Promise<Response> {
    const token = await this.makeToken(username);
    return new Response(JSON.stringify({ username, token, ...extra }), {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': `voidchat_session=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      },
    });
  }
}
