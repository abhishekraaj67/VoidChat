import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';
import { verifyWebhookSignature } from '../worker/bot-api.ts';

// v1.2.69 Bot/agent API: scoped bot tokens, REST API, signed webhooks
// with retry/backoff, idempotency keys, rotation/revoke, audit log.
// Everything runs through the real worker router + both DOs; the
// webhook receiver is a capture fetch (test harness), and the Auth
// DO alarm is fired manually exactly as Cloudflare would.

let harnessSeq = 0;
function harness() {
  harnessSeq += 1;
  const suffix = String(harnessSeq);
  const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  let webhookStatus = 200;
  const webhookFetch = async (url: string, init?: RequestInit) => {
    captured.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: String(init?.body ?? ''),
    });
    return new Response('ok', { status: webhookStatus });
  };
  const authFake = fakeState();
  const rooms = new Map<string, RoomDurableObject>();
  const env: Record<string, unknown> = {
    WEBHOOK_FETCH: webhookFetch,
    ACCOUNTS: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (r: Request) => auth.fetch(r) }),
    },
    ROOMS: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        fetch: (r: Request) => {
          if (!rooms.has(id)) rooms.set(id, new RoomDurableObject(fakeState().state as never, env));
          return rooms.get(id)!.fetch(r);
        },
      }),
    },
  };
  const auth = new AuthDurableObject(authFake.state as never, env as never);
  const call = (path: string, opts: {
    method?: string; body?: unknown; token?: string; headers?: Record<string, string>;
  } = {}) => worker.fetch(new Request(`https://voidchat.test${path}`, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }), env as never);
  const signup = async (name: string) => {
    const username = `${name}${suffix}`;
    const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
    const data = (await res.json()) as { token: string };
    return { username, token: data.token };
  };
  const personal = async (me: { token: string }, other: string) => {
    const res = await call('/api/personal', { token: me.token, body: { other } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { roomCode: string }).roomCode;
  };
  const createBot = async (owner: { token: string }, body: Record<string, unknown>) => {
    const res = await call('/api/bots', { token: owner.token, body });
    return { res, data: (await res.json()) as Record<string, any> };
  };
  return {
    call, signup, personal, createBot, auth, authMap: authFake.map, captured,
    setWebhookStatus: (s: number) => { webhookStatus = s; },
    fireAlarm: () => auth.alarm(),
  };
}

describe('v1.2.69 bot token scope', () => {
  it('bot sends/reads only in approved conversation, denied elsewhere', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const carol = await h.signup('carol');
    const approved = await h.personal(alice, bob.username);
    const other = await h.personal(alice, carol.username);
    const { res, data } = await h.createBot(alice, { name: 'Agent', conversations: [approved] });
    expect(res.status).toBe(201);
    const botToken = data.token as string;
    expect(botToken).toMatch(/^vcbot_/);
    // Hash only at rest: the plain token appears nowhere in storage.
    expect(JSON.stringify([...h.authMap.values()])).not.toContain(botToken);
    expect(JSON.stringify(data.bot)).not.toContain(botToken);

    const list = await h.call('/api/v1/conversations', { token: botToken });
    expect(list.status).toBe(200);
    const convs = ((await list.json()) as any).conversations;
    expect(convs).toEqual([{ id: approved, kind: 'personal', name: `@${bob.username}` }]);

    const send = await h.call(`/api/v1/conversations/${approved}/messages`, {
      token: botToken, body: { text: 'hello from bot' },
      headers: { 'Idempotency-Key': 'scope-send-0001' },
    });
    expect(send.status).toBe(201);
    const read = await h.call(`/api/v1/conversations/${approved}/messages`, { token: botToken });
    const msgs = ((await read.json()) as any).messages;
    expect(msgs.some((m: any) => m.text === 'hello from bot' && m.sender === alice.username)).toBe(true);

    // Same owner, unapproved conversation: read AND send denied.
    const deniedRead = await h.call(`/api/v1/conversations/${other}/messages`, { token: botToken });
    expect(deniedRead.status).toBe(403);
    expect(((await deniedRead.json()) as any).error.code).toBe('conversation_not_approved');
    const deniedSend = await h.call(`/api/v1/conversations/${other}/messages`, {
      token: botToken, body: { text: 'sneak' }, headers: { 'Idempotency-Key': 'scope-send-0002' },
    });
    expect(deniedSend.status).toBe(403);
    // No token / garbage token: 401.
    expect((await h.call('/api/v1/conversations')).status).toBe(401);
    expect((await h.call('/api/v1/conversations', { token: 'vcbot_notrealnotrealnotreal' })).status).toBe(401);
    // Management list never re-shows the token.
    const mgmt = await h.call('/api/bots', { token: alice.token });
    expect(JSON.stringify(await mgmt.json())).not.toContain(botToken);
  });

  it('owner cannot approve a conversation they are not in; bad webhook/events rejected', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const carol = await h.signup('carol');
    const bc = await h.personal(bob, carol.username);
    const mine = await h.personal(alice, bob.username);
    const foreign = await h.createBot(alice, { name: 'X', conversations: [bc] });
    expect(foreign.res.status).toBe(403);
    const missing = await h.createBot(alice, { name: 'X', conversations: ['ZZZZZZ'] });
    expect(missing.res.status).toBe(404);
    for (const webhookUrl of ['http://hooks.example.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://10.0.0.5/x']) {
      const bad = await h.createBot(alice, { name: 'X', conversations: [mine], webhookUrl });
      expect(bad.res.status).toBe(400);
    }
    const badEvents = await h.createBot(alice, { name: 'X', conversations: [mine], events: ['message.nope'] });
    expect(badEvents.res.status).toBe(400);
  });
});

