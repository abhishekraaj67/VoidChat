import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeAuth, req } from './do-fake.ts';

// Abhishek bug batch 2026-12-17 10:50-11:03 IST: new account saw all
// chats, other person's message rendered own, messy composer, username
// search, encryption banner in stored groups, case-duplicate members.
const read = (f: string) => readFileSync(f, 'utf8');

describe('case-duplicate usernames', () => {
  it('case-variant signup is rejected, original case kept', async () => {
    const { auth, signup } = await makeAuth();
    await signup('Abhishek');
    const res = await auth.fetch(req('/signup', { body: { username: 'abhishek', password: 'long-enough-password' } }));
    expect(res.status).toBe(409);
  });

  it('admin adding a case variant stores the account case once', async () => {
    const { auth, signup } = await makeAuth();
    const alice = await signup('alice');
    await signup('Bob');
    const { group } = (await (await auth.fetch(req('/groups', { token: alice.token, body: { name: 'G' } }))).json()) as { group: { id: string } };
    const add = (target: string) => auth.fetch(req('/groups/manage', { token: alice.token, body: { id: group.id, action: 'add', target } }));
    expect((await add('bob')).status).toBe(200);
    expect((await add('BOB')).status).toBe(200);
    const list = (await (await auth.fetch(req('/groups', { token: alice.token }))).json()) as { groups: { id: string; members: string[] }[] };
    const members = list.groups.find((g) => g.id === group.id)!.members;
    expect(members.filter((m) => m.toLowerCase() === 'bob')).toEqual(['Bob']);
    expect((await add('nosuchuser')).status).toBe(404);
  });
});

describe('username search + discovery', () => {
  it('exact username match sorts first', async () => {
    const { auth, signup } = await makeAuth();
    const me = await signup('meuser');
    await signup('abhishek2');
    await signup('Abhishek');
    const data = (await (await auth.fetch(req('/users?q=abhishek', { token: me.token }))).json()) as { users: string[] };
    expect(data.users[0]).toBe('Abhishek');
  });

  it('group list does not inject a synthetic chat for new accounts', async () => {
    const { auth, signup } = await makeAuth();
    const fresh = await signup('freshuser');
    const data = (await (await auth.fetch(req('/groups', { token: fresh.token }))).json()) as { groups: { id: string }[] };
    expect(data.groups.map((g) => g.id)).not.toContain('TEAM12');
    expect(data.groups).toEqual([]);
  });
});

describe('UI guards', () => {
  it('isOwn is decided by authenticated username, not device participantId', () => {
    const s = read('src/client/components/ChatArea.tsx');
    expect(s).toContain('msg.senderName.toLowerCase() === currentUserName.toLowerCase()');
    expect(s).not.toContain('msg.senderId === currentUserId ||');
  });
  it('encryption verify banner only outside stored chats', () => {
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain('!storedChat && crypto.unverifiedPeerIds.length > 0');
  });
  it('chat list: joined only on home, Discover only in search, people only in search', () => {
    const s = read('src/client/pages/LandingPage.tsx');
    expect(s).toContain('Discover');
    expect(s).toContain('entries.filter((e) => e.joined &&');
    expect(s).toContain('const discover = searching ?');
    expect(s).toContain('voidchat-opened-personal-');
  });
  it('composer: schedule/silent in the 3-dot menu, timer not in the bar (v1.2.74)', () => {
    const s = read('src/client/components/MessageInput.tsx');
    expect(s).not.toContain('sendOptionsOpen');
    expect(s).not.toContain('Schedule or send silently');
    expect(read('src/client/components/Header.tsx')).toContain('Schedule message');
  });
  it('discovery join uses the join response room code', () => {
    const s = read('src/services/api.ts');
    expect(s).toContain('joined?.roomCode');
  });
});
