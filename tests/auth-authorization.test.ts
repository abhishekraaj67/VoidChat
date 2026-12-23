import { describe, it, expect, vi } from 'vitest';
import { AuthDurableObject, PBKDF2_ITERATIONS, sessionStorageKey } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';

/** In-memory Durable Object state for real behaviour tests (no string matching). */
function fakeState() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    map,
    state: {
      id: { toString: () => 'test' },
      storage: {
        get: async (k: string) => map.get(k),
        put: async (k: string, v: unknown) => { map.set(k, v); },
        delete: async (k: string) => map.delete(k),
        deleteAll: async () => { map.clear(); },
        list: async (o?: { prefix?: string }) =>
          new Map([...map.entries()].filter(([k]) => !o?.prefix || k.startsWith(o.prefix))),
        setAlarm: async (t: number) => { alarm = t; },
        getAlarm: async () => alarm,
        deleteAlarm: async () => { alarm = null; },
      },
      blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    },
  };
}

function req(path: string, opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  return new Request(`https://do${path}`, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

async function signup(auth: AuthDurableObject, username: string, password = 'long-enough-password') {
  const res = await auth.fetch(req('/signup', { body: { username, password } }));
  const data = (await res.json()) as { username: string; token: string };
  return { res, ...data };
}

describe('Auth hardening', () => {
  it('rejects weak signup passwords, sets HttpOnly cookie, verifies token', async () => {
    const { state } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const weak = await auth.fetch(req('/signup', { body: { username: 'alice', password: 'short' } }));
    expect(weak.status).toBe(400);

    const { res, token } = await signup(auth, 'alice');
    expect(res.status).toBe(201);
    expect(res.headers.get('Set-Cookie')).toContain('HttpOnly');

    const verify = await auth.fetch(req('/verify', { token }));
    expect(verify.status).toBe(200);
    expect(((await verify.json()) as { username: string }).username).toBe('alice');

    const bad = await auth.fetch(req('/login', { body: { username: 'alice', password: 'wrong-password-here' } }));
    expect(bad.status).toBe(401);
  });

  it('expired sessions are rejected and deleted', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const { token } = await signup(auth, 'bob');
    // Bearer token itself is never a storage key (sha256 key only).
    expect(map.has(`session:${token}`)).toBe(false);
    const key = await sessionStorageKey(token);
    const sess = map.get(key) as { expiresAt: number };
    sess.expiresAt = Date.now() - 1000;
    const verify = await auth.fetch(req('/verify', { token }));
    expect(verify.status).toBe(401);
    expect(map.has(key)).toBe(false);
  });

  it('legacy plaintext session key still authenticates and migrates to hashed key', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const { token } = await signup(auth, 'carol');
    const hashed = await sessionStorageKey(token);
    const sess = map.get(hashed);
    map.delete(hashed);
    map.set(`session:${token}`, sess); // simulate pre-upgrade storage
    const verify = await auth.fetch(req('/verify', { token }));
    expect(verify.status).toBe(200);
    expect(map.has(`session:${token}`)).toBe(false); // migrated away
    expect(map.has(hashed)).toBe(true);
    const out = await auth.fetch(req('/logout', { method: 'POST', token, body: {} }));
    expect(out.status).toBe(200);
    expect(map.has(hashed)).toBe(false);
    const after = await auth.fetch(req('/verify', { token }));
    expect(after.status).toBe(401);
  });
});