describe('v1.2.69 idempotency + file rules', () => {
  it('replay posts zero duplicates; key reuse with other body is 422; missing key 400', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { data } = await h.createBot(alice, { name: 'Agent', conversations: [room] });
    const botToken = data.token as string;
    const send = (body: unknown, key?: string) => h.call(`/api/v1/conversations/${room}/messages`, {
      token: botToken, body, headers: key ? { 'Idempotency-Key': key } : {},
    });
    expect((await send({ text: 'no key' })).status).toBe(400);
    const first = await send({ text: 'once only' }, 'idem-key-00001');
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as any).message.id;
    const replay = await send({ text: 'once only' }, 'idem-key-00001');
    expect(replay.status).toBe(201);
    expect(replay.headers.get('Idempotent-Replay')).toBe('true');
    expect(((await replay.json()) as any).message.id).toBe(firstId);
    const reuse = await send({ text: 'different body' }, 'idem-key-00001');
    expect(reuse.status).toBe(422);
    const read = await h.call(`/api/v1/conversations/${room}/messages`, { token: botToken });
    const msgs = ((await read.json()) as any).messages;
    expect(msgs.filter((m: any) => m.text === 'once only')).toHaveLength(1);
    expect(msgs.some((m: any) => m.text === 'different body')).toBe(false);
    // 2000-char rule unchanged.
    const long = await send({ text: 'x'.repeat(2001) }, 'idem-key-00002');
    expect(long.status).toBe(413);
  });

  it('file send uses same type/signature/3MB rules', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { data } = await h.createBot(alice, { name: 'Agent', conversations: [room] });
    const botToken = data.token as string;
    const content = Buffer.from('# Report\nsab theek hai\n');
    const okRes = await h.call(`/api/v1/conversations/${room}/files`, {
      token: botToken, headers: { 'Idempotency-Key': 'file-key-00001' },
      body: {
        name: 'report.md', type: 'text/markdown', size: content.length,
        dataBase64: content.toString('base64'), caption: 'Report attached',
      },
    });
    expect(okRes.status).toBe(201);
    expect(((await okRes.json()) as any).message.attachment).toMatchObject({ name: 'report.md', type: 'text/markdown' });
    const exe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
    const badRes = await h.call(`/api/v1/conversations/${room}/files`, {
      token: botToken, headers: { 'Idempotency-Key': 'file-key-00002' },
      body: { name: 'evil.md', type: 'text/markdown', size: exe.length, dataBase64: exe.toString('base64') },
    });
    expect(badRes.status).toBe(400);
    const big = Buffer.alloc(3 * 1024 * 1024 + 1, 97);
    const bigRes = await h.call(`/api/v1/conversations/${room}/files`, {
      token: botToken, headers: { 'Idempotency-Key': 'file-key-00003' },
      body: { name: 'big.txt', type: 'text/plain', size: big.length, dataBase64: big.toString('base64') },
    });
    expect(bigRes.status).toBe(413);
  });
});

