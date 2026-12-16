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
});
