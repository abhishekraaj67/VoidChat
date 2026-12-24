import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';

// v1.2.87: the one-time token dialog's test button now uses the
// one-chat shortcut — "Personal chat me test bhejo (bina ID)"
// posts to POST /api/v1/messages with only the bot token, no
// conversation id to find, and shows which chat it landed in +
// message id + tick state. Several approved chats -> the 409 is
// shown in plain words (shortcut is for one-chat bots), never a
// guess. Token stays in memory for that call only.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.87 bina-ID test button wiring', () => {
  const bots = read('src/client/components/BotsSection.tsx');
  const api = read('src/services/api.ts');

  it('one clear shortcut button in the token dialog, no explicit-id test', () => {
    expect(bots).toContain('Personal chat me test bhejo (bina ID)');
    expect(bots).toContain('sendBotTestMessage(token)');
    expect(bots).not.toContain('sendBotTestMessage(token, target)');
    expect(bots).not.toContain('API test message bhejo');
    // Result names the chat it landed in, plus id + tick.
    expect(bots).toContain('labelOf(testResult.conversationId)');
    expect(bots).toContain('message id {testResult.messageId}, tick: {testResult.state}');
    // One successful test per dialog — no accidental double-send.
    expect(bots).toContain('disabled={testBusy || !!testResult || testUncertain}');
    expect(bots).not.toContain('localStorage');
  });

  it('test call is POST /api/v1/messages, token only, idempotency key', () => {
    expect(api).toContain('export async function sendBotTestMessage(\n  token: string,');
    expect(api).toContain('`${getApiBaseUrl()}/api/v1/messages`');
    expect(api).toContain("credentials: 'omit'");
    expect(api).toContain('Authorization: `Bearer ${token}`');
    expect(api).toContain('const idempotencyKey = crypto.randomUUID();');
    expect(api).toContain("'Idempotency-Key': idempotencyKey");
    // Tick state still read back through the explicit state route.
    expect(api).toContain('/messages/${encodeURIComponent(messageId)}/state');
    // 409s become plain dialog words, not raw server text.
    expect(api).toContain("code === 'multiple_approved_conversations'");
    expect(api).toContain('Ye shortcut ek-chat bot ke liye hai');
    expect(api).toContain("code === 'no_approved_conversation'");
  });

  it('version is 1.2.90 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
    expect(read('docs/API.md')).toContain('Version 1.2.90');
  });
});

let harnessSeq = 0;
function harness() {
  harnessSeq += 1;
  const suffix = String(harnessSeq);
  const authFake = fakeState();
  const rooms = new Map<string, RoomDurableObject>();
  const env: Record<string, unknown> = {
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
  const createBot = async (owner: { token: string }, conversations: string[]) => {
    const res = await call('/api/bots', { token: owner.token, body: { name: 'Agent', conversations } });
    expect(res.status).toBe(201);
    const data = (await res.json()) as Record<string, any>;
    return { botId: data.bot.id as string, botToken: data.token as string };
  };
  return { call, signup, personal, createBot, authMap: authFake.map };
}

describe('v1.2.87 test button API contract (exactly what the dialog sends)', () => {
  it('one-chat bot: POST /api/v1/messages lands in the personal chat, id + tick + conversationId back', async () => {
    const h = harness();
    const me = await h.signup('manager');
    const abhishek = await h.signup('abhishek');
    const room = await h.personal(me, abhishek.username);
    const { botToken } = await h.createBot(me, [room]);

    const sent = await h.call('/api/v1/messages', {
      token: botToken,
      headers: { 'Idempotency-Key': 'dialog-test-0001' },
      body: { text: 'VoidChat API test message — bot token kaam kar raha hai ✓' },
    });
    expect(sent.status).toBe(201);
    const message = ((await sent.json()) as any).message;
    expect(message.id).toBeTruthy();
    expect(message.state).toBe('sent');
    expect(message.conversationId).toBe(room);
    expect(message.sender).toBe(me.username);

    // The dialog then reads tick state via the explicit route.
    const state = await h.call(`/api/v1/conversations/${room}/messages/${message.id}/state`, { token: botToken });
    expect(state.status).toBe(200);
    expect(['sent', 'delivered', 'read']).toContain(((await state.json()) as any).state);

    // Replay with the same key never double-posts.
    const replay = await h.call('/api/v1/messages', {
      token: botToken,
      headers: { 'Idempotency-Key': 'dialog-test-0001' },
      body: { text: 'VoidChat API test message — bot token kaam kar raha hai ✓' },
    });
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as any).message.id).toBe(message.id);
  });

  it('several approved chats: 409 multiple_approved_conversations with the list, nothing sent', async () => {
    const h = harness();
    const me = await h.signup('manager');
    const one = await h.signup('one');
    const two = await h.signup('two');
    const roomA = await h.personal(me, one.username);
    const roomB = await h.personal(me, two.username);
    const { botToken } = await h.createBot(me, [roomA, roomB]);

    const res = await h.call('/api/v1/messages', {
      token: botToken,
      headers: { 'Idempotency-Key': 'dialog-test-0002' },
      body: { text: 'VoidChat API test message — bot token kaam kar raha hai ✓' },
    });
    expect(res.status).toBe(409);
    const data = (await res.json()) as any;
    expect(data.error.code).toBe('multiple_approved_conversations');
    expect(data.conversations).toHaveLength(2);
    expect(data.conversations.map((c: any) => c.name)).toContain(`@${one.username}`);

    const readBack = await h.call(`/api/v1/conversations/${roomA}/messages`, { token: botToken });
    expect(((await readBack.json()) as any).messages).toHaveLength(0);
  });

  it('no approved chat: 409 no_approved_conversation', async () => {
    const h = harness();
    const me = await h.signup('manager');
    const peer = await h.signup('peer');
    const room = await h.personal(me, peer.username);
    const { botId, botToken } = await h.createBot(me, [room]);
    // Creation/update require 1-50 chats; a zero-scope bot can only
    // exist from older/edge state, so seed it directly.
    const record = structuredClone(h.authMap.get(`bot:${botId}`)) as { conversations: string[] };
    record.conversations = [];
    h.authMap.set(`bot:${botId}`, record);

    const res = await h.call('/api/v1/messages', {
      token: botToken,
      headers: { 'Idempotency-Key': 'dialog-test-0003' },
      body: { text: 'VoidChat API test message — bot token kaam kar raha hai ✓' },
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error.code).toBe('no_approved_conversation');
  });
});