describe('v1.2.69 read/state/cursor + approval decision', () => {
  it('cursor paging, mark read, delivery/read state, approval via API', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { data } = await h.createBot(alice, { name: 'Agent', conversations: [room] });
    const botToken = data.token as string;
    const botSend = async (text: string, key: string) => {
      const r = await h.call(`/api/v1/conversations/${room}/messages`, {
        token: botToken, body: { text }, headers: { 'Idempotency-Key': key },
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as any).message.id as string;
    };
    const m1 = await botSend('pehla', 'cursor-key-001');
    const m2 = await botSend('dusra', 'cursor-key-002');
    const after = await h.call(`/api/v1/conversations/${room}/messages?after=${m1}`, { token: botToken });
    const afterMsgs = ((await after.json()) as any).messages;
    expect(afterMsgs.map((m: any) => m.id)).toEqual([m2]);
    const badCursor = await h.call(`/api/v1/conversations/${room}/messages?after=nope-nope`, { token: botToken });
    expect(badCursor.status).toBe(404);

    // Bob posts as a normal user; bot marks it read.
    const bobPost = await h.call(`/api/rooms/${room}/post`, {
      token: bob.token, body: { messageId: 'bob-msg-000001', text: 'bob here' },
    });
    expect(bobPost.status).toBe(200);
    const mark = await h.call(`/api/v1/conversations/${room}/read`, {
      token: botToken, body: { messageId: 'bob-msg-000001' },
    });
    expect(mark.status).toBe(200);
    expect(((await mark.json()) as any).updated).toBeGreaterThan(0);

    // Bob already replied above: reply-implies-read (v1.2.69) stamps
    // earlier messages read by bob even without a receipt frame.
    const state1 = await h.call(`/api/v1/conversations/${room}/messages/${m2}/state`, { token: botToken });
    expect(((await state1.json()) as any).state).toBe('read');
    const bobRead = await h.call(`/api/rooms/${room}/receipts`, {
      token: bob.token, body: { kind: 'read', messageId: m2 },
    });
    expect(bobRead.status).toBe(200);
    const state2 = await h.call(`/api/v1/conversations/${room}/messages/${m2}/state`, { token: botToken });
    const s2 = (await state2.json()) as any;
    expect(s2.state).toBe('read');
    expect(s2.readBy[bob.username]).toBeGreaterThan(0);

    // Approval card via API, bob decides in chat, bot reads decision.
    const appr = await h.call(`/api/v1/conversations/${room}/approvals`, {
      token: botToken, headers: { 'Idempotency-Key': 'appr-key-00001' },
      body: { title: 'Deploy v2?', detail: 'Tests green' },
    });
    expect(appr.status).toBe(201);
    const approval = ((await appr.json()) as any).approval;
    expect(approval.decision).toBeNull();
    const replay = await h.call(`/api/v1/conversations/${room}/approvals`, {
      token: botToken, headers: { 'Idempotency-Key': 'appr-key-00001' },
      body: { title: 'Deploy v2?', detail: 'Tests green' },
    });
    expect(((await replay.json()) as any).approval.id).toBe(approval.id);
    const decide = await h.call(`/api/rooms/${room}/approval-decide`, {
      token: bob.token, body: { approvalId: approval.id, action: 'approve' },
    });
    expect(decide.status).toBe(200);
    const got = await h.call(`/api/v1/conversations/${room}/approvals/${approval.id}`, { token: botToken });
    const decision = ((await got.json()) as any).approval.decision;
    expect(decision).toMatchObject({ action: 'approve', by: bob.username });
    const list = await h.call(`/api/v1/conversations/${room}/approvals`, { token: botToken });
    expect(((await list.json()) as any).approvals).toHaveLength(1);
  });
});

