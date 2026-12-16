/** Basic accounts: username + PBKDF2-hashed password, session token. */
import { DurableObjectState } from './types.ts';

interface Account { username: string; salt: string; hash: string; createdAt: number;
  displayName?: string; bio?: string; photo?: string;
  privacy?: { lastSeen: string; photo: string }; blocked?: string[];
  totpSecret?: string; totpEnabled?: boolean }

const enc = new TextEncoder();
function b64(bytes: Uint8Array): string {
  let s = ''; bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s);
}
async function hashPassword(password: string, saltB64: string): Promise<string> {
  const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' }, key, 256);
  return b64(new Uint8Array(bits));
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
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
async function totpValid(secret: string, code: string): Promise<boolean> {
  for (const drift of [-30000, 0, 30000]) if ((await totpCode(secret, Date.now() + drift)) === code) return true;
  return false;
}


const KEEP_NAMES = new Set(['abhishekraaj07', 'manager12', 'team12']);
export function isTestName(value: string): boolean {
  const v = (value || '').toLowerCase();
  if (KEEP_NAMES.has(v)) return false;
  return /(^|[^a-z])test|test\d|p\dtest|phase\d|subscriber\d|member\d|helper\d+_bot|manager12test/.test(v);
}

export class AuthDurableObject {
  constructor(private state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const authUser = async (): Promise<Account | null> => {
      const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (!token) return null;
      const sess = await this.state.storage.get<{ username: string }>(`session:${token}`);
      if (!sess) return null;
      return (await this.state.storage.get<Account>(`user:${sess.username.toLowerCase()}`)) || null;
    };
    // Phase 4: profile / privacy / blocked / sessions / 2FA (token required)
    if (url.pathname === '/profile' || url.pathname === '/sessions' || url.pathname.startsWith('/2fa') || url.pathname === '/sessions/revoke') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const key = `user:${me.username.toLowerCase()}`;
      if (url.pathname === '/profile' && request.method === 'GET') {
        return json({ profile: { username: me.username, displayName: me.displayName || me.username, bio: me.bio || '', photo: me.photo || '', privacy: me.privacy || { lastSeen: 'everyone', photo: 'everyone' }, blocked: me.blocked || [], totpEnabled: Boolean(me.totpEnabled) } });
      }
      if (url.pathname === '/profile' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof b.displayName === 'string') me.displayName = b.displayName.trim().slice(0, 60) || me.username;
        if (typeof b.bio === 'string') me.bio = b.bio.trim().slice(0, 160);
        if (typeof b.photo === 'string' && b.photo.length < 300000) me.photo = b.photo;
        if (b.privacy && typeof b.privacy === 'object') {
          const pv = b.privacy as Record<string, unknown>;
          me.privacy = { lastSeen: typeof pv.lastSeen === 'string' ? pv.lastSeen : 'everyone', photo: typeof pv.photo === 'string' ? pv.photo : 'everyone' };
        }
        if (typeof b.block === 'string' && b.block.trim()) { me.blocked = [...new Set([...(me.blocked || []), b.block.trim()])]; }
        if (typeof b.unblock === 'string') { me.blocked = (me.blocked || []).filter((u) => u !== b.unblock); }
        await this.state.storage.put(key, me);
        return json({ ok: true, blocked: me.blocked || [] });
      }
      if (url.pathname === '/sessions' && request.method === 'GET') {
        const all = await this.state.storage.list<{ username: string; createdAt: number }>({ prefix: 'session:' });
        const mine = [...all.entries()].filter(([, v]) => v.username === me.username)
          .map(([k, v]) => ({ id: k.slice(8, 16), createdAt: v.createdAt }));
        return json({ sessions: mine });
      }
      if (url.pathname === '/sessions/revoke' && request.method === 'POST') {
        const all = await this.state.storage.list<{ username: string }>({ prefix: 'session:' });
        let revoked = 0;
        for (const [k, v] of all.entries()) if (v.username === me.username) { await this.state.storage.delete(k); revoked += 1; }
        return json({ ok: true, revoked });
      }
      if (url.pathname === '/2fa/setup' && request.method === 'POST') {
        me.totpSecret = base32(crypto.getRandomValues(new Uint8Array(20)));
        await this.state.storage.put(key, me);
        return json({ secret: me.totpSecret, otpauth: `otpauth://totp/TeamChat:${me.username}?secret=${me.totpSecret}&issuer=TeamChat` });
      }
      if (url.pathname === '/2fa/enable' && request.method === 'POST') {
        const b = (await request.json().catch(() => ({}))) as { code?: unknown };
        if (!me.totpSecret || typeof b.code !== 'string' || !(await totpValid(me.totpSecret, b.code.trim()))) return json({ error: 'Wrong 2FA code' }, 400);
        me.totpEnabled = true;
        await this.state.storage.put(key, me);
        return json({ ok: true, totpEnabled: true });
      }
      if (url.pathname === '/2fa/disable' && request.method === 'POST') {
        me.totpEnabled = false; me.totpSecret = undefined;
        await this.state.storage.put(key, me);
        return json({ ok: true });
      }
    }
    // User search/list: usernames only, never credentials.
    if (url.pathname === '/users') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const all = await this.state.storage.list<Account>({ prefix: 'user:' });
      const users = [...all.values()].map((a) => a.username)
        .filter((u) => !isTestName(u) && (!q || u.toLowerCase().includes(q))).sort();
      return json({ users });
    }
    // Group registry: name, createdBy, members, internal roomCode.
    if (url.pathname === '/groups' && request.method === 'GET') {
      const me = await authUser();
      return json({ groups: await this.listGroups(me?.username) });
    }
    if (url.pathname === '/groups' && request.method === 'POST') {
      const creator = await authUser();
      if (!creator) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { name?: unknown; createdBy?: unknown };
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      const createdBy = typeof b.createdBy === 'string' ? b.createdBy.trim() : '';
      if (!name || !createdBy) return json({ error: 'Group name required' }, 400);
      const digest = await crypto.subtle.digest('SHA-256', enc.encode(`${name.toLowerCase()}:${createdBy.toLowerCase()}:${Date.now()}`));
      const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      const group = { id: `G${hex.slice(0, 11)}`, name, createdBy, members: [createdBy], admins: [createdBy], onlyAdminsPost: false, topics: [] as string[], inviteCode: hex.slice(11, 21), roomCode: `G${hex.slice(0, 11)}`, createdAt: Date.now() };
      await this.state.storage.put(`group:${group.id}`, group);
      return json({ group }, 201);
    }
    if (url.pathname === '/groups/join' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { id?: unknown; username?: unknown };
      const id = typeof b.id === 'string' ? b.id : '';
      const username = typeof b.username === 'string' ? b.username.trim() : '';
      if (id === 'TEAM12') return json({ group: await this.ensureTeam12(username || undefined) });
      const group = await this.state.storage.get<{ id: string; name: string; createdBy: string; members: string[]; roomCode: string }>(`group:${id}`);
      if (!group) return json({ error: 'Group not found' }, 404);
      if (username && !group.members.includes(username)) {
        group.members.push(username);
        await this.state.storage.put(`group:${id}`, group);
      }
      return json({ group });
    }
    // Phase 5: group admins / permissions / topics / invite / members
    if (url.pathname === '/groups/manage' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { id?: unknown; action?: unknown; target?: unknown; value?: unknown };
      const id = typeof b.id === 'string' ? b.id : '';
      const action = typeof b.action === 'string' ? b.action : '';
      const target = typeof b.target === 'string' ? b.target.trim() : '';
      if (id === 'TEAM12') await this.ensureTeam12(me.username);
      const group = await this.state.storage.get<Record<string, unknown> & { members: string[]; admins?: string[]; topics?: string[]; createdBy: string }>(`group:${id}`);
      if (!group) return json({ error: 'Group not found' }, 404);
      group.admins = group.admins || [group.createdBy];
      group.topics = group.topics || [];
      const isAdmin = group.admins.includes(me.username) || group.createdBy === me.username;
      if (action === 'topic') {
        if (!target) return json({ error: 'Topic name required' }, 400);
        if (!group.topics.includes(target.slice(0, 60))) group.topics.push(target.slice(0, 60));
      } else if (action === 'add') {
        if (!target) return json({ error: 'Username required' }, 400);
        if (!group.members.includes(target)) group.members.push(target);
      } else {
        if (!isAdmin) return json({ error: 'Admin only' }, 403);
        if (action === 'promote' && target) { if (!group.admins.includes(target)) group.admins.push(target); if (!group.members.includes(target)) group.members.push(target); }
        else if (action === 'demote' && target) group.admins = group.admins.filter((a) => a !== target);
        else if (action === 'remove' && target) { group.members = group.members.filter((m) => m !== target); group.admins = group.admins.filter((a) => a !== target); }
        else if (action === 'permission') group.onlyAdminsPost = Boolean(b.value);
        else return json({ error: 'Unknown action' }, 400);
      }
      await this.state.storage.put(`group:${id}`, group);
      return json({ group });
    }
    if (url.pathname === '/groups/invite' && request.method === 'GET') {
      const code = (url.searchParams.get('code') || '').toUpperCase();
      const all = await this.state.storage.list<{ id: string; inviteCode?: string }>({ prefix: 'group:' });
      const group = [...all.values()].find((g) => g.inviteCode === code);
      if (!group) return json({ error: 'Invite not found' }, 404);
      return json({ group });
    }
    // Phase 6: stories (24h) + bots
    if (url.pathname === '/stories' && request.method === 'GET') {
      const all = await this.state.storage.list<{ id: string; username: string; text: string; photo?: string; createdAt: number }>({ prefix: 'story:' });
      const stories = [...all.values()].filter((st) => !isTestName(st.username) && Date.now() - st.createdAt < 24 * 3600_000).sort((a, b) => b.createdAt - a.createdAt);
      return json({ stories });
    }
    if (url.pathname === '/stories' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { text?: unknown; photo?: unknown };
      const text = typeof b.text === 'string' ? b.text.trim().slice(0, 200) : '';
      const photo = typeof b.photo === 'string' && b.photo.length < 400000 ? b.photo : undefined;
      if (!text && !photo) return json({ error: 'Story text or photo required' }, 400);
      const story = { id: `story-${Date.now()}`, username: me.username, text, photo, createdAt: Date.now() };
      await this.state.storage.put(`story:${story.id}`, story);
      return json({ story }, 201);
    }
    if (url.pathname === '/bots' && request.method === 'POST') {
      const me = await authUser();
      if (!me) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { name?: unknown };
      const raw = typeof b.name === 'string' ? b.name.trim().toLowerCase().replace(/[^a-z0-9_]/g, '') : '';
      if (raw.length < 3) return json({ error: 'Bot name at least 3 characters' }, 400);
      const username = raw.endsWith('_bot') ? raw : `${raw}_bot`;
      const key = `user:${username}`;
      if (await this.state.storage.get(key)) return json({ error: 'Bot name taken' }, 409);
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      await this.state.storage.put(key, { username, salt, hash: await hashPassword(b64(crypto.getRandomValues(new Uint8Array(24))), salt), createdAt: Date.now(), bio: `Bot by ${me.username}. Commands: /start /help /time /echo` });
      return json({ bot: { username, owner: me.username } }, 201);
    }
    // Channel registry (Phase 2): name, owner, subscribers, internal roomCode.
    if (url.pathname === '/channels' && request.method === 'GET') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const all = await this.state.storage.list<{ id: string; name: string; owner: string; subscribers: string[]; roomCode: string; createdAt?: number }>({ prefix: 'channel:' });
      const channels = [...all.values()]
        .filter((c) => !isTestName(c.name) && !isTestName(c.owner) && (!q || c.name.toLowerCase().includes(q)))
        .map((c) => ({ ...c, subscribers: c.subscribers.filter((s) => !isTestName(s)) }))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return json({ channels });
    }
    if (url.pathname === '/channels' && request.method === 'POST') {
      const creator = await authUser();
      if (!creator) return json({ error: 'Login required' }, 401);
      const b = (await request.json().catch(() => ({}))) as { name?: unknown; createdBy?: unknown };
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      const owner = typeof b.createdBy === 'string' ? b.createdBy.trim() : '';
      if (!name || !owner) return json({ error: 'Channel name required' }, 400);
      const digest = await crypto.subtle.digest('SHA-256', enc.encode(`channel:${name.toLowerCase()}:${owner.toLowerCase()}:${Date.now()}`));
      const hex = [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      const channel = { id: `C${hex.slice(0, 11)}`, name, owner, subscribers: [owner], roomCode: `C${hex.slice(0, 11)}`, createdAt: Date.now() };
      await this.state.storage.put(`channel:${channel.id}`, channel);
      return json({ channel }, 201);
    }
    if (url.pathname === '/channels/subscribe' && request.method === 'POST') {
      const b = (await request.json().catch(() => ({}))) as { id?: unknown; username?: unknown };
      const id = typeof b.id === 'string' ? b.id : '';
      const username = typeof b.username === 'string' ? b.username.trim() : '';
      const channel = await this.state.storage.get<{ id: string; name: string; owner: string; subscribers: string[]; roomCode: string }>(`channel:${id}`);
      if (!channel) return json({ error: 'Channel not found' }, 404);
      if (username && !channel.subscribers.includes(username)) {
        channel.subscribers.push(username);
        await this.state.storage.put(`channel:${id}`, channel);
      }
      return json({ channel });
    }
    const body = (await request.json().catch(() => ({}))) as { username?: unknown; password?: unknown; code?: unknown };
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) return json({ error: 'Username 3-24 letters, numbers or _' }, 400);
    if (password.length < 6) return json({ error: 'Password at least 6 characters' }, 400);
    const key = `user:${username.toLowerCase()}`;

    if (url.pathname === '/signup') {
      const existing = await this.state.storage.get<Account>(key);
      if (existing) return json({ error: 'Username already taken' }, 409);
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      const account: Account = { username, salt, hash: await hashPassword(password, salt), createdAt: Date.now() };
      await this.state.storage.put(key, account);
      return json({ username, token: await this.makeToken(username) }, 201);
    }
    if (url.pathname === '/login') {
      const account = await this.state.storage.get<Account>(key);
      if (!account || (await hashPassword(password, account.salt)) !== account.hash) {
        return json({ error: 'Wrong username or password' }, 401);
      }
      if (account.totpEnabled && account.totpSecret) {
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!code) return json({ need2fa: true, error: 'Enter 2FA code' }, 401);
        if (!(await totpValid(account.totpSecret, code))) return json({ need2fa: true, error: 'Wrong 2FA code' }, 401);
      }
      return json({ username: account.username, token: await this.makeToken(account.username) });
    }
    return json({ error: 'Not found' }, 404);
  }

  // TEAM12 is a real persisted group, not a synthetic empty shell: joins are
  // stored, so /api/groups member lists match the chat header count.
  private async ensureTeam12(username?: string) {
    type Group = { id: string; name: string; createdBy: string; members: string[]; admins: string[]; onlyAdminsPost: boolean; topics: string[]; roomCode: string; createdAt: number };
    let group = await this.state.storage.get<Group>('group:TEAM12');
    let dirty = false;
    if (!group) {
      group = { id: 'TEAM12', name: 'TEAM12', createdBy: 'Manager 12', members: [], admins: [], onlyAdminsPost: false, topics: [], roomCode: 'TEAM12', createdAt: Date.now() };
      dirty = true;
    }
    group.members = [...new Set(group.members || [])];
    if (username && !group.members.some((m) => m.toLowerCase() === username.toLowerCase())) {
      group.members.push(username);
      dirty = true;
    }
    if (dirty) await this.state.storage.put('group:TEAM12', group);
    return group;
  }

  private async listGroups(requester?: string) {
    // Listing groups is how the signed-in user sees TEAM12, so record them as
    // a member; otherwise Group Info showed Members (0) for a joined group.
    await this.ensureTeam12(requester);
    const all = await this.state.storage.list<{ id: string; name: string; createdBy: string; members: string[]; roomCode: string; createdAt?: number }>({ prefix: 'group:' });
    const groups = [...all.values()].filter((g) => g.id === 'TEAM12' || (!isTestName(g.name) && !isTestName(g.createdBy)))
      .map((g) => {
        // Creator is always a member, even on legacy records with no list.
        const members = [...new Set([g.createdBy, ...(g.members || [])].filter(Boolean))]
          .filter((m) => g.id === 'TEAM12' ? m !== 'Manager 12' || (g.members || []).includes(m) : !isTestName(m));
        return { ...g, members };
      })
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return groups;
  }

  private async makeToken(username: string): Promise<string> {
    const token = b64(crypto.getRandomValues(new Uint8Array(24)));
    await this.state.storage.put(`session:${token}`, { username, createdAt: Date.now() });
    return token;
  }
}
