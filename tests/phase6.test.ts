import { describe, it, expect } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

// Behaviour tests (converted from string-matching).
describe('Phase 6: stories 24h, bots removed (behaviour)', () => {
  it('story post/list round-trip; expired story swept; bots endpoint gone', async () => {
    const { auth, map, signup } = await makeAuth();
    const alice = await signup('alice');
    const post = await auth.fetch(req('/stories', { token: alice.token, body: { text: 'namaste' } }));
    expect(post.status).toBe(201);
    // Seed an expired story directly; listing must sweep it.
    map.set('story:old', { id: 'old', username: 'alice', text: 'old', createdAt: Date.now() - 25 * 3600_000 });
    const list = await auth.fetch(req('/stories', { token: alice.token }));
    const { stories } = (await list.json()) as { stories: Array<{ text: string }> };
    expect(stories.map((s) => s.text)).toEqual(['namaste']);
    expect(map.has('story:old')).toBe(false);

    const bots = await auth.fetch(req('/bots', { token: alice.token, body: { name: 'helper' } }));
    expect(bots.status).not.toBe(201);
    expect(map.has('user:helper_bot')).toBe(false);
  });

  it('story validation: empty rejected, unsafe photo dropped', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    expect((await auth.fetch(req('/stories', { token: alice.token, body: {} }))).status).toBe(400);
    const svg = await auth.fetch(req('/stories', {
      token: alice.token, body: { text: 'x', photo: 'data:image/svg+xml;base64,PHN2Zz4=' },
    }));
    const { story } = (await svg.json()) as { story: { photo?: string } };
    expect(story.photo).toBeUndefined();
  });
});