describe('Authorization: lists and identity', () => {
  it('users/groups/channels/stories require login', async () => {
    const { state } = fakeState();
    const auth = new AuthDurableObject(state as never);
    for (const path of ['/users', '/groups', '/channels', '/stories']) {
      expect((await auth.fetch(req(path))).status, path).toBe(401);
    }
    expect((await auth.fetch(req('/groups/join', { body: { id: 'x' } }))).status).toBe(401);
    expect((await auth.fetch(req('/channels/subscribe', { body: { id: 'x' } }))).status).toBe(401);
  });

  it('group owner comes from token; invite/room codes hidden from non-members', async () => {
    const { state } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const alice = await signup(auth, 'alice');
    const mallory = await signup(auth, 'mallory');

    const created = await auth.fetch(req('/groups', {
      token: alice.token, body: { name: 'Secret Club', createdBy: 'mallory' },
    }));
    const { group } = (await created.json()) as { group: { id: string; createdBy: string; roomCode: string; inviteCode: string } };
    expect(group.createdBy).toBe('alice');
    expect(group.id).not.toBe(group.roomCode);

    const listRes = await auth.fetch(req('/groups', { token: mallory.token }));
    const { groups } = (await listRes.json()) as { groups: Array<{ name: string; roomCode: string; inviteCode?: string; members: string[]; admins?: string[]; memberCount?: number }> };
    const listed = groups.find((g) => g.name === 'Secret Club');
    expect(listed?.roomCode).toBe('');
    expect(listed?.inviteCode).toBeUndefined();
    // Non-member sees the count, never the member/admin lists.
    expect(listed?.members).toEqual([]);
    expect(listed?.admins).toEqual([]);
    expect(listed?.memberCount).toBe(1);

    // Outsider cannot add members or topics.
    const manage = await auth.fetch(req('/groups/manage', {
      token: mallory.token, body: { id: group.id, action: 'add', target: 'mallory' },
    }));
    expect(manage.status).toBe(403);

    // Join adds the token user, not a body-supplied username.
    const join = await auth.fetch(req('/groups/join', {
      token: mallory.token, body: { id: group.id, username: 'alice' },
    }));
    const joined = (await join.json()) as { group: { members: string[] } };
    expect(joined.group.members).toContain('mallory');
    expect(joined.group.members.filter((m) => m === 'alice')).toHaveLength(1);
  });

  it('channel owner from token; roomCode hidden from non-subscribers', async () => {
    const { state } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const alice = await signup(auth, 'alice');
    const bob = await signup(auth, 'bob');
    const created = await auth.fetch(req('/channels', {
      token: alice.token, body: { name: 'News', createdBy: 'bob' },
    }));
    const { channel } = (await created.json()) as { channel: { owner: string } };
    expect(channel.owner).toBe('alice');
    const list = await auth.fetch(req('/channels', { token: bob.token }));
    const { channels } = (await list.json()) as { channels: Array<{ roomCode: string; subscribers: string[]; subscriberCount?: number }> };
    expect(channels[0].roomCode).toBe('');
    expect(channels[0].subscribers).toEqual([]);
    expect(channels[0].subscriberCount).toBe(1);
  });
});

describe('Room membership (personal/saved allowedUsers)', () => {
  it('history/post enforce membership and sender identity; persistent room survives alarm', async () => {
    const { state, map } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'PTESTROOM1', mode: 'private', allowedUsers: ['alice', 'bob'] } }));

    const outsiderHistory = await room.fetch(req('/history', { headers: { 'X-Username': 'mallory' } }));
    expect(outsiderHistory.status).toBe(403);

    const spoof = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { text: 'hello', senderName: 'bob', senderId: 'bob' },
    }));
    expect(spoof.status).toBe(200);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }));
    const log = ((await hist.json()) as { messages: Array<{ senderName: string }> }).messages;
    expect(log[0].senderName).toBe('alice');

    const memberHistory = await room.fetch(req('/history', { headers: { 'X-Username': 'bob' } }));
    expect(memberHistory.status).toBe(200);

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await room.alarm();
    vi.useRealTimers();
    expect([...map.keys()].some((k) => k.startsWith('msg:'))).toBe(true); // personal chat is persistent, never wiped
  });
});

