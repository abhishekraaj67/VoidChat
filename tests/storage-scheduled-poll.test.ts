import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseListState } from '../src/utils/storage.ts';
import { normalizeQueue, isClaimedByOther, retryDelayMs } from '../src/utils/scheduled-queue.ts';
import { makeRoom, req } from './do-fake.ts';

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('storage hardening', () => {
  it('corrupt list-state shapes never crash the chat list', () => {
    expect(parseListState('{"pinned":123}')).toEqual({ pinned: [], archived: [], muted: [] });
    expect(parseListState('{"pinned":"abc"}')).toEqual({ pinned: [], archived: [], muted: [] });
    expect(parseListState('{"pinned":["a",1,null],"muted":["m"]}')).toEqual({ pinned: ['a'], archived: [], muted: ['m'] });
    expect(parseListState('null')).toEqual({ pinned: [], archived: [], muted: [] });
    expect(parseListState('[1,2]')).toEqual({ pinned: [], archived: [], muted: [] });
    expect(parseListState('garbage{')).toEqual({ pinned: [], archived: [], muted: [] });
    expect(parseListState(null)).toEqual({ pinned: [], archived: [], muted: [] });
  });

  it('boot/critical paths use safe storage, every exit purges', () => {
    for (const f of ['src/App.tsx', 'src/client/pages/AuthPage.tsx', 'src/client/pages/JoinRoomPage.tsx']) {
      expect(src(f)).not.toMatch(/localStorage\.|sessionStorage\./);
    }
    expect(src('src/App.tsx')).toContain('purgeUserStorage()');
    expect(src('src/services/api.ts')).toContain('purgeUserStorage()');
    expect(src('src/client/components/SettingsPanel.tsx')).toContain('purgeUserStorage()');
    const storage = src('src/utils/storage.ts');
    for (const prefix of ['voidchat-muted-', 'voidchat-list-', 'voidchat-emoji-status-', 'voidchat-pending-invite']) {
      expect(storage).toContain(prefix);
    }
    // decrypt/storage error distinct from empty queue
    expect(src('src/utils/secure-storage.ts')).toContain('secureGetResult');
  });
});

describe('scheduled queue model', () => {
  it('legacy items migrate, malformed + foreign-owner items drop', () => {
    const { queue, changed } = normalizeQueue([
      { text: 'hi', at: 123 },
      { text: '', at: 1 },
      { text: 'x', at: 'soon' },
      { id: 'sched-foreign1', text: 'theirs', at: 5, owner: 'bob', attempts: 0, state: 'pending' },
      'junk',
    ], 'alice');
    expect(changed).toBe(true);
    expect(queue).toHaveLength(1);
    expect(queue[0].owner).toBe('alice');
    expect(queue[0].id).toMatch(/^sched-/);
    expect(queue[0].state).toBe('pending');
  });

  it('duplicate ids collapse to one send', () => {
    const item = { id: 'sched-dup12345', text: 'a', at: 1, owner: 'alice', attempts: 0, state: 'pending' };
    expect(normalizeQueue([item, { ...item }], 'alice').queue).toHaveLength(1);
  });

  it('fresh claim blocks other tabs, stale claim is reclaimable', () => {
    const base = { id: 'sched-x1234567', text: 'a', at: 0, owner: 'alice', attempts: 1, state: 'sending' as const };
    expect(isClaimedByOther({ ...base, claimedAt: 1000 }, 2000)).toBe(true);
    expect(isClaimedByOther({ ...base, claimedAt: 1000 }, 1000 + 61_000)).toBe(false);
    expect(retryDelayMs(1)).toBe(30_000);
    expect(retryDelayMs(9)).toBe(300_000);
  });

  it('fire path claims, awaits result, stable id threaded', () => {
    const mi = src('src/client/components/MessageInput.tsx');
    expect(mi).toContain('isClaimedByOther');
    expect(mi).toContain('{ messageId: claimed.id }');
    expect(mi).toContain('navigator');
    expect(mi).not.toContain('hidden sm:flex');
    expect(src('src/hooks/useRoomSocket.ts')).toContain('opts?.messageId');
  });
});

describe('poll vote hardening', () => {
  it('version increments only on real change; concurrent votes exact', async () => {
    const { room } = makeRoom();
    const users = Array.from({ length: 10 }, (_, i) => `user${i}`);
    await room.fetch(req('/init', { body: { roomCode: 'POLLROOM03', mode: 'group', allowedUsers: users } }));
    const created = await room.fetch(req('/poll', {
      headers: { 'X-Username': 'user0' }, body: { question: 'Q?', options: ['A', 'B'] },
    }));
    const { poll } = (await created.json()) as { poll: { id: string; version: number } };
    expect(poll.version).toBe(0);
    const vote = (u: string, option: number) =>
      room.fetch(req('/poll-vote', { headers: { 'X-Username': u }, body: { pollId: poll.id, option } }));
    const results = await Promise.all(users.map((u, i) => vote(u, i % 2)));
    for (const r of results) expect(r.status).toBe(200);
    const list = await room.fetch(req('/polls', { headers: { 'X-Username': 'user0' } }));
    const data = (await list.json()) as { polls: Array<{ votes: number[]; version: number }> };
    expect(data.polls[0].votes).toEqual([5, 5]);
    expect(data.polls[0].version).toBe(10);
    // same-option re-vote: no version bump, count unchanged
    const again = await vote('user0', 0);
    const againData = (await again.json()) as { poll: { votes: number[]; version: number } };
    expect(againData.poll.votes).toEqual([5, 5]);
    expect(againData.poll.version).toBe(10);
  });

  it('client shows vote errors, disables while pending, guards stale', () => {
    const card = src('src/client/components/PollCard.tsx');
    expect(card).toContain('voteError');
    expect(card).toContain('role="alert"');
    expect(card).toContain('pendingOption');
    expect(card).toContain('Retry');
    expect(card).toContain('voidchat-poll-refetch');
    expect(src('src/services/api.ts')).toContain('pollsInflight');
  });
});
