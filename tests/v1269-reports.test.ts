import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { fakeState, req } from './do-fake.ts';

// Report flow + admin queue (Batch D item 5). Admins come from the
// ADMIN_USERNAMES Worker var; unset = queue visible to nobody.
async function setup(admins?: string) {
  const auth = new AuthDurableObject(fakeState().state as never,
    admins ? { ADMIN_USERNAMES: admins } : undefined);
  const signup = async (username: string) => {
    const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
    return ((await res.json()) as { token: string }).token;
  };
  const alice = await signup('alice');
  const bob = await signup('bob');
  const admin = await signup('adminuser');
  const call = (path: string, token: string, body?: Record<string, unknown>) =>
    auth.fetch(req(path, { headers: { Authorization: `Bearer ${token}` }, ...(body ? { body } : {}) }));
  return { auth, alice, bob, admin, call };
}

describe('v1.2.69 reports + admin queue', () => {
  it('report stores, dedupes open repeat, validates input', async () => {
    const { alice, call } = await setup('adminuser');
    const body = { target: 'bob', reason: 'spam', detail: 'roz spam', roomCode: 'ROOM1234', messageId: 'msg-12345678' };
    const first = await call('/reports', alice, body);
    expect(first.status).toBe(200);
    const again = await call('/reports', alice, body);
    expect(((await again.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    expect((await call('/reports', alice, { target: 'alice', reason: 'spam' })).status).toBe(400);
    expect((await call('/reports', alice, { target: 'bob', reason: 'nope' })).status).toBe(400);
  });
  it('queue is admin-only; admin resolves', async () => {
    const { alice, bob, admin, call } = await setup('adminuser');
    await call('/reports', alice, { target: 'bob', reason: 'harassment', messageId: 'msg-87654321' });
    expect((await call('/reports', bob)).status).toBe(403);
    expect((await call('/reports/resolve', bob, { id: 'x' })).status).toBe(403);
    const queue = await call('/reports', admin);
    expect(queue.status).toBe(200);
    const reports = ((await queue.json()) as { reports: Array<Record<string, unknown>> }).reports;
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ reporter: 'alice', target: 'bob', reason: 'harassment', status: 'open' });
    const resolved = await call('/reports/resolve', admin, { id: reports[0].id, status: 'resolved' });
    expect(resolved.status).toBe(200);
    const after = ((await (await call('/reports', admin)).json()) as { reports: Array<Record<string, unknown>> }).reports;
    expect(after[0].status).toBe('resolved');
    expect(after[0].resolvedBy).toBe('adminuser');
  });
  it('no admins configured: reports stored, queue hidden from everyone', async () => {
    const { alice, admin, call } = await setup();
    expect((await call('/reports', alice, { target: 'bob', reason: 'scam' })).status).toBe(200);
    expect((await call('/reports', admin)).status).toBe(403);
    const profile = await (await call('/profile', admin)).json() as { profile: { isAdmin: boolean } };
    expect(profile.profile.isAdmin).toBe(false);
  });
  it('profile flags admins; UI wiring present', async () => {
    const { admin, call } = await setup('adminuser, someoneelse');
    const profile = await (await call('/profile', admin)).json() as { profile: { isAdmin: boolean } };
    expect(profile.profile.isAdmin).toBe(true);
    const menu = readFileSync('src/client/components/MessageActionMenu.tsx', 'utf8');
    expect(menu).toContain('Report');
    const settings = readFileSync('src/client/components/SettingsPanel.tsx', 'utf8');
    expect(settings).toContain('Report queue');
    expect(settings).toContain('profile.isAdmin');
  });
});
