import { describe, it, expect } from 'vitest';
import { makeAuth, makeRoom, req } from './do-fake.ts';

// Private (invite-only) groups, create idempotency, poll idempotency,
// history ciphertext strip + cursor pagination.
describe('Private groups', () => {
  it('private group is hidden from non-members and join needs invite', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    const created = await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Secret', visibility: 'private' } }));
    expect(created.status).toBe(201);
    const { group } = (await created.json()) as { group: { id: string; inviteCode: string; visibility: string } };
    expect(group.visibility).toBe('private');

    const bobList = (await (await auth.fetch(req('/groups', { token: bob.token }))).json()) as { groups: Array<{ id: string }> };
    expect(bobList.groups.map((g) => g.id)).not.toContain(group.id);
    const aliceList = (await (await auth.fetch(req('/groups', { token: alice.token }))).json()) as { groups: Array<{ id: string }> };
    expect(aliceList.groups.map((g) => g.id)).toContain(group.id);

    // Join by id alone / wrong invite: refused, no group body leak.
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }))).status).toBe(403);
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id, inviteCode: 'WRONGCODE1' } }))).status).toBe(403);
    // Invite lookup still works, and joining with the code succeeds.
    expect((await auth.fetch(req(`/groups/invite?code=${group.inviteCode}`, { token: bob.token }))).status).toBe(200);
    const joined = await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id, inviteCode: group.inviteCode } }));
    expect(joined.status).toBe(200);
    const bobList2 = (await (await auth.fetch(req('/groups', { token: bob.token }))).json()) as { groups: Array<{ id: string }> };
    expect(bobList2.groups.map((g) => g.id)).toContain(group.id);
  });

  it('public default unchanged; admin can toggle visibility', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    const { group } = (await (await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Open' } }))).json()) as { group: { id: string; visibility: string } };
    expect(group.visibility).toBe('public');
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }))).status).toBe(200);
    // Non-admin cannot toggle.
    expect((await auth.fetch(req('/groups/manage', { token: bob.token, body: { id: group.id, action: 'visibility', value: true } }))).status).toBe(403);
    const toggled = await auth.fetch(req('/groups/manage', { token: alice.token, body: { id: group.id, action: 'visibility', value: true } }));
    expect(((await toggled.json()) as { group: { visibility: string } }).group.visibility).toBe('private');
  });

  it('group/channel create with same requestId returns same record', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const body = { name: 'Once', requestId: 'req-12345678' };
    const first = (await (await auth.fetch(req('/groups', { token: alice.token, body }))).json()) as { group: { id: string; roomCode: string } };
    const retryRes = await auth.fetch(req('/groups', { token: alice.token, body }));
    expect(retryRes.status).toBe(200);
    const retry = (await retryRes.json()) as { group: { id: string; roomCode: string }; duplicate?: boolean };
    expect(retry.group.id).toBe(first.group.id);
    expect(retry.group.roomCode).toBe(first.group.roomCode);
    expect(retry.duplicate).toBe(true);
    // Same requestId for a channel is a conflict, not a silent reuse.
    expect((await auth.fetch(req('/channels', { token: alice.token, body: { name: 'X', requestId: 'req-12345678' } }))).status).toBe(409);
    const chBody = { name: 'Chan', requestId: 'req-87654321' };
    const ch1 = (await (await auth.fetch(req('/channels', { token: alice.token, body: chBody }))).json()) as { channel: { id: string } };
    const ch2 = (await (await auth.fetch(req('/channels', { token: alice.token, body: chBody }))).json()) as { channel: { id: string } };
    expect(ch2.channel.id).toBe(ch1.channel.id);
  });
});

describe('Poll idempotency + history pagination', () => {
  it('same requestId poll creates one poll and one chatlog entry', async () => {
    const { room } = makeRoom();
    await room.fetch(req('/init', { body: { roomCode: 'POLLROOM1', mode: 'group', allowedUsers: ['alice'] } }));
    const body = { question: 'Lunch?', options: ['yes', 'no'], requestId: 'poll-req-1234' };
    const first = await room.fetch(req('/poll', { headers: { 'X-Username': 'alice' }, body }));
    expect(first.status).toBe(201);
    const retry = await room.fetch(req('/poll', { headers: { 'X-Username': 'alice' }, body }));
    expect(retry.status).toBe(200);
    const a = (await first.json()) as { poll: { id: string } };
    const b = (await retry.json()) as { poll: { id: string }; duplicate?: boolean };
    expect(b.poll.id).toBe(a.poll.id);
    expect(b.duplicate).toBe(true);
    const hist = (await (await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }))).json()) as { messages: unknown[] };
    expect(hist.messages).toHaveLength(1);
  });

  it('history strips ciphertext and pages by cursor without dup/gap', async () => {
    const { room, map } = makeRoom();
    await room.fetch(req('/init', { body: { roomCode: 'HISTROOM1', mode: 'group', allowedUsers: ['alice'] } }));
    for (let i = 0; i < 5; i++) {
      await room.fetch(req('/post', {
        headers: { 'X-Username': 'alice' },
        body: { messageId: `msg-000${i}`, text: `msg ${i}` },
      }));
    }
    // Seed a ciphertext-bearing entry directly (legacy E2E frame shape).
    map.set('msg:000000000000001:alice::cipher1', {
      messageId: 'cipher1', senderId: 'alice', senderName: 'alice', recipientId: null,
      iv: 'abc', ciphertext: 'x'.repeat(5000), plainText: null, timestamp: 1, storedAt: 1,
    });
    const full = (await (await room.fetch(req('/history', { headers: { 'X-Username': 'alice' } }))).json()) as { messages: Array<Record<string, unknown>> };
    expect(full.messages.length).toBe(6);
    for (const m of full.messages) {
      expect(m).not.toHaveProperty('ciphertext');
      expect(m).not.toHaveProperty('iv');
    }
    const page1 = (await (await room.fetch(req('/history?limit=2', { headers: { 'X-Username': 'alice' } }))).json()) as { messages: Array<{ messageId: string }>; hasMore: boolean; nextCursor: string };
    expect(page1.messages.map((m) => m.messageId)).toEqual(['msg-0003', 'msg-0004']);
    expect(page1.hasMore).toBe(true);
    const page2 = (await (await room.fetch(req(`/history?limit=2&before=${encodeURIComponent(page1.nextCursor)}`, { headers: { 'X-Username': 'alice' } }))).json()) as { messages: Array<{ messageId: string }>; hasMore: boolean; nextCursor: string };
    expect(page2.messages.map((m) => m.messageId)).toEqual(['msg-0001', 'msg-0002']);
    const page3 = (await (await room.fetch(req(`/history?limit=2&before=${encodeURIComponent(page2.nextCursor)}`, { headers: { 'X-Username': 'alice' } }))).json()) as { messages: Array<{ messageId: string }>; hasMore: boolean; nextCursor: string | null };
    expect(page3.messages.map((m) => m.messageId)).toEqual(['cipher1', 'msg-0000']);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeNull();
  });
});
