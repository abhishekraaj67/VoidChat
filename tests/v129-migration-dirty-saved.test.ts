import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { isProfileDirty, profileDraftOf } from '../src/utils/settings-dirty.ts';
import { withServerSavedPreview } from '../src/utils/inbox-preview.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

async function signupLegacy(auth: AuthDurableObject, map: Map<string, unknown>, username: string) {
  const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
  const { token } = (await res.json()) as { token: string };
  const hashed = [...map.keys()].find((k) => k.startsWith('session:')) as string;
  const sess = map.get(hashed);
  map.delete(hashed);
  map.set(`session:${token}`, sess); // pre-upgrade plaintext key
  return { token, hashed };
}

describe('v1.2.16 legacy session migration race', () => {
  it('logout racing a legacy-migration GET cannot resurrect the session', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const { token, hashed } = await signupLegacy(auth, map, 'legacyuser');
    // Fire both together: whichever order the queue picks, the final
    // state must be logged out — no hashed key put back after delete.
    const [verify, out] = await Promise.all([
      auth.fetch(req('/verify', { token })),
      auth.fetch(req('/logout', { method: 'POST', token, body: {} })),
    ]);
    expect(out.status).toBe(200);
    expect([200, 401]).toContain(verify.status);
    expect(map.has(hashed)).toBe(false);
    expect(map.has(`session:${token}`)).toBe(false);
    const after = await auth.fetch(req('/verify', { token }));
    expect(after.status).toBe(401);
  });

  it('expired legacy session is deleted, never migrated', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const { token, hashed } = await signupLegacy(auth, map, 'expireduser');
    const sess = map.get(`session:${token}`) as { expiresAt: number };
    sess.expiresAt = Date.now() - 1000;
    const verify = await auth.fetch(req('/verify', { token }));
    expect(verify.status).toBe(401);
    expect(map.has(hashed)).toBe(false);
    expect(map.has(`session:${token}`)).toBe(false);
  });

  it('migration write is queue-routed with in-queue re-reads', () => {
    const src = read('worker/auth-do.ts');
    expect(src).toContain('account:${legacyPeek.username.toLowerCase()}'); // v1.2.29: account key, not global
    expect(src).toContain('inQueue');
  });
});

describe('v1.2.16 settings dirty value-compare', () => {
  const base = profileDraftOf({
    displayName: 'Ram', bio: 'hi', photo: 'data:x',
    privacy: { lastSeen: 'everyone', photo: 'contacts' },
  });
  it('restoring original values clears dirty', () => {
    expect(isProfileDirty(base, { ...base, displayName: 'Ram2' })).toBe(true);
    expect(isProfileDirty(base, profileDraftOf(base))).toBe(false);
    expect(isProfileDirty(base, { ...base, privacy: { ...base.privacy, photo: 'nobody' } })).toBe(true);
    expect(isProfileDirty(base, { ...base, displayName: 'Ram ' })).toBe(true); // no trim
    expect(isProfileDirty(null, base)).toBe(true); // no baseline: guard stays
    expect(isProfileDirty(base, null)).toBe(false);
  });
  it('panel has no one-way dirty latch left', () => {
    const src = read('src/client/components/SettingsPanel.tsx');
    expect(src).not.toContain('dirtyRef.current = true');
    expect(src).toContain('isProfileDirty(baselineRef.current, next)');
    expect(src).toContain('baselineRef.current = profileDraftOf(profile)');
  });
});

describe('v1.2.16 saved preview server seed', () => {
  it('newer wins both ways; null seed keeps local', () => {
    const local = { saved: { text: 'You: local', time: 200, lastId: 'a', unread: 0 } };
    expect(withServerSavedPreview(local, { text: 'You: server', time: 300, lastId: 'b' }).saved.text)
      .toBe('You: server');
    expect(withServerSavedPreview(local, { text: 'You: old', time: 100, lastId: 'c' })).toBe(local);
    expect(withServerSavedPreview(local, null)).toBe(local);
    expect(withServerSavedPreview({}, { text: 'You: first', time: 50, lastId: 'd' }).saved)
      .toMatchObject({ text: 'You: first', unread: 0 });
  });
  it('endpoint is read-only, auth-gated, deleted notes never preview', () => {
    const src = read('worker/index.ts');
    expect(src).toContain("url.pathname === '/api/saved/preview' && request.method === 'GET'");
    expect(src).toContain('m.deleted === true');
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('getInboxPreviews(');
    expect(landing).toContain('withServerInboxPreviews(inboxPreviews, serverSeeds)');
  });
});
