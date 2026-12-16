import { describe, it, expect } from 'vitest';
import { makeAuth, makeRoom, req } from './do-fake.ts';

// Behaviour tests (converted from string-matching): channels, saved
// posts and stored history are exercised against the real DOs.
describe('Phase 2: channels + stored posts (behaviour)', () => {
  it('channel create/subscribe/list round-trip', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    const created = await auth.fetch(req('/channels', { token: alice.token, body: { name: 'News' } }));
    expect(created.status).toBe(201);
    const { channel } = (await created.json()) as { channel: { id: string; owner: string } };
    expect(channel.owner).toBe('alice');
    const sub = await auth.fetch(req('/channels/subscribe', { token: bob.token, body: { id: channel.id } }));
    expect(sub.status).toBe(200);
    const list = await auth.fetch(req('/channels', { token: bob.token }));
    const { channels } = (await list.json()) as { channels: Array<{ subscribers: string[]; roomCode: string }> };
    expect(channels[0].subscribers).toContain('bob');
    expect(channels[0].roomCode).not.toBe('');
  });

  it('stored post lands in history for members only', async () => {
    const { room } = makeRoom();
    await room.fetch(req('/init', { body: { roomCode: 'CHANROOM01', mode: 'group', allowedUsers: ['alice'] } }));
    const post = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { text: 'hello channel' } }));
    expect(post.status).toBe(200);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }));
    const data = (await hist.json()) as { messages: Array<{ plainText: string }> };
    expect(data.messages.map((m) => m.plainText)).toContain('hello channel');
    const outsider = await room.fetch(req('/history', { headers: { 'X-Username': 'mallory' } }));
    expect(outsider.status).toBe(403);
  });

  it('stored post is idempotent per client messageId and echoes that id', async () => {
    const { room } = makeRoom();
    await room.fetch(req('/init', { body: { roomCode: 'IDEMROOM01', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
    const body = { messageId: 'msg-12345678-abcd', text: 'send once' };
    const first = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body }));
    expect(first.status).toBe(200);
    expect(((await first.json()) as { messageId: string }).messageId).toBe('msg-12345678-abcd');
    const retry = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body }));
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'bob' } }));
    const data = (await hist.json()) as { messages: Array<{ plainText: string }> };
    expect(data.messages.filter((m) => m.plainText === 'send once')).toHaveLength(1);
    // Same id from a different sender is a different message.
    const other = await room.fetch(req('/post', { headers: { 'X-Username': 'bob' }, body }));
    expect(((await other.json()) as { duplicate?: boolean }).duplicate).toBeUndefined();
  });
});