describe('Worker router auth gates', () => {
  it('personal/saved/history without login are 401', async () => {
    const authFake = fakeState();
    const auth = new AuthDurableObject(authFake.state as never);
    const roomFake = fakeState();
    const room = new RoomDurableObject(roomFake.state as never, {});
    const env = {
      ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) },
      ROOMS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => room.fetch(r) }) },
    };
    for (const [path, body] of [
      ['/api/personal', { other: 'bob' }],
      ['/api/saved', {}],
      ['/api/group-open', { roomCode: 'TEAM12' }],
    ] as const) {
      const res = await worker.fetch(new Request(`https://voidchat.test${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }), env as never);
      expect(res.status, path).toBe(401);
    }
    const hist = await worker.fetch(new Request('https://voidchat.test/api/rooms/TEAM12/history'), env as never);
    expect(hist.status).toBe(401);
  });

  it('GET /api/health is public liveness, POST is not', async () => {
    const authFake = fakeState();
    const auth = new AuthDurableObject(authFake.state as never);
    const env = {
      ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) },
      ROOMS: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('{}') }) },
    };
    const res = await worker.fetch(new Request('https://voidchat.test/api/health'), env as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const body = (await res.json()) as { ok: boolean; service: string };
    expect(body.ok).toBe(true);
    expect(body.service).toBe('voidchat');
    const post = await worker.fetch(new Request('https://voidchat.test/api/health', { method: 'POST' }), env as never);
    expect(post.status).toBe(404);
  });
});

describe('Deep-audit backend fixes', () => {
  function wiredEnv() {
    const authFake = fakeState();
    const auth = new AuthDurableObject(authFake.state as never);
    const rooms = new Map<string, RoomDurableObject>();
    const env = {
      ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) },
      ROOMS: {
        idFromName: (n: string) => n,
        get: (code: string) => {
          if (!rooms.has(code)) rooms.set(code, new RoomDurableObject(fakeState().state as never, {
            ACCOUNTS: env.ACCOUNTS,
          }));
          const room = rooms.get(code)!;
          return { fetch: (r: Request) => room.fetch(r) };
        },
      },
    };
    return { auth, env, rooms };
  }
  const api = (env: unknown, path: string, token: string, body?: unknown) =>
    worker.fetch(new Request(`https://voidchat.test${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    }), env as never);

  it('non-member cannot read/post/poll a group room even knowing roomCode', async () => {
    const { auth, env } = wiredEnv();
    const alice = await signup(auth, 'alice');
    const mallory = await signup(auth, 'mallory');
    const created = await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Club' } }));
    const { group } = (await created.json()) as { group: { id: string; roomCode: string } };
    expect(group.id).not.toBe(group.roomCode);
    await api(env, '/api/group-open', alice.token, { roomCode: group.roomCode });
    expect((await api(env, `/api/rooms/${group.roomCode}/history`, mallory.token)).status).toBe(403);
    expect((await api(env, `/api/rooms/${group.roomCode}/post`, mallory.token, { text: 'hi' })).status).toBe(403);
    expect((await api(env, `/api/rooms/${group.roomCode}/poll`, mallory.token, { question: 'q?', options: ['a', 'b'] })).status).toBe(403);
    expect((await api(env, `/api/rooms/${group.roomCode}/history`, alice.token)).status).toBe(200);
    // onlyAdminsPost: member non-admin cannot post after permission on
    await auth.fetch(req('/groups/join', { token: mallory.token, body: { id: group.id } }));
    await auth.fetch(req('/groups/manage', { token: alice.token, body: { id: group.id, action: 'permission', value: true } }));
    expect((await api(env, `/api/rooms/${group.roomCode}/post`, mallory.token, { text: 'hi' })).status).toBe(403);
    expect((await api(env, `/api/rooms/${group.roomCode}/post`, alice.token, { text: 'announce' })).status).toBe(200);
  });

  it('expired room re-init clears inherited history and polls', async () => {
    const { state, map } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'REINIT01', mode: 'group' } }));
    await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { text: 'old secret' } }));
    expect([...map.keys()].some((k) => k.startsWith('msg:'))).toBe(true);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 16 * 60_000);
    const reinit = await room.fetch(req('/init', { body: { roomCode: 'REINIT01', mode: 'group' } }));
    vi.useRealTimers();
    expect(reinit.status).toBe(200);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }));
    expect(((await hist.json()) as { messages: unknown[] }).messages).toHaveLength(0);
  });

  it('fractional poll vote is rejected', async () => {
    const { state } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'POLLTEST1', mode: 'group' } }));
    const created = await room.fetch(req('/poll', {
      headers: { 'X-Username': 'alice' }, body: { question: 'q?', options: ['a', 'b'] },
    }));
    const { poll } = (await created.json()) as { poll: { id: string } };
    const frac = await room.fetch(req('/poll-vote', {
      headers: { 'X-Username': 'alice' }, body: { pollId: poll.id, option: 0.5 },
    }));
    expect(frac.status).toBe(400);
    const ok = await room.fetch(req('/poll-vote', {
      headers: { 'X-Username': 'alice' }, body: { pollId: poll.id, option: 1 },
    }));
    expect(ok.status).toBe(200);
  });

  it('TOTP code cannot be replayed to disable 2FA', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const alice = await signup(auth, 'alice');
    const setup = await auth.fetch(req('/2fa/setup', { token: alice.token, body: { password: 'long-enough-password' } }));
    const { secret } = (await setup.json()) as { secret: string };
    expect(secret).toBeTruthy();
    // Compute current TOTP the same way the server does.
    const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, val = 0; const bytes: number[] = [];
    for (const c of secret) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; } }
    const counter = Math.floor(Date.now() / 30000);
    const msg = new Uint8Array(8); let c = counter;
    for (let i = 7; i >= 0; i--) { msg[i] = c & 255; c = Math.floor(c / 256); }
    const key = await crypto.subtle.importKey('raw', new Uint8Array(bytes) as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg as BufferSource));
    const off = sig[sig.length - 1] & 15;
    const code = String((((sig[off] & 127) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3]) % 1000000).padStart(6, '0');
    expect((await auth.fetch(req('/2fa/enable', { token: alice.token, body: { code, password: 'long-enough-password' } }))).status).toBe(200);
    // Same code again for disable = replay, must be rejected.
    expect((await auth.fetch(req('/2fa/disable', { token: alice.token, body: { code, password: 'long-enough-password' } }))).status).toBe(400);
    expect((map.get('user:alice') as { totpEnabled: boolean }).totpEnabled).toBe(true);
  });

  it('concurrent signup with same username: exactly one wins', async () => {
    const { state } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const results = await Promise.all([
      auth.fetch(req('/signup', { body: { username: 'racer', password: 'long-enough-password' } })),
      auth.fetch(req('/signup', { body: { username: 'racer', password: 'other-long-password' } })),
      auth.fetch(req('/signup', { body: { username: 'racer', password: 'third-long-password' } })),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
  });
});

