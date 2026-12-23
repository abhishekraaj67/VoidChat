import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { capInboxTargets } from '../worker/index.ts';

// v1.2.50: scheduled id colliding with history must 409 up front (was
// silent never-post); inbox 80-cap shared fairly across kinds (was
// personal previews starved by 79+ groups).
describe('v1.2.50 scheduled-id 409 + inbox quota', () => {
  it('schedule with an id already in history (same sender) is refused 409, nothing queued', async () => {
    const fake = fakeState();
    const room = new RoomDurableObject(fake.state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'SCHED409AA', mode: 'private', allowedUsers: ['alice', 'bob'] } }));
    const post = await room.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: 'used-id-0001', text: 'pehle wala' } }));
    expect(post.status).toBe(200);
    const res = await room.fetch(req('/schedule', { headers: { 'X-Username': 'alice' }, body: { id: 'used-id-0001', text: 'baad wala', at: Date.now() + 60_000 } }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe('id-used');
    expect(fake.map.has('sched:used-id-0001')).toBe(false);
    // Another sender may still schedule that id (dedupe is per-sender),
    // and a fresh id for alice works.
    expect((await room.fetch(req('/schedule', { headers: { 'X-Username': 'bob' }, body: { id: 'used-id-0001', text: 'bob ka', at: Date.now() + 60_000 } }))).status).toBe(200);
    expect((await room.fetch(req('/schedule', { headers: { 'X-Username': 'alice' }, body: { id: 'fresh-id-0002', text: 'theek', at: Date.now() + 60_000 } }))).status).toBe(200);
  });

  it('inbox cap round-robins kinds: personal survives 100 groups', () => {
    const targets = [
      { key: 'saved' },
      ...Array.from({ length: 100 }, (_, i) => ({ key: `group:g${i}` })),
      ...Array.from({ length: 10 }, (_, i) => ({ key: `channel:c${i}` })),
      ...Array.from({ length: 10 }, (_, i) => ({ key: `personal:p${i}` })),
    ];
    const capped = capInboxTargets(targets, 80);
    expect(capped).toHaveLength(80);
    expect(capped.filter((t) => t.key.startsWith('personal:'))).toHaveLength(10);
    expect(capped.filter((t) => t.key.startsWith('channel:'))).toHaveLength(10);
    expect(capped[0].key).toBe('saved');
    // Under cap: untouched, order preserved.
    expect(capInboxTargets(targets.slice(0, 5), 80)).toEqual(targets.slice(0, 5));
  });

  it('version 1.2.50 synced with update log entry', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.77'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.77"');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.77'");
  });
});
