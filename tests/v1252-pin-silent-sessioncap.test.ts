import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState } from './do-fake.ts';
import { AuthDurableObject, MAX_SESSIONS_PER_USER } from '../worker/auth-do.ts';
import { displayParts } from '../src/utils/message-text.ts';

// v1.2.52 fresh-sweep batch:
// 1. Open-at-latest pin unpin compared consecutive scroll events, so a
//    slow scroll-up (<=4px per event) never released it and the next
//    typing/reaction yanked the history reader to the bottom.
// 2. Armed Silent was ignored by sticker/GIF/poll/voice instant sends
//    (peer notified normally) and stayed armed, silently capturing the
//    NEXT typed message — the schedule trap's twin.
// 3. Session minting was uncapped: one account could grow unbounded
//    30-day session keys in the shared Auth DO.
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

describe('v1.2.52 cumulative unpin + silent instant sends + session cap', () => {
  it('unpin measures cumulative travel from the highest scrollTop, not per-event drops', () => {
    const src = read('src/client/components/ChatArea.tsx');
    expect(src).toContain('const maxScrollTopRef = useRef(0);');
    expect(src).toContain('maxScrollTopRef.current - el.scrollTop > 4 && distance > 160');
    expect(src).not.toContain('lastScrollTopRef');
    // Slow drag simulation: 2px steps from the bottom must unpin once
    // cumulative travel passes 4px while far from the bottom; layout
    // growth (scrollTop unchanged, distance grows) must not.
    const shouldUnpin = (maxTop: number, top: number, distance: number) =>
      maxTop - top > 4 && distance > 160;
    let maxTop = 1000;
    let unpinnedAt: number | null = null;
    for (let top = 1000; top >= 900; top -= 2) {
      if (top > maxTop) maxTop = top;
      if (shouldUnpin(maxTop, top, 500)) { unpinnedAt = top; break; }
    }
    expect(unpinnedAt).toBe(994);
    expect(shouldUnpin(1000, 1000, 900)).toBe(false);
    expect(shouldUnpin(1000, 990, 100)).toBe(false);
  });

  it('silent is honoured by sticker/GIF and disarmed loudly for poll/voice/edit', () => {
    const src = read('src/client/components/MessageInput.tsx');
    expect(src).toContain('const consumeSilentPrefix = (): string => {');
    expect(src).toContain("onSendMessage(`${consumeSilentPrefix()}[[STICKER]]${sticker.emoji}`, undefined, replyingTo || undefined)");
    expect(src).toContain("onSendMessage(`${consumeSilentPrefix()}[[GIF]]${e}`, undefined, replyingTo || undefined)");
    expect(src).toContain("disarmSilentFor('Voice notes', disarmScheduleFor('Voice notes'));");
    expect(src).toContain("disarmSilentFor('Polls', disarmScheduleFor('Polls'));");
    expect(src).toContain("disarmSilentFor('Edits');");
    // Wire format renders as a silent sticker, not literal marker text.
    expect(displayParts('[[SILENT]][[STICKER]]😀', null))
      .toEqual({ silent: true, forwardedFrom: null, body: '[[STICKER]]😀' });
  });

  it('sessions cap at 20 per account; oldest evicted, other users untouched', async () => {
    const { state, map } = fakeState();
    const auth = new AuthDurableObject(state as never);
    const signup = await auth.fetch(req('/signup', { body: { username: 'alice', password: 'long-enough-password' } }));
    expect(signup.status).toBe(201);
    const tokens: string[] = [((await signup.json()) as { token: string }).token];
    for (let i = 0; i < 24; i++) {
      const res = await auth.fetch(req('/login', { body: { username: 'alice', password: 'long-enough-password' } }));
      expect(res.status).toBe(200);
      tokens.push(((await res.json()) as { token: string }).token);
    }
    expect(MAX_SESSIONS_PER_USER).toBe(20);
    const sessionKeys = [...map.keys()].filter((k) => k.startsWith('session:'));
    expect(sessionKeys.length).toBe(20);
    // Oldest token is dead, newest works.
    expect((await auth.fetch(req('/sessions', { token: tokens[0] }))).status).toBe(401);
    const latest = await auth.fetch(req('/sessions', { token: tokens[tokens.length - 1] }));
    expect(latest.status).toBe(200);
    expect(((await latest.json()) as { sessions: unknown[] }).sessions.length).toBe(20);

    // A second account's session is not evicted by alice's minting.
    const bob = await auth.fetch(req('/signup', { body: { username: 'bob', password: 'long-enough-password' } }));
    const bobToken = ((await bob.json()) as { token: string }).token;
    for (let i = 0; i < 3; i++) {
      await auth.fetch(req('/login', { body: { username: 'alice', password: 'long-enough-password' } }));
    }
    expect((await auth.fetch(req('/sessions', { token: bobToken }))).status).toBe(200);
    expect([...map.keys()].filter((k) => k.startsWith('session:')).length).toBe(21);
  }, 60_000);

  it('version is 1.2.87 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.87'");
    expect(read('package.json')).toContain('"version": "1.2.87"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.87');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.87'");
  });
});
