import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { makeAuth, req } from './do-fake.ts';

// v1.2.16: keyed-queue infra in Auth DO (all POSTs still on 'global'),
// plus silent-dead-click fixes from the fresh sweep.
describe('v1.2.16 keyed queue infra + dead-click fixes', () => {
  it('auth-do uses keyed queues with identity-guarded cleanup, no writeQueue', () => {
    const a = readFileSync('worker/auth-do.ts', 'utf8');
    expect(a).toContain('private queues = new Map<string, Promise<unknown>>()');
    expect(a).toContain("this.enqueue('global'");
    expect(a).toContain('if (this.queues.get(key) === tail) this.queues.delete(key)');
    expect(a).not.toContain('writeQueue');
  });

  it('a failing POST does not wedge the queue for the next POST', async () => {
    const { auth, signup } = await makeAuth();
    const frank = await signup('frank');
    // Bad profile payload type -> error response, queue must stay alive.
    const bad = await auth.fetch(req('/profile', { token: frank.token, body: { displayName: 42 } }));
    expect([200, 400]).toContain(bad.status);
    const good = await auth.fetch(req('/profile', { token: frank.token, body: { bio: 'still alive' } }));
    expect(good.status).toBe(200);
    const res = await auth.fetch(req('/profile', { token: frank.token }));
    const { profile } = (await res.json()) as { profile: { bio: string } };
    expect(profile.bio).toBe('still alive');
  });

  it('concurrent profile writes still serialize (no lost update)', async () => {
    const { auth, signup } = await makeAuth();
    const gina = await signup('gina');
    const [a, b] = await Promise.all([
      auth.fetch(req('/profile', { token: gina.token, body: { displayName: 'Gina G' } })),
      auth.fetch(req('/profile', { token: gina.token, body: { bio: 'hi there' } })),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const res = await auth.fetch(req('/profile', { token: gina.token }));
    const { profile } = (await res.json()) as { profile: { displayName: string; bio: string } };
    expect(profile.displayName).toBe('Gina G');
    expect(profile.bio).toBe('hi there');
  });

  it('Group info copy uses fallback helper, never bare clipboard optional-chain', () => {
    const g = readFileSync('src/client/components/GroupInfoPanel.tsx', 'utf8');
    expect(g).toContain('copyToClipboard(peer.fingerprint');
    expect(g).toContain('copyToClipboard(invite)');
    expect(g).not.toContain('navigator.clipboard?.writeText');
  });

  it('Settings: photo inputs reset, discard-unsaved confirm on all close paths', () => {
    const s = readFileSync('src/client/components/SettingsPanel.tsx', 'utf8');
    expect(s.match(/e\.target\.value = ''/g)).toHaveLength(2);
    expect(s).toContain('Discard unsaved changes?');
    expect(s).toContain('onClick={requestClose}');
    expect(s).toContain('requestCloseRef.current()');
    expect(s).toContain("aria-label={`Accent ${name}`}");
  });

  it('voice-note play failure is visible, reactions labelled', () => {
    const v = readFileSync('src/client/components/VoiceNotePlayer.tsx', 'utf8');
    expect(v).toContain('Could not play this voice note');
    expect(v).toContain('role="alert"');
    const c = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(c).toContain('aria-pressed={hasReacted}');
    const l = readFileSync('src/client/pages/LandingPage.tsx', 'utf8');
    expect(l).toContain("aria-label={creating === 'group' ? 'Group name' : 'Channel name'}");
  });

  it('version is 1.2.90 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.90'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.90"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.90');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.90'");
  });
});
