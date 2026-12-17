import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeAuth, req } from './do-fake.ts';

// Ban-list + admin-only invite (Abhishek 2026-12-17): banned user
// cannot rejoin (invite included), invite code/ban list are
// admin-only, add-by-username is admin-only, remove/ban evict live.
type Group = { id: string; roomCode: string; inviteCode?: string; members: string[]; banned?: string[]; visibility?: string };

async function setup() {
  const { auth, signup } = await makeAuth();
  const alice = await signup('alice'); // creator/admin
  const bob = await signup('bob');
  const carol = await signup('carol');
  const { group } = (await (await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Open' } }))).json()) as { group: Group };
  await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }));
  return { auth, alice, bob, carol, group };
}
const manage = (auth: Awaited<ReturnType<typeof makeAuth>>['auth'], token: string, id: string, action: string, target?: string, value?: boolean) =>
  auth.fetch(req('/groups/manage', { token, body: { id, action, target, value } }));

describe('Ban list + admin-only invite', () => {
  it('plain member never receives inviteCode or banned list', async () => {
    const { auth, alice, bob, group } = await setup();
    expect(group.inviteCode).toBeTruthy(); // creator/admin sees it
    const bobList = (await (await auth.fetch(req('/groups', { token: bob.token }))).json()) as { groups: Group[] };
    const seen = bobList.groups.find((g) => g.id === group.id)!;
    expect(seen.inviteCode).toBeUndefined();
    expect(seen.banned).toBeUndefined();
    const aliceList = (await (await auth.fetch(req('/groups', { token: alice.token }))).json()) as { groups: Group[] };
    expect(aliceList.groups.find((g) => g.id === group.id)!.inviteCode).toBe(group.inviteCode);
  });

  it('add by username is admin-only; banned target cannot be added/promoted', async () => {
    const { auth, alice, bob, group } = await setup();
    expect((await manage(auth, bob.token, group.id, 'add', 'carol')).status).toBe(403);
    expect((await manage(auth, alice.token, group.id, 'add', 'carol')).status).toBe(200);
    await manage(auth, alice.token, group.id, 'ban', 'bob');
    expect((await manage(auth, alice.token, group.id, 'add', 'bob')).status).toBe(403);
    expect((await manage(auth, alice.token, group.id, 'promote', 'bob')).status).toBe(403);
  });

  it('banned user cannot rejoin by id or invite, loses room access, hidden from list', async () => {
    const { auth, alice, bob, group } = await setup();
    const banRes = await manage(auth, alice.token, group.id, 'ban', 'bob');
    expect(banRes.status).toBe(200);
    const banBody = (await banRes.json()) as { group: Group; evict?: string };
    expect(banBody.evict).toBe('bob'); // worker closes live socket
    expect(banBody.group.members).not.toContain('bob');
    expect(banBody.group.banned).toContain('bob');
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }))).status).toBe(403);
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id, inviteCode: group.inviteCode } }))).status).toBe(403);
    const access = (await (await auth.fetch(req(`/room-access?roomCode=${group.roomCode}&u=bob`))).json()) as { allowed: boolean; canPost: boolean };
    expect(access.allowed).toBe(false);
    expect(access.canPost).toBe(false);
    const bobList = (await (await auth.fetch(req('/groups', { token: bob.token }))).json()) as { groups: Group[] };
    expect(bobList.groups.map((g) => g.id)).not.toContain(group.id);
    // Unban restores join.
    expect((await manage(auth, alice.token, group.id, 'unban', 'bob')).status).toBe(200);
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }))).status).toBe(200);
  });

  it('remove also evicts; creator/self/admin guards hold', async () => {
    const { auth, alice, bob, carol, group } = await setup();
    await manage(auth, alice.token, group.id, 'promote', 'carol');
    // Non-creator admin cannot ban/remove/demote another admin or creator.
    expect((await manage(auth, carol.token, group.id, 'ban', 'alice')).status).toBe(403);
    expect((await manage(auth, alice.token, group.id, 'ban', 'alice')).status).toBe(400);
    const rm = await manage(auth, alice.token, group.id, 'remove', 'bob');
    expect(((await rm.json()) as { evict?: string }).evict).toBe('bob');
    // Removed (not banned) can rejoin public group.
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }))).status).toBe(200);
  });

  it('going private rotates the invite link shared while public', async () => {
    const { auth, alice, group } = await setup();
    const res = await manage(auth, alice.token, group.id, 'visibility', undefined, true);
    const body = (await res.json()) as { group: Group };
    expect(body.group.visibility).toBe('private');
    expect(body.group.inviteCode).toBeTruthy();
    expect(body.group.inviteCode).not.toBe(group.inviteCode);
    expect((await auth.fetch(req(`/groups/invite?code=${group.inviteCode}`, { token: alice.token }))).status).toBe(404);
  });

  it('password minimum is 6 (signup + change), 5 still refused', async () => {
    const { auth } = await makeAuth();
    expect((await auth.fetch(req('/signup', { body: { username: 'dave', password: '12345' } }))).status).toBe(400);
    const dave = (await (await auth.fetch(req('/signup', { body: { username: 'dave', password: '123456' } }))).json()) as { token: string };
    expect(dave.token).toBeTruthy();
    const ch = await auth.fetch(req('/auth/change-password', { token: dave.token, body: { currentPassword: '123456', newPassword: 'abcdef' } }));
    expect(ch.status).toBe(200);
  });

  it('case-variant ban really removes member; banned invite lookup is 404', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('Alice');
    const bob = await signup('Bob');
    const { group } = (await (await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Case' } }))).json()) as { group: Group };
    await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }));
    const res = await manage(auth, alice.token, group.id, 'ban', 'bob'); // lowercase variant
    const body = (await res.json()) as { group: Group };
    expect(body.group.members).not.toContain('Bob');
    expect((await auth.fetch(req(`/groups/invite?code=${group.inviteCode}`, { token: bob.token }))).status).toBe(404);
  });

  it('password max 128 (login body cap lockout band) + fail-closed gates', async () => {
    const { auth } = await makeAuth();
    expect((await auth.fetch(req('/signup', { body: { username: 'erin', password: 'x'.repeat(129) } }))).status).toBe(400);
    const index = readFileSync('worker/index.ts', 'utf8');
    expect(index).toContain('Fail closed: only an explicit 200');
    expect(index).toContain('/^[PS][0-9A-F]{11}$/');
  });

  it('eviction wiring: worker intercepts manage, room closes 4003', () => {
    const index = readFileSync('worker/index.ts', 'utf8');
    const room = readFileSync('worker/room-do.ts', 'utf8');
    expect(index).toContain("url.pathname === '/api/groups/manage'");
    expect(index).toContain("'https://do/evict'");
    expect(room).toContain("url.pathname === '/evict'");
    expect(room).toContain("ws.close(4003, 'Removed from group')");
  });
});