describe('v1.2.69 webhooks', () => {
  it('signed events for create/edit/delete/read/approval, verify fails on tamper', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { data } = await h.createBot(alice, {
      name: 'Agent', conversations: [room], webhookUrl: 'https://hooks.example.com/voidchat',
    });
    const secret = data.webhookSecret as string;
    expect(secret).toMatch(/^vcwhsec_/);
    expect(JSON.stringify(data.bot)).not.toContain(secret);

    const started = Date.now();
    await h.call(`/api/rooms/${room}/post`, {
      token: bob.token, body: { messageId: 'wh-msg-0000001', text: 'webhook wala' },
    });
    await h.fireAlarm(); // alarm was armed for "now" at enqueue
    expect(Date.now() - started).toBeLessThan(5000);
    expect(h.captured).toHaveLength(1);
    const first = h.captured[0];
    const payload = JSON.parse(first.body);
    expect(payload.type).toBe('message.created');
    expect(payload.conversationId).toBe(room);
    expect(payload.data.message).toMatchObject({ id: 'wh-msg-0000001', sender: bob.username, text: 'webhook wala' });
    expect(first.headers['x-voidchat-event-id']).toBe(payload.id);
    // Signature verifies with the secret; tampered body / wrong
    // secret / stale timestamp all reject.
    const ts = first.headers['x-voidchat-timestamp'];
    const sig = first.headers['x-voidchat-signature'];
    expect(await verifyWebhookSignature(secret, ts, first.body, sig)).toBe(true);
    expect(await verifyWebhookSignature(secret, ts, first.body.replace('webhook', 'hacked'), sig)).toBe(false);
    expect(await verifyWebhookSignature('vcwhsec_wrongwrongwrong', ts, first.body, sig)).toBe(false);
    expect(await verifyWebhookSignature(secret, String(Number(ts) - 3600), first.body, sig)).toBe(false);
    expect(await verifyWebhookSignature(secret, ts, first.body, 'sha256=deadbeef')).toBe(false);

    // Edit + delete + approval decision events.
    await h.call(`/api/rooms/${room}/edit-message`, {
      token: bob.token, body: { messageId: 'wh-msg-0000001', text: 'edited text' },
    });
    await h.call(`/api/rooms/${room}/delete-message`, {
      token: bob.token, body: { messageId: 'wh-msg-0000001' },
    });
    const appr = await h.call(`/api/v1/conversations/${room}/approvals`, {
      token: data.token, headers: { 'Idempotency-Key': 'wh-appr-000001' },
      body: { title: 'Ship it?' },
    });
    const approval = ((await appr.json()) as any).approval;
    await h.call(`/api/rooms/${room}/approval-decide`, {
      token: bob.token, body: { approvalId: approval.id, action: 'reject', note: 'ruk jao' },
    });
    await h.fireAlarm();
    const types = h.captured.map((c) => JSON.parse(c.body).type);
    expect(types).toContain('message.edited');
    expect(types).toContain('message.deleted');
    expect(types).toContain('approval.created');
    const decided = h.captured.map((c) => JSON.parse(c.body)).find((p) => p.type === 'approval.decided');
    expect(decided.data.approval.decision).toMatchObject({ action: 'reject', by: bob.username });
    // Every delivery was signed correctly.
    for (const c of h.captured) {
      expect(await verifyWebhookSignature(secret, c.headers['x-voidchat-timestamp'], c.body, c.headers['x-voidchat-signature'])).toBe(true);
    }
  });

  it('retry with backoff keeps the same event id, then delivers', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    await h.createBot(alice, {
      name: 'Agent', conversations: [room], webhookUrl: 'https://hooks.example.com/voidchat',
    });
    h.setWebhookStatus(500);
    await h.call(`/api/rooms/${room}/post`, {
      token: bob.token, body: { messageId: 'wh-retry-00001', text: 'retry me' },
    });
    await h.fireAlarm();
    expect(h.captured).toHaveLength(1);
    const pending = [...h.authMap.entries()].filter(([k]) => k.startsWith('whdel:'));
    expect(pending).toHaveLength(1);
    const record = pending[0][1] as any;
    expect(record.attempts).toBe(1);
    expect(record.nextAttemptAt).toBeGreaterThan(Date.now() + 4000); // backoff, not a hot loop
    // Receiver recovers; advance the due time and fire again.
    h.setWebhookStatus(200);
    h.authMap.set(pending[0][0], { ...record, nextAttemptAt: Date.now() - 1 });
    await h.fireAlarm();
    expect(h.captured).toHaveLength(2);
    expect(JSON.parse(h.captured[1].body).id).toBe(JSON.parse(h.captured[0].body).id);
    expect([...h.authMap.keys()].filter((k) => k.startsWith('whdel:'))).toHaveLength(0);
  });
});

