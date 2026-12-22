import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';

// v1.2.51 fresh-sweep batch:
// 1. Sticker/GIF/poll/voice instant sends bypassed an armed schedule,
//    leaving it armed to silently capture the next typed message.
// 2. Read markers were uncapped: shape-validated keys could mint
//    unlimited permanent entries in the shared Auth DO.
const read = (p: string) => readFileSync(p, 'utf8');

function req(p: string, opts: { body?: unknown; token?: string } = {}) {
  return new Request(`https://do${p}`, {
    method: opts.body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

describe('v1.2.51 schedule disarm + read-marker cap', () => {
  it('every instant-send path disarms an armed schedule loudly', () => {
    const src = read('src/client/components/MessageInput.tsx');
    expect(src).toContain('const disarmScheduleFor = (kind: string)');
    expect(src).toContain("disarmScheduleFor('Stickers'); onSendMessage(`${consumeSilentPrefix()}[[STICKER]]${e}`, undefined, replyingTo || undefined)");
    expect(src).toContain("disarmScheduleFor('GIFs'); onSendMessage(`${consumeSilentPrefix()}[[GIF]]${e}`, undefined, replyingTo || undefined)");
    expect(src).toContain("disarmScheduleFor('Voice notes')");
    // Poll disarms only on success: a failed poll must not eat the schedule.
    expect(src).toContain("disarmScheduleFor('Polls')");
    // Emoji insertion edits the scheduled text and must not disarm.
    expect(src).not.toContain("disarmScheduleFor('Emoji");
  });

  it('read markers cap at 500 distinct keys; existing markers still update', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const res = await auth.fetch(req('/signup', { body: { username: 'alice', password: 'long-enough-password' } }));
    expect(res.status).toBe(201);
    const token = ((await res.json()) as { token: string }).token;

    // Below cap: new key accepted.
    expect((await auth.fetch(req('/read-marker', { token, body: { key: 'saved', ts: 1000 } }))).status).toBe(200);

    for (let i = 0; i < 499; i++) {
      map.set(`read:alice:${encodeURIComponent(`group:g${i}`)}`, { key: `group:g${i}`, ts: 1000 });
    }
    // At cap: a brand-new key is refused and stores nothing.
    const refused = await auth.fetch(req('/read-marker', { token, body: { key: 'group:brandnew', ts: 2000 } }));
    expect(refused.status).toBe(429);
    expect(map.has(`read:alice:${encodeURIComponent('group:brandnew')}`)).toBe(false);
    // Existing marker still updates monotonically at cap.
    const upd = await auth.fetch(req('/read-marker', { token, body: { key: 'saved', ts: 3000 } }));
    expect(upd.status).toBe(200);
    expect((map.get(`read:alice:${encodeURIComponent('saved')}`) as { ts: number }).ts).toBe(3000);
  });

  it('version is 1.2.56 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.56'");
    expect(read('package.json')).toContain('"version": "1.2.56"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.56');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.56'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.56"');
  });
});
