import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';

// v1.2.86: one-chat bot shortcut. A bot approved for exactly one
// conversation (the usual personal-chat agent) reads/sends via
// GET/POST /api/v1/messages and /api/v1/approvals with NO
// conversation id to find first. Zero or several approved chats is
// a clear 409, never a guess. The explicit
// /conversations/{id}/... routes keep working unchanged, and scope
// is still checked before any room is touched.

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

describe('v1.2.86 one-chat shortcut', () => {
  it('one approved chat: send/read/approval without any conversation id', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const carol = await h.signup('carol');
    const room = await h.personal(alice, bob.username);
    const other = await h.personal(alice, carol.username);
    const { botToken } = await h.createBot(alice, [room]);

    // Send with no id anywhere; idempotency rules unchanged.
    const noKey = await h.call('/api/v1/messages', { token: botToken, body: { text: 'no key' } });
    expect(noKey.status).toBe(400);
    const send = await h.call('/api/v1/messages', {
      token: botToken, body: { text: 'seedha personal chat me' },
      headers: { 'Idempotency-Key': 'shortcut-send-01' },
    });
    expect(send.status).toBe(201);
    const sent = ((await send.json()) as any).message;
    expect(sent.conversationId).toBe(room);
    expect(sent.text).toBe('seedha personal chat me');

    // Replay with the same key posts no duplicate.
    const replay = await h.call('/api/v1/messages', {
      token: botToken, body: { text: 'seedha personal chat me' },
      headers: { 'Idempotency-Key': 'shortcut-send-01' },
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get('Idempotent-Replay')).toBe('true');

    // Read back with no id; exactly one copy, in the approved chat.
    const read = await h.call('/api/v1/messages', { token: botToken });
    expect(read.status).toBe(200);
    const readData = (await read.json()) as any;
    expect(readData.conversationId).toBe(room);
    expect(readData.messages.filter((m: any) => m.text === 'seedha personal chat me')).toHaveLength(1);

    // Approval card shortcut, then list it back the same way.
    const appr = await h.call('/api/v1/approvals', {
      token: botToken, body: { title: 'Deploy karein?', detail: 'Tests green' },
      headers: { 'Idempotency-Key': 'shortcut-appr-01' },
    });
    expect(appr.status).toBe(201);
    expect(((await appr.json()) as any).conversationId).toBe(room);
    const apprList = await h.call('/api/v1/approvals', { token: botToken });
    expect(apprList.status).toBe(200);
    expect(((await apprList.json()) as any).approvals).toHaveLength(1);

    // Explicit route unchanged; unapproved chat still denied.
    const explicit = await h.call(`/api/v1/conversations/${room}/messages`, { token: botToken });
    expect(explicit.status).toBe(200);
    const denied = await h.call(`/api/v1/conversations/${other}/messages`, {
      token: botToken, body: { text: 'sneak' }, headers: { 'Idempotency-Key': 'shortcut-send-02' },
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as any).error.code).toBe('conversation_not_approved');
  });

  it('several approved chats: clear 409 with id + name list, explicit route still works', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const carol = await h.signup('carol');
    const roomB = await h.personal(alice, bob.username);
    const roomC = await h.personal(alice, carol.username);
    const { botToken } = await h.createBot(alice, [roomB, roomC]);

    for (const attempt of [
      () => h.call('/api/v1/messages', { token: botToken }),
      () => h.call('/api/v1/messages', {
        token: botToken, body: { text: 'kis me bhejun?' },
        headers: { 'Idempotency-Key': 'shortcut-multi-1' },
      }),
      () => h.call('/api/v1/approvals', {
        token: botToken, body: { title: 'Deploy?' },
        headers: { 'Idempotency-Key': 'shortcut-multi-2' },
      }),
    ]) {
      const res = await attempt();
      expect(res.status).toBe(409);
      const data = (await res.json()) as any;
      expect(data.error.code).toBe('multiple_approved_conversations');
      expect(data.conversations).toEqual([
        { id: roomB, kind: 'personal', name: `@${bob.username}` },
        { id: roomC, kind: 'personal', name: `@${carol.username}` },
      ]);
    }

    // Nothing was sent anywhere by the refused shortcut calls.
    const readB = await h.call(`/api/v1/conversations/${roomB}/messages`, { token: botToken });
    expect(((await readB.json()) as any).messages).toHaveLength(0);

    // Picking an id explicitly works exactly as before.
    const send = await h.call(`/api/v1/conversations/${roomC}/messages`, {
      token: botToken, body: { text: 'chun kar bheja' },
      headers: { 'Idempotency-Key': 'shortcut-multi-3' },
    });
    expect(send.status).toBe(201);
  });

  it('zero approved chats: clear 409 telling the owner to approve one first', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const { botId, botToken } = await h.createBot(alice, [room]);
    // Creation requires 1-50 chats; a zero-scope bot can only exist
    // from older/edge state, so seed it directly.
    const record = structuredClone(h.authMap.get(`bot:${botId}`)) as { conversations: string[] };
    record.conversations = [];
    h.authMap.set(`bot:${botId}`, record);

    for (const attempt of [
      () => h.call('/api/v1/messages', { token: botToken }),
      () => h.call('/api/v1/messages', {
        token: botToken, body: { text: 'hello?' },
        headers: { 'Idempotency-Key': 'shortcut-zero-01' },
      }),
      () => h.call('/api/v1/approvals', {
        token: botToken, body: { title: 'Deploy?' },
        headers: { 'Idempotency-Key': 'shortcut-zero-02' },
      }),
    ]) {
      const res = await attempt();
      expect(res.status).toBe(409);
      const data = (await res.json()) as any;
      expect(data.error.code).toBe('no_approved_conversation');
      expect(data.error.message).toContain('Approve one chat');
    }
  });

  it('version is 1.2.86 everywhere it is displayed', () => {
    const read = (p: string) => readFileSync(p, 'utf8');
    expect(read('src/version.ts')).toContain('1.2.86');
    expect(read('package.json')).toContain('"version": "1.2.86"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.86');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.86'");
    expect(read('docs/API.md')).toContain('Version 1.2.86');
    expect(read('docs/API.md')).toContain('/api/v1/messages');
  });
});