describe('v1.2.69 rotation, revoke, rate limit, audit', () => {
  it('rotate kills old token, revoke rejects immediately, audit has the trail', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { data } = await h.createBot(alice, { name: 'Agent', conversations: [room] });
    const botId = data.bot.id as string;
    const oldToken = data.token as string;
    expect((await h.call('/api/v1/conversations', { token: oldToken })).status).toBe(200);
    const rotated = await h.call(`/api/bots/${botId}/rotate`, { token: alice.token, body: {} });
    const newToken = ((await rotated.json()) as any).token as string;
    expect(newToken).not.toBe(oldToken);
    expect((await h.call('/api/v1/conversations', { token: oldToken })).status).toBe(401);
    expect((await h.call('/api/v1/conversations', { token: newToken })).status).toBe(200);
    const revoked = await h.call(`/api/bots/${botId}/revoke`, { token: alice.token, body: {} });
    expect(revoked.status).toBe(200);
    expect((await h.call('/api/v1/conversations', { token: newToken })).status).toBe(401);
    const auditRes = await h.call(`/api/bots/${botId}/audit`, { token: alice.token });
    const audit = ((await auditRes.json()) as any).audit;
    const actions = audit.map((a: any) => a.action);
    expect(actions).toContain('bot.created');
    expect(actions).toContain('bot.rotated');
    expect(actions).toContain('bot.revoked');
    expect(actions).toContain('api.conversations.list');
    expect(JSON.stringify(audit)).not.toContain(newToken);
    // Another owner cannot see or revoke this bot.
    const mallory = await h.signup('mallory');
    expect((await h.call(`/api/bots/${botId}`, { token: mallory.token })).status).toBe(404);
    expect((await h.call(`/api/bots/${botId}/revoke`, { token: mallory.token, body: {} })).status).toBe(404);
  });

  it('send rate limit: 30/min per bot, then 429', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { data } = await h.createBot(alice, { name: 'Agent', conversations: [room] });
    let lastStatus = 0;
    for (let i = 0; i < 31; i += 1) {
      const r = await h.call(`/api/v1/conversations/${room}/messages`, {
        token: data.token, body: { text: `spam ${i}` },
        headers: { 'Idempotency-Key': `rate-key-${String(i).padStart(4, '0')}` },
      });
      lastStatus = r.status;
      if (i < 30) expect(r.status).toBe(201);
    }
    expect(lastStatus).toBe(429);
  });
});

