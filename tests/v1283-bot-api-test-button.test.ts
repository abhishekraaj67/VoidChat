import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';

// v1.2.85: "API test message bhejo" button inside the one-time
// token dialog. While the token is still on screen, one tap sends
// a real bot-API message to the first approved chat and shows the
// message id + tick state — the browser has no console, so this
// is how an agent verifies the API actually works. The token is
// used in memory for that call only, never stored or reported.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.85 API test button wiring', () => {
  const bots = read('src/client/components/BotsSection.tsx');
  const api = read('src/services/api.ts');

  it('token dialog offers the bina-ID test button (v1.2.88 shortcut)', () => {
    expect(bots).toContain('Personal chat me test bhejo (bina ID)');
    expect(bots).toContain('sendBotTestMessage(token)');
    expect(bots).toContain('labelOf(testResult.conversationId)');
    expect(bots).toContain('conversations: r.bot.conversations');
    // Result shows message id + tick state; error is honest.
    expect(bots).toContain('message id {testResult.messageId}, tick: {testResult.state}');
    expect(bots).toContain('testError');
    // One successful test per dialog — no accidental double-send.
    expect(bots).toContain('disabled={testBusy || !!testResult || testUncertain}');
  });

  it('test call uses only the bot token, with an idempotency key', () => {
    expect(api).toContain('export async function sendBotTestMessage');
    expect(api).toContain("credentials: 'omit'");
    expect(api).toContain('Authorization: `Bearer ${token}`');
    expect(api).toContain('const idempotencyKey = crypto.randomUUID();');
    expect(api).toContain("'Idempotency-Key': idempotencyKey");
    expect(api).toContain('`${getApiBaseUrl()}/api/v1/messages`');
    expect(api).toContain('/state`');
    // Token never persisted by the test path.
    expect(bots).not.toContain('localStorage');
  });

  it('version is 1.2.90 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
    expect(read('docs/API.md')).toContain('Version 1.2.90');
  });
});

let seq = 0;
function harness() {
  seq += 1;
  const suffix = String(seq);
  const rooms = new Map<string, RoomDurableObject>();
  const authState = fakeState();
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
  const auth = new AuthDurableObject(authState.state as never, env as never);
  const call = (path: string, opts: {
    method?: string; body?: unknown; token?: string; headers?: Record<string, string>;
  } = {}) =>
    worker.fetch(new Request(`https://voidchat.test${path}`, {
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
    return { username, token: ((await res.json()) as { token: string }).token };
  };
  return { call, signup };
}

describe('v1.2.85 test message through the real bot API', () => {
  it('send returns message id + tick state, state endpoint agrees, replay does not double-post', async () => {
    const h = harness();
    const me = await h.signup('agent');
    const other = await h.signup('manager');
    const personal = await h.call('/api/personal', { token: me.token, body: { other: other.username } });
    const roomCode = ((await personal.json()) as { roomCode: string }).roomCode;

    const created = await h.call('/api/bots', {
      token: me.token,
      body: { name: 'Manager12 agent', conversations: [roomCode] },
    });
    expect(created.status).toBe(201);
    const { token } = (await created.json()) as { token: string };

    // Exactly what the dialog button does: bot token only.
    const key = 'test-button-key-0001';
    const sent = await h.call(`/api/v1/conversations/${roomCode}/messages`, {
      token,
      headers: { 'Idempotency-Key': key },
      body: { text: 'VoidChat API test message — bot token kaam kar raha hai ✓' },
    });
    expect(sent.status).toBe(201);
    const message = ((await sent.json()) as {
      message: { id: string; state: string; sender: string };
    }).message;
    expect(message.id).toBeTruthy();
    expect(message.state).toBe('sent');
    expect(message.sender).toBe(me.username);

    const state = await h.call(`/api/v1/conversations/${roomCode}/messages/${message.id}/state`, { token });
    expect(state.status).toBe(200);
    const stateBody = (await state.json()) as { state: string };
    expect(['sent', 'delivered', 'read']).toContain(stateBody.state);

    // Same idempotency key replays, never double-posts.
    const replay = await h.call(`/api/v1/conversations/${roomCode}/messages`, {
      token,
      headers: { 'Idempotency-Key': key },
      body: { text: 'VoidChat API test message — bot token kaam kar raha hai ✓' },
    });
    expect(replay.status).toBe(201);
    const replayMessage = ((await replay.json()) as { message: { id: string } }).message;
    expect(replayMessage.id).toBe(message.id);
  });
});
