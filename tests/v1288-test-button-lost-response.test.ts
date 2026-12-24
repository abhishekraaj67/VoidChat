import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { sendBotTestMessage } from '../src/services/api.ts';

// v1.2.88: live bug 24 Dec 10:50 IST — "Personal chat me test
// bhejo (bina ID)" delivered the message to the personal chat
// (single tick, Sent to server) but the dialog showed "Network
// error. Check connection." with no chat name / id / tick. The
// send had succeeded server-side; only its response was lost
// (fetch throw / 10s timeout in fetchWithTimeout), and the
// dialog reported that as a failed send. The tick-state read
// was already failure-tolerant, so the false error could only
// come from the POST itself.
// Fix: keep ONE Idempotency-Key for send + replay. A lost
// response (no status, or 5xx) replays the same key once —
// the server returns the original message, never a duplicate
// (server replay itself is covered in v1287). Still
// unconfirmed -> say plainly the message may already have
// gone and to look in the chat, never "nothing was sent".

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
afterEach(() => vi.restoreAllMocks());

const sentBody = {
  message: { id: 'bot-abc123', conversationId: 'ROOM1234', state: 'sent' },
};
const json = (body: unknown, status = 201) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

describe('v1.2.88 test button lost-response replay', () => {
  it('send lands but response is lost: same-key replay returns id/chat/tick, no duplicate key', async () => {
    const posts: { key: string; credentials?: string; auth?: string }[] = [];
    let postCount = 0;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const url = String(input);
      if (url.endsWith('/state')) return json({ state: 'delivered' }, 200);
      postCount += 1;
      const headers = init.headers as Record<string, string>;
      posts.push({
        key: headers['Idempotency-Key'],
        credentials: init.credentials,
        auth: headers.Authorization,
      });
      if (postCount === 1) throw new TypeError('network drop after server took it');
      return json(sentBody);
    });
    const result = await sendBotTestMessage('vcbot_test');
    expect(result).toEqual({ messageId: 'bot-abc123', state: 'delivered', conversationId: 'ROOM1234' });
    expect(posts).toHaveLength(2);
    // Same key on the replay is what makes a duplicate impossible.
    expect(posts[1].key).toBe(posts[0].key);
    expect(posts[0].key.length).toBeGreaterThanOrEqual(8);
    expect(posts.every((p) => p.credentials === 'omit')).toBe(true);
    expect(posts.every((p) => p.auth === 'Bearer vcbot_test')).toBe(true);
  });

  it('5xx then idempotency_in_progress: waits and replays again with the same key', async () => {
    const keys: string[] = [];
    let postCount = 0;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      if (String(input).endsWith('/state')) return json({ state: 'sent' }, 200);
      postCount += 1;
      keys.push((init.headers as Record<string, string>)['Idempotency-Key']);
      if (postCount === 1) return json({ error: { code: 'unavailable', message: 'retry' } }, 503);
      if (postCount === 2) {
        return json({ error: { code: 'idempotency_in_progress', message: 'still in progress' } }, 409);
      }
      return json(sentBody);
    });
    const result = await sendBotTestMessage('vcbot_test');
    expect(result.messageId).toBe('bot-abc123');
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
  });

  it('replay also unconfirmed: honest "gaya ho sakta hai", never a false network-error', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
    await expect(sendBotTestMessage('vcbot_test')).rejects.toThrow(/gaya ho sakta hai/);
    await expect(sendBotTestMessage('vcbot_test')).rejects.not.toThrow(/Network error/);
  });

  it('send ok but tick-state fetch fails: still success with the send tick', async () => {
    vi.stubGlobal('fetch', async (input: string) => {
      if (String(input).endsWith('/state')) throw new TypeError('state read dropped');
      return json(sentBody);
    });
    await expect(sendBotTestMessage('vcbot_test')).resolves.toEqual({
      messageId: 'bot-abc123', state: 'sent', conversationId: 'ROOM1234',
    });
  });

  it('definite refusal (several approved chats) is not replayed and stays plain', async () => {
    let postCount = 0;
    vi.stubGlobal('fetch', async () => {
      postCount += 1;
      return json({
        error: { code: 'multiple_approved_conversations', message: 'pick one' },
        conversations: [{ id: 'A', name: '@one' }, { id: 'B', name: '@two' }],
      }, 409);
    });
    await expect(sendBotTestMessage('vcbot_test')).rejects.toThrow(/ek-chat bot ke liye hai/);
    expect(postCount).toBe(1);
  });

  it('version is 1.2.88 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.88');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.88'");
    expect(read('docs/API.md')).toContain('Version 1.2.88');
  });
});
