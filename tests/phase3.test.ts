import { describe, it, expect } from 'vitest';
import { makeRoom, req } from './do-fake.ts';
import { isSafeWebUrl, splitUrlAndTrailingPunctuation } from '../src/utils/textFormatter.tsx';

// Behaviour tests (converted from string-matching).
describe('Phase 3: polls + formatting (behaviour)', () => {
  it('poll create, vote, re-vote moves the vote', async () => {
    const { room } = makeRoom();
    await room.fetch(req('/init', { body: { roomCode: 'POLLROOM01', mode: 'group', allowedUsers: ['alice', 'bob'] } }));
    const created = await room.fetch(req('/poll', {
      headers: { 'X-Username': 'alice' }, body: { question: 'Chai?', options: ['Yes', 'No'] },
    }));
    expect(created.status).toBe(201);
    const { poll } = (await created.json()) as { poll: { id: string } };
    const vote = (u: string, option: number) =>
      room.fetch(req('/poll-vote', { headers: { 'X-Username': u }, body: { pollId: poll.id, option } }));
    expect((await vote('alice', 0)).status).toBe(200);
    const moved = await vote('alice', 1);
    const data = (await moved.json()) as { poll: { votes: number[] }; totalVotes: number };
    expect(data.poll.votes).toEqual([0, 1]);
    expect(data.totalVotes).toBe(1);
    expect((await vote('mallory', 0)).status).toBe(403);
  });

  it('poll validation rejects <2 options', async () => {
    const { room } = makeRoom();
    await room.fetch(req('/init', { body: { roomCode: 'POLLROOM02', mode: 'group', allowedUsers: ['alice'] } }));
    const bad = await room.fetch(req('/poll', {
      headers: { 'X-Username': 'alice' }, body: { question: 'Q', options: ['only'] },
    }));
    expect(bad.status).toBe(400);
  });

  it('link safety: only http/https, punctuation split', () => {
    expect(isSafeWebUrl('https://example.com')).toBe(true);
    expect(isSafeWebUrl('javascript:alert(1)')).toBe(false);
    expect(splitUrlAndTrailingPunctuation('https://example.com/a.')).toEqual({
      url: 'https://example.com/a', trailing: '.',
    });
  });
});
