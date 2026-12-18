import { describe, it, expect } from 'vitest';
import { makeRoom, req } from './do-fake.ts';

// v1.2.15: paged history is a keyed reverse list (limit+1 keys), not a
// full chatlog load sliced in memory. Legacy array + old dedupe cursors
// keep the merged path; forged cursors fall back to the newest page.
async function seedRoom(n: number) {
  const { room, map } = makeRoom();
  await room.fetch(req('/init', { body: { roomCode: 'KEYEDPAGE1', mode: 'group', allowedUsers: ['alice'] } }));
  for (let i = 0; i < n; i++) {
    map.set(`msg:${String(1000 + i).padStart(15, '0')}:alice::m${i}`, {
      messageId: `m${i}`, senderId: 'alice', senderName: 'alice', recipientId: null,
      iv: 'x', ciphertext: 'secret', plainText: `msg ${i}`, timestamp: 1000 + i, storedAt: 1000 + i,
    });
  }
  return { room, map };
}
const page = async (room: ReturnType<typeof makeRoom>['room'], qs: string) =>
  (await (await room.fetch(req(`/history?${qs}`, { headers: { 'X-Username': 'alice' } }))).json()) as {
    messages: Array<Record<string, unknown>>; hasMore: boolean; nextCursor: string | null;
  };

describe('history keyed page read', () => {
  it('pages newest-first window without dup/gap and strips ciphertext', async () => {
    const { room } = await seedRoom(7);
    const p1 = await page(room, 'limit=3');
    expect(p1.messages.map((m) => m.messageId)).toEqual(['m4', 'm5', 'm6']);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toMatch(/^k:/);
    for (const m of p1.messages) { expect(m).not.toHaveProperty('ciphertext'); expect(m).not.toHaveProperty('iv'); }
    const p2 = await page(room, `limit=3&before=${encodeURIComponent(p1.nextCursor!)}`);
    expect(p2.messages.map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3']);
    expect(p2.hasMore).toBe(true);
    const p3 = await page(room, `limit=3&before=${encodeURIComponent(p2.nextCursor!)}`);
    expect(p3.messages.map((m) => m.messageId)).toEqual(['m0']);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeNull();
  });

  it('exact page size reports hasMore false (limit+1 probe)', async () => {
    const { room } = await seedRoom(3);
    const p = await page(room, 'limit=3');
    expect(p.messages).toHaveLength(3);
    expect(p.hasMore).toBe(false);
    expect(p.nextCursor).toBeNull();
  });

  it('old dedupe cursor still pages via the merged path', async () => {
    const { room } = await seedRoom(5);
    const p = await page(room, `limit=2&before=${encodeURIComponent('alice::m3')}`);
    expect(p.messages.map((m) => m.messageId)).toEqual(['m1', 'm2']);
    expect(p.hasMore).toBe(true);
  });

  it('forged non-msg cursor returns the newest page, never a widened read', async () => {
    const { room, map } = await seedRoom(4);
    map.set('meta-secret', { nope: true });
    const p = await page(room, `limit=2&before=${encodeURIComponent('k:zzz-secret')}`);
    expect(p.messages.map((m) => m.messageId)).toEqual(['m2', 'm3']);
  });

  it('legacy chatlog array keeps merge semantics on paged reads', async () => {
    const { room, map } = await seedRoom(2);
    map.set('chatlog', [{
      messageId: 'legacy1', senderId: 'alice', senderName: 'alice', recipientId: null,
      plainText: 'old', timestamp: 1, storedAt: 1,
    }]);
    const p = await page(room, 'limit=10');
    expect(p.messages.map((m) => m.messageId)).toEqual(['legacy1', 'm0', 'm1']);
    expect(p.hasMore).toBe(false);
  });
});
