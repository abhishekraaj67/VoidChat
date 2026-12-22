import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeAuth, req } from './do-fake.ts';
import { sessionStorageKey } from '../worker/auth-do.ts';

// v1.2.16 per-key queue slice-3: /groups/join, /groups/manage run on
// group:<id> and /channels/subscribe on channel:<id> instead of the
// single global queue. Same-record ops stay serialized (join vs ban
// order), different records no longer block each other, and a legacy
// session migration inside a group op still serializes through the
// global queue (no revoked-session resurrection, no deadlock).
type Group = { id: string; members: string[]; banned?: string[] };

async function setup() {
  const { auth, map, signup } = await makeAuth();
  const alice = await signup('alice');
  const { group } = (await (await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Open' } }))).json()) as { group: Group };
  return { auth, map, signup, alice, group };
}

describe('v1.2.16 per-key group/channel queues', () => {
  it('concurrent joins to the same group lose nobody', async () => {
    const { auth, signup, alice, group } = await setup();
    const users = await Promise.all(['bob', 'carol', 'dave', 'erin', 'frank'].map((u) => signup(u)));
    const results = await Promise.all(users.map((u) =>
      auth.fetch(req('/groups/join', { token: u.token, body: { id: group.id } }))));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const list = (await (await auth.fetch(req('/groups', { token: alice.token }))).json()) as { groups: Group[] };
    const members = list.groups.find((g) => g.id === group.id)!.members;
    expect(members.sort()).toEqual(['alice', 'bob', 'carol', 'dave', 'erin', 'frank']);
  });

  it('same-group order is preserved: ban queued before join blocks it', async () => {
    const { auth, signup, alice, group } = await setup();
    const bob = await signup('bob');
    await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }));
    // Fire without awaiting between: enqueue order = call order.
    const banP = auth.fetch(req('/groups/manage', { token: alice.token, body: { id: group.id, action: 'ban', target: 'bob' } }));
    const joinP = auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }));
    expect((await banP).status).toBe(200);
    expect((await joinP).status).toBe(403);
  });

  it('concurrent subscribes to the same channel lose nobody', async () => {
    const { auth, signup, alice } = await setup();
    const { channel } = (await (await auth.fetch(req('/channels', { token: alice.token, body: { name: 'News' } }))).json()) as { channel: { id: string; subscribers: string[] } };
    const users = await Promise.all(['bob', 'carol', 'dave'].map((u) => signup(u)));
    const results = await Promise.all(users.map((u) =>
      auth.fetch(req('/channels/subscribe', { token: u.token, body: { id: channel.id } }))));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const list = (await (await auth.fetch(req('/channels', { token: alice.token }))).json()) as { channels: { id: string; subscribers: string[] }[] };
    expect(list.channels.find((c) => c.id === channel.id)!.subscribers.sort())
      .toEqual(['alice', 'bob', 'carol', 'dave']);
  });

  it('legacy session migration works from a group-keyed op (via global queue)', async () => {
    const { auth, map, alice, group } = await setup();
    // Seed a pre-hash legacy session for alice under a known token.
    map.set('session:legacy-token-123', { username: 'alice', createdAt: Date.now() });
    const res = await auth.fetch(req('/groups/join', { token: 'legacy-token-123', body: { id: group.id } }));
    expect(res.status).toBe(200);
    expect(map.has('session:legacy-token-123')).toBe(false);
    expect(map.has(await sessionStorageKey('legacy-token-123'))).toBe(true);
    void alice;
  });

  it('TEAM12 join, invalid id and no-auth behaviour unchanged', async () => {
    const { auth, alice } = await setup();
    expect((await auth.fetch(req('/groups/join', { token: alice.token, body: { id: 'TEAM12' } }))).status).toBe(200);
    expect((await auth.fetch(req('/groups/join', { token: alice.token, body: { id: 'GNOPE00000' } }))).status).toBe(404);
    expect((await auth.fetch(req('/groups/join', { body: { id: 'GNOPE00000' } }))).status).toBe(401);
    expect((await auth.fetch(req('/groups/manage', { body: { id: 'GNOPE00000', action: 'leave' } }))).status).toBe(401);
    expect((await auth.fetch(req('/channels/subscribe', { token: alice.token, body: { id: 'CNOPE00000' } }))).status).toBe(404);
  });

  it('routing is per-record in source, GC stays global-only', () => {
    const src = readFileSync('worker/auth-do.ts', 'utf8');
    expect(src).toContain("pathname === '/groups/join' || pathname === '/groups/manage' || pathname === '/channels/subscribe'");
    expect(src).toContain("id !== 'TEAM12'");
    expect(src).toContain('GC stays global-only');
  });

  it('version is 1.2.53 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.53'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.53"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.53');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.53'");
  });
});
