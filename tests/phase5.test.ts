import { describe, it, expect } from 'vitest';
import { makeAuth, req } from './do-fake.ts';

// Behaviour tests (converted from string-matching).
describe('Phase 5: group admins/permissions/invite (behaviour)', () => {
  it('promote, topic, permission, invite lookup, remove', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    const bob = await signup('bob');
    const created = await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Club' } }));
    const { group } = (await created.json()) as { group: { id: string; inviteCode: string } };
    await auth.fetch(req('/groups/join', { token: bob.token, body: { id: group.id } }));

    const manage = (token: string, body: unknown) => auth.fetch(req('/groups/manage', { token, body }));
    // Non-admin cannot promote.
    expect((await manage(bob.token, { id: group.id, action: 'promote', target: 'bob' })).status).toBe(403);
    // Member can add a topic; admin can promote + set permission.
    expect((await manage(bob.token, { id: group.id, action: 'topic', target: 'General' })).status).toBe(200);
    const promoted = await manage(alice.token, { id: group.id, action: 'promote', target: 'bob' });
    const pg = (await promoted.json()) as { group: { admins: string[]; topics: string[] } };
    expect(pg.group.admins).toContain('bob');
    expect(pg.group.topics).toContain('General');
    const perm = await manage(alice.token, { id: group.id, action: 'permission', value: true });
    expect(((await perm.json()) as { group: { onlyAdminsPost: boolean } }).group.onlyAdminsPost).toBe(true);

    const invite = await auth.fetch(req(`/groups/invite?code=${group.inviteCode}`, { token: bob.token }));
    expect(invite.status).toBe(200);

    const removed = await manage(alice.token, { id: group.id, action: 'remove', target: 'bob' });
    const rg = (await removed.json()) as { group: { members: string[]; admins: string[] } };
    expect(rg.group.members).not.toContain('bob');
    expect(rg.group.admins).not.toContain('bob');
  });
});
