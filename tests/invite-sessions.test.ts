import { describe, it, expect } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

const PW = 'long-enough-password';

// Invite rotation: a removed member keeps the old invite link forever
// unless the admin can kill it. Revoke-others: compromise response that
// keeps the current device signed in, password-gated.
describe('Invite rotation', () => {
  it('removed member cannot rejoin with the old link after rotation', async () => {
    const { auth, map, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    const created = await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Secret', visibility: 'private' } }));
    const { group } = (await created.json()) as { group: { id: string; inviteCode: string } };
    const oldCode = group.inviteCode;

    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id, inviteCode: oldCode } }))).status).toBe(200);
    // Admin removes bob; without rotation the old link still works.
    expect((await auth.fetch(req('/groups/manage', { token: alice.token, body: { id: group.id, action: 'remove', target: 'bob' } }))).status).toBe(200);
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id, inviteCode: oldCode } }))).status).toBe(200);
    await auth.fetch(req('/groups/manage', { token: alice.token, body: { id: group.id, action: 'remove', target: 'bob' } }));

    // Non-admin / non-member / anonymous cannot rotate.
    expect((await auth.fetch(req('/groups/manage', { token: bob.token, body: { id: group.id, action: 'rotate-invite' } }))).status).toBe(403);
    expect((await auth.fetch(req('/groups/manage', { body: { id: group.id, action: 'rotate-invite' } }))).status).toBe(401);

    const rotated = await auth.fetch(req('/groups/manage', { token: alice.token, body: { id: group.id, action: 'rotate-invite' } }));
    expect(rotated.status).toBe(200);
    const newCode = ((await rotated.json()) as { group: { inviteCode: string } }).group.inviteCode;
    expect(newCode).not.toBe(oldCode);
    expect(newCode).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10}$/);
    expect(map.has(`invite:${oldCode}`)).toBe(false);
    expect(map.get(`invite:${newCode}`)).toBe(group.id);

    // Old link is dead everywhere; new link works.
    expect((await auth.fetch(req(`/groups/invite?code=${oldCode}`, { token: bob.token }))).status).toBe(404);
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id, inviteCode: oldCode } }))).status).toBe(403);
    expect((await auth.fetch(req(`/groups/invite?code=${newCode}`, { token: bob.token }))).status).toBe(200);
    expect((await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id, inviteCode: newCode } }))).status).toBe(200);

    // A stale index entry (crash window) must not resurrect the old code.
    map.set(`invite:${oldCode}`, group.id);
    expect((await auth.fetch(req(`/groups/invite?code=${oldCode}`, { token: bob.token }))).status).toBe(404);

    // Existing members stay members after rotation.
    const aliceList = (await (await auth.fetch(req('/groups', { token: alice.token }))).json()) as { groups: Array<{ id: string }> };
    expect(aliceList.groups.map((g) => g.id)).toContain(group.id);
  });

  it('legacy group without an invite code gets one on rotate', async () => {
    const { auth, map, signup } = await makeAuth();
    const alice = await signup('alice');
    map.set('group:GLEGACY001', { id: 'GLEGACY001', name: 'Old', createdBy: 'alice', members: ['alice'], admins: ['alice'], roomCode: 'GLEGACYROOM1', createdAt: Date.now(), visibility: 'private' });
    const rotated = await auth.fetch(req('/groups/manage', { token: alice.token, body: { id: 'GLEGACY001', action: 'rotate-invite' } }));
    expect(rotated.status).toBe(200);
    const code = ((await rotated.json()) as { group: { inviteCode: string } }).group.inviteCode;
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10}$/);
    expect((await auth.fetch(req(`/groups/invite?code=${code}`, { token: alice.token }))).status).toBe(200);
  });
});

describe('Revoke other sessions', () => {
  it('password-gated; current survives, others (incl. legacy/expired) go', async () => {
    const { auth, map, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    const second = await auth.fetch(req('/login', { body: { username: 'alice', password: PW } }));
    const otherToken = ((await second.json()) as { token: string }).token;
    map.set('session:legacy-token-xyz', { username: 'alice', createdAt: Date.now(), expiresAt: Date.now() + 86400000 });
    map.set('session:expired-token-xyz', { username: 'alice', createdAt: Date.now() - 40 * 86400000, expiresAt: Date.now() - 86400000 });

    expect((await auth.fetch(req('/sessions/revoke-others', { body: { password: PW } }))).status).toBe(401);
    expect((await auth.fetch(req('/sessions/revoke-others', { token: alice.token, body: {} }))).status).toBe(401);
    expect((await auth.fetch(req('/sessions/revoke-others', { token: alice.token, body: { password: 'wrong-password' } }))).status).toBe(401);
    // Failed attempts changed nothing.
    expect((await auth.fetch(req('/profile', { token: otherToken }))).status).toBe(200);

    const ok = await auth.fetch(req('/sessions/revoke-others', { token: alice.token, body: { password: PW } }));
    expect(ok.status).toBe(200);
    // other login + legacy counted; expired deleted but not counted.
    expect(((await ok.json()) as { revoked: number }).revoked).toBe(2);
    expect(map.has('session:legacy-token-xyz')).toBe(false);
    expect(map.has('session:expired-token-xyz')).toBe(false);
    expect((await auth.fetch(req('/profile', { token: alice.token }))).status).toBe(200);
    expect((await auth.fetch(req('/profile', { token: otherToken }))).status).toBe(401);
    // Other users untouched; retry is idempotent.
    expect((await auth.fetch(req('/profile', { token: bob.token }))).status).toBe(200);
    const again = await auth.fetch(req('/sessions/revoke-others', { token: alice.token, body: { password: PW } }));
    expect(((await again.json()) as { revoked: number }).revoked).toBe(0);
  });
});
