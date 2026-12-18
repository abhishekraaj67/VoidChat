import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeAuth, req } from './do-fake.ts';

// v1.2.15: no silent truncation (client maxLength = server caps,
// poll option >80 errors) + groups/channels list cap 500 with
// joined/subscribed first, q + limit/offset like /users.
describe('list caps + truncation honesty', () => {
  it('groups: q filter, limit/offset, joined first', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    for (const name of ['Alpha', 'Beta', 'Alpine']) {
      await auth.fetch(req('/groups', { token: bob.token, body: { name } }));
    }
    const mine = (await (await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Mine' } }))).json()) as { group: { id: string } };
    const all = (await (await auth.fetch(req('/groups', { token: alice.token }))).json()) as { groups: { id: string; name: string }[] };
    expect(all.groups[0].id).toBe(mine.group.id); // joined first
    const q = (await (await auth.fetch(req('/groups?q=alp', { token: alice.token }))).json()) as { groups: { name: string }[] };
    expect(q.groups.map((g) => g.name).sort()).toEqual(['Alpha', 'Alpine']);
    const page = (await (await auth.fetch(req('/groups?limit=2&offset=2', { token: alice.token }))).json()) as { groups: unknown[] };
    expect(page.groups).toHaveLength(2);
    const capped = (await (await auth.fetch(req('/groups?limit=99999', { token: alice.token }))).json()) as { groups: unknown[] };
    expect(capped.groups.length).toBeLessThanOrEqual(500);
  });

  it('channels: limit/offset, subscribed first', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    for (const name of ['News', 'Sports']) {
      await auth.fetch(req('/channels', { token: bob.token, body: { name } }));
    }
    const mine = (await (await auth.fetch(req('/channels', { token: alice.token, body: { name: 'Mine' } }))).json()) as { channel: { id: string } };
    const all = (await (await auth.fetch(req('/channels', { token: alice.token }))).json()) as { channels: { id: string }[] };
    expect(all.channels[0].id).toBe(mine.channel.id);
    const page = (await (await auth.fetch(req('/channels?limit=1&offset=1', { token: alice.token }))).json()) as { channels: unknown[] };
    expect(page.channels).toHaveLength(1);
  });

  it('client inputs carry server caps; poll option error exists', () => {
    const settings = readFileSync('src/client/components/SettingsPanel.tsx', 'utf8');
    expect(settings).toContain('maxLength={60}');
    expect(settings).toContain('maxLength={160}');
    expect(readFileSync('src/client/pages/LandingPage.tsx', 'utf8')).toContain('maxLength={60}');
    expect(readFileSync('src/client/components/GroupInfoPanel.tsx', 'utf8')).toContain('maxLength={60}');
    expect(readFileSync('src/client/components/MessageInput.tsx', 'utf8')).toContain('at most 80 characters');
  });
});