describe('v1.2.69 group + saved + update', () => {
  it('bot works in a fresh group (room auto-init) and Saved Messages', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const groupRes = await h.call('/api/groups', { token: alice.token, body: { name: 'Team' } });
    expect(groupRes.status).toBe(201);
    const group = ((await groupRes.json()) as any).group;
    // Saved code is deterministic; compute it the same way the app does.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`saved:${alice.username}`));
    const savedCode = `S${[...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase().slice(0, 11)}`;
    const { res, data } = await h.createBot(alice, {
      name: 'Agent', conversations: [group.roomCode, savedCode],
    });
    expect(res.status).toBe(201);
    const send = await h.call(`/api/v1/conversations/${group.roomCode}/messages`, {
      token: data.token, body: { text: 'group me bot' },
      headers: { 'Idempotency-Key': 'group-key-0001' },
    });
    expect(send.status).toBe(201);
    const savedSend = await h.call(`/api/v1/conversations/${savedCode}/messages`, {
      token: data.token, body: { text: 'note to self' },
      headers: { 'Idempotency-Key': 'saved-key-0001' },
    });
    expect(savedSend.status).toBe(201);
    const list = await h.call('/api/v1/conversations', { token: data.token });
    const convs = ((await list.json()) as any).conversations;
    expect(convs).toContainEqual({ id: group.roomCode, kind: 'group', name: 'Team' });
    expect(convs).toContainEqual({ id: savedCode, kind: 'saved', name: 'Saved Messages' });
    // Bob is not in the group: approving it for his bot is denied.
    const denied = await h.createBot(bob, { name: 'Nope', conversations: [group.roomCode] });
    expect(denied.res.status).toBe(403);
  });

  it('update scope + webhook secret rotation take effect at once', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const carol = await h.signup('carol');
    const roomAB = await h.personal(alice, bob.username);
    const roomAC = await h.personal(alice, carol.username);
    const { data } = await h.createBot(alice, {
      name: 'Agent', conversations: [roomAB], webhookUrl: 'https://hooks.example.com/voidchat',
    });
    const botId = data.bot.id;
    const upd = await h.call(`/api/bots/${botId}/update`, {
      token: alice.token, body: { conversations: [roomAC], rotateWebhookSecret: true },
    });
    expect(upd.status).toBe(200);
    const updData = (await upd.json()) as any;
    expect(updData.webhookSecret).toMatch(/^vcwhsec_/);
    expect(updData.webhookSecret).not.toBe(data.webhookSecret);
    expect((await h.call(`/api/v1/conversations/${roomAB}/messages`, { token: data.token })).status).toBe(403);
    expect((await h.call(`/api/v1/conversations/${roomAC}/messages`, { token: data.token })).status).toBe(200);
    // New deliveries sign with the new secret, not the old one.
    await h.call(`/api/rooms/${roomAC}/post`, {
      token: carol.token, body: { messageId: 'upd-msg-000001', text: 'naya secret' },
    });
    await h.fireAlarm();
    expect(h.captured).toHaveLength(1);
    const c = h.captured[0];
    expect(await verifyWebhookSignature(updData.webhookSecret, c.headers['x-voidchat-timestamp'], c.body, c.headers['x-voidchat-signature'])).toBe(true);
    expect(await verifyWebhookSignature(data.webhookSecret, c.headers['x-voidchat-timestamp'], c.body, c.headers['x-voidchat-signature'])).toBe(false);
  });

  it('read receipt webhook fires with actor + updates', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { data } = await h.createBot(alice, {
      name: 'Agent', conversations: [room], webhookUrl: 'https://hooks.example.com/voidchat',
      events: ['message.read'],
    });
    const send = await h.call(`/api/v1/conversations/${room}/messages`, {
      token: data.token, body: { text: 'padh lena' },
      headers: { 'Idempotency-Key': 'readwh-key-001' },
    });
    const msgId = ((await send.json()) as any).message.id;
    await h.fireAlarm();
    expect(h.captured).toHaveLength(0); // message.created not subscribed
    await h.call(`/api/rooms/${room}/receipts`, {
      token: bob.token, body: { kind: 'read', messageId: msgId },
    });
    await h.fireAlarm();
    expect(h.captured).toHaveLength(1);
    const payload = JSON.parse(h.captured[0].body);
    expect(payload.type).toBe('message.read');
    expect(payload.data.actor).toBe(bob.username);
    expect(payload.data.updates[0].messageId).toBe(msgId);
  });
});

describe('v1.2.69 docs + version', () => {
  it('API docs cover endpoints, errors, webhook verify, changelog', () => {
    const docs = readFileSync('docs/API.md', 'utf8');
    for (const needle of [
      '/api/v1/conversations', 'Idempotency-Key', 'conversation_not_approved',
      'X-VoidChat-Signature', 'approval.decided', 'message_too_long',
      '## Changelog', '1.2.62',
    ]) expect(docs).toContain(needle);
  });
  it('version is 1.2.90 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.90'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.90"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.90');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.90'");
  });
});
