import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { fakeState, req } from './do-fake.ts';
import { DATA_EPOCH } from '../worker/data-epoch.ts';

afterEach(() => vi.restoreAllMocks());

/** Any POST runs the hourly GC first (inside the write queue). */
async function triggerGc(auth: AuthDurableObject) {
  await auth.fetch(req('/groups', { body: { name: 'x' } })); // 401, GC still ran
}
function advanceHour(now: { t: number }) {
  now.t += 3600_001;
  vi.spyOn(Date, 'now').mockImplementation(() => now.t);
}

describe('Auth DO opportunistic GC', () => {
  it('deletes expired + legacy sessions, keeps active ones', async () => {
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH); // post-wipe storage
    const auth = new AuthDurableObject(state as never);
    const now = Date.now();
    map.set('session:expired', { username: 'a', createdAt: now - 40 * 86400_000, expiresAt: now - 1000 });
    map.set('session:legacy-plaintext-token', { username: 'b', createdAt: now - 40 * 86400_000 });
    map.set('session:active', { username: 'c', createdAt: now, expiresAt: now + 86400_000 });
    await triggerGc(auth); // first prefix = session:
    expect(map.has('session:expired')).toBe(false);
    expect(map.has('session:legacy-plaintext-token')).toBe(false);
    expect(map.has('session:active')).toBe(true);
  });

  it('rotates prefixes hourly: loginfail decayed only, idem stamped then expired, story swept', async () => {
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH); // post-wipe storage
    const auth = new AuthDurableObject(state as never);
    const clock = { t: Date.now() };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.t);
    map.set('loginfail:decayed', { fails: 9, lockedUntil: clock.t - 1000, lastFailAt: clock.t - 2 * 3600_000 });
    map.set('loginfail:locked', { fails: 9, lockedUntil: clock.t + 2 * 3600_000, lastFailAt: clock.t - 2 * 3600_000 });
    map.set('idem:u:legacy1', { kind: 'group', id: 'G1' });
    map.set('idem:u:old12345', { kind: 'group', id: 'G2', createdAt: clock.t - 8 * 86400_000 });
    map.set('story:story-oldoldold1', { id: 'story-oldoldold1', username: 'a', text: '', hasPhoto: true, createdAt: clock.t - 25 * 3600_000 });
    map.set('storyphoto:story-oldoldold1', 'data:image/png;base64,AAAA');
    await triggerGc(auth); // session:
    advanceHour(clock); await triggerGc(auth); // loginfail:
    expect(map.has('loginfail:decayed')).toBe(false);
    expect(map.has('loginfail:locked')).toBe(true);
    advanceHour(clock); await triggerGc(auth); // idem:
    expect(map.has('idem:u:old12345')).toBe(false);
    const stamped = map.get('idem:u:legacy1') as { createdAt?: number };
    expect(stamped.createdAt).toBe(clock.t); // stamped, not guess-deleted
    advanceHour(clock); await triggerGc(auth); // story:
    expect(map.has('story:story-oldoldold1')).toBe(false);
    expect(map.has('storyphoto:story-oldoldold1')).toBe(false);
  });
});

describe('stories photo split', () => {
  it('list is metadata-only; photo fetched per story; expired is 404', async () => {
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH); // post-wipe storage
    const auth = new AuthDurableObject(state as never);
    const su = await auth.fetch(req('/signup', { body: { username: 'storyuser', password: 'long-enough' } }));
    const { token } = (await su.json()) as { token: string };
    const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
    const post = await auth.fetch(req('/stories', { token, body: { text: 'hi', photo } }));
    expect(post.status).toBe(201);
    const { story } = (await post.json()) as { story: { id: string } };
    const list = await (await auth.fetch(req('/stories', { token }))).json() as { stories: Array<Record<string, unknown>> };
    expect(list.stories).toHaveLength(1);
    expect(list.stories[0].hasPhoto).toBe(true);
    expect(list.stories[0].photo).toBeUndefined();
    const one = await (await auth.fetch(req(`/stories?id=${story.id}`, { token }))).json() as { story: { photo?: string } };
    expect(one.story.photo).toBe(photo);
    // Expire it: single fetch deletes meta + photo and 404s.
    const rec = map.get(`story:${story.id}`) as { createdAt: number };
    map.set(`story:${story.id}`, { ...rec, createdAt: Date.now() - 25 * 3600_000 });
    const gone = await auth.fetch(req(`/stories?id=${story.id}`, { token }));
    expect(gone.status).toBe(404);
    expect(map.has(`storyphoto:${story.id}`)).toBe(false);
  });
});

describe('focus trap wiring', () => {
  it('tier-1 dialogs trap focus; hook has stack + restore guard', () => {
    const hook = readFileSync('src/hooks/useFocusTrap.ts', 'utf8');
    expect(hook).toContain('trapStack');
    expect(hook).toContain('isConnected');
    for (const f of ['ConfirmationModal', 'SettingsPanel', 'GroupInfoPanel', 'InfoPanel', 'ViewOnceModal']) {
      const src = readFileSync(`src/client/components/${f}.tsx`, 'utf8');
      expect(src, f).toContain('useFocusTrap');
      expect(src, f).toContain('trapRef');
    }
  });
});

describe('stream C small fixes', () => {
  it('privacy values are allowlisted; block dedupe is case-insensitive', async () => {
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH); // post-wipe storage
    const auth = new AuthDurableObject(state as never);
    const su = await auth.fetch(req('/signup', { body: { username: 'privuser', password: 'long-enough' } }));
    const { token } = (await su.json()) as { token: string };
    await auth.fetch(req('/profile', { token, body: { privacy: { lastSeen: 'x'.repeat(5000), photo: 'nobody' }, block: 'Alice' } }));
    await auth.fetch(req('/profile', { token, body: { block: 'alice' } }));
    const me = map.get('user:privuser') as { privacy: { lastSeen: string; photo: string }; blocked: string[] };
    expect(me.privacy).toEqual({ lastSeen: 'everyone', photo: 'nobody', readReceipts: true });
    expect(me.blocked).toEqual(['alice']);
  });

  it('history prune deletes pruned attachment chunks', async () => {
    const { RoomDurableObject } = await import('../worker/room-do.ts');
    const { state, map } = fakeState();
    map.set('__data_epoch', DATA_EPOCH); // post-wipe storage
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'PRUNEROOM1', mode: 'group', allowedUsers: ['alice'] } }));
    for (let i = 0; i < 1105; i += 1) {
      const dedupe = `alice::seed-${String(i).padStart(5, '0')}`;
      map.set(`msg:${String(1700000000000 + i).padStart(15, '0')}:${dedupe}`, {
        messageId: `seed-${i}`, senderId: 'alice', recipientId: null, plainText: 'x',
        storedAt: 1700000000000 + i,
        attachment: i === 0 ? { name: 'f', size: 1, type: 'text/plain', ref: 'att-old-1', chunks: 2 } : null,
      });
    }
    map.set('att:att-old-1:0', 'chunk0');
    map.set('att:att-old-1:1', 'chunk1');
    const res = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'fresh-msg-00002', text: 'new' },
    }));
    expect(res.status).toBe(200);
    expect(map.has('att:att-old-1:0')).toBe(false);
    expect(map.has('att:att-old-1:1')).toBe(false);
  });
});