describe('Workers platform limits', () => {
  it('PBKDF2 iterations stay within the Cloudflare Workers 100k cap', () => {
    // deriveBits throws NotSupportedError above 100,000 on Workers;
    // local workerd does not enforce it, so this guards production.
    expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(100_000);
  });
});

describe('Cloud storage attachments', () => {
  it('stored file post + fetch round-trip, outsider blocked', async () => {
    const { state } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'PTESTROOM2', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));
    const dataUrl = 'data:text/plain;base64,' + Buffer.from('a'.repeat(675000)).toString('base64');
    const post = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { text: '', attachment: { name: 'note.txt', size: 675000, type: 'text/plain', dataUrl } },
    }));
    expect(post.status).toBe(200);
    const { attachment } = (await post.json()) as { attachment: { ref: string; chunks: number } };
    expect(attachment.chunks).toBeGreaterThan(1);
    const got = await room.fetch(req(`/attachment?ref=${attachment.ref}&chunks=${attachment.chunks}`, { headers: { 'X-Username': 'bob' } }));
    expect(got.status).toBe(200);
    expect(((await got.json()) as { dataUrl: string }).dataUrl).toBe(dataUrl);
    const outsider = await room.fetch(req(`/attachment?ref=${attachment.ref}&chunks=${attachment.chunks}`, { headers: { 'X-Username': 'mallory' } }));
    expect(outsider.status).toBe(403);
  });
});
