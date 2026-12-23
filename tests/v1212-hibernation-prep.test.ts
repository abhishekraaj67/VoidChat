import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, fakeWs, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { toAttachment } from '../worker/session-attachment.ts';
import worker from '../worker/index.ts';

// v1.2.16: WS hibernation prep slice 2 — do-fake hibernation surface,
// ensureSessions() wake rebuild (merge-only, garbage/pre-join skipped,
// auto-response timestamp wins for lastSeen), join-time attachment.
// Prod behaviour unchanged: no acceptWebSocket call sites yet, so
// getWebSockets() is empty live and ensureSessions is a no-op there.
// Plus: verifyAuth/roomAccess fail closed on Auth DO exception, and
// light-mode link-card / deleted-sender / topic-row fixes.

function attachmentFor(username: string, lastSeenAt: number) {
  return toAttachment({
    participant: { id: `pid-${username}`, displayName: username, joinedAt: lastSeenAt - 1000 },
    verifiedUsername: username,
    canPost: true,
    lastSeenAt,
    lastTypingBroadcast: 0,
    lastTypingStopBroadcast: 0,
  });
}

async function seededRoom() {
  const fake = fakeState();
  const room = new RoomDurableObject(fake.state as never, {});
  const res = await room.fetch(req('/init', {
    body: { roomCode: 'WAKE1234', mode: 'group', persistent: true },
  }));
  expect(res.status).toBe(200);
  return fake;
}

describe('v1.2.16 hibernation wake rebuild', () => {
  it('rebuilds sessions from attachments on wake: info count + evict work', async () => {
    const fake = await seededRoom();
    const alice = fakeWs();
    alice.serializeAttachment(attachmentFor('alice', Date.now()));
    const bob = fakeWs();
    bob.serializeAttachment(attachmentFor('bob', Date.now()));
    fake.state.acceptWebSocket(alice);
    fake.state.acceptWebSocket(bob);

    // Simulated wake: fresh DO instance over the same state.
    const woken = new RoomDurableObject(fake.state as never, {});
    await new Promise((r) => setTimeout(r, 0)); // constructor restore (blockConcurrencyWhile gates this in prod)
    const info = await (await woken.fetch(req('/info'))).json() as { participantCount: number };
    expect(info.participantCount).toBe(2);

    // Ban/remove eviction must reach a hibernated socket after wake.
    const evict = await (await woken.fetch(req('/evict', { body: { username: 'alice' } }))).json() as { closed: number };
    expect(evict.closed).toBe(1);
    expect(alice.closes[0]?.code).toBe(4003);
    expect(bob.closes).toHaveLength(0);
  });

  it('skips pre-join and garbage-attachment sockets', async () => {
    const fake = await seededRoom();
    const preJoin = fakeWs(); // no attachment yet
    const garbage = fakeWs();
    garbage.serializeAttachment({ v: 99, junk: true });
    const good = fakeWs();
    good.serializeAttachment(attachmentFor('carol', Date.now()));
    fake.state.acceptWebSocket(preJoin);
    fake.state.acceptWebSocket(garbage);
    fake.state.acceptWebSocket(good);

    const woken = new RoomDurableObject(fake.state as never, {});
    await new Promise((r) => setTimeout(r, 0)); // constructor restore (blockConcurrencyWhile gates this in prod)
    const info = await (await woken.fetch(req('/info'))).json() as { participantCount: number };
    expect(info.participantCount).toBe(1);
  });

  it('auto-response ping timestamp refreshes lastSeen so a pinging peer is not pruned', async () => {
    const fake = await seededRoom();
    const stale = fakeWs();
    // Attachment frozen an hour ago, but auto-pong answered just now.
    stale.serializeAttachment(attachmentFor('dave', Date.now() - 3_600_000));
    stale.autoResponseAt = new Date();
    fake.state.acceptWebSocket(stale);

    const woken = new RoomDurableObject(fake.state as never, {});
    await new Promise((r) => setTimeout(r, 0)); // constructor restore (blockConcurrencyWhile gates this in prod)
    // /info prunes stale sessions first; dave must survive.
    const info = await (await woken.fetch(req('/info'))).json() as { participantCount: number };
    expect(info.participantCount).toBe(1);
    expect(stale.closes).toHaveLength(0);
  });

  it('join success serializes the session attachment (guarded)', () => {
    const src = readFileSync('worker/room-do.ts', 'utf8');
    expect(src).toContain('serializeAttachment?.(toAttachment(session))');
    expect(src).toContain('ensureSessions()');
    // Atomic migration shipped in v1.2.16 (see v1213 tests).
    expect(src).toContain('state.acceptWebSocket');
  });
});

describe('v1.2.16 auth fail-closed on exception', () => {
  it('Auth DO throw on a verifyAuth route = 401, never 500', async () => {
    const env = {
      ACCOUNTS: {
        idFromName: () => 'accounts',
        get: () => ({ fetch: async () => { throw new Error('DO overloaded'); } }),
      },
    };
    const res = await worker.fetch(
      new Request('https://voidchat.example/api/personal', { method: 'POST', headers: { Cookie: 'voidchat_session=whatever', 'Content-Type': 'application/json' }, body: JSON.stringify({ other: 'bob' }) }),
      env as never,
    );
    expect(res.status).toBe(401);
  });

  it('roomAccess exception path fails closed like !ok', () => {
    const src = readFileSync('worker/index.ts', 'utf8');
    expect(src).toContain("event: 'room_access_failed'");
    expect(src).toContain("event: 'verify_auth_failed'");
  });
});

describe('v1.2.16 light + layout fixes', () => {
  it('link card uses flippable surface, deleted sender uses tc-sender-name', () => {
    const chat = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(chat).not.toContain('bg-black/25');
    // v1.2.74: card moved to LinkPreviewCard, same flippable surface.
    expect(readFileSync('src/client/components/LinkPreviewCard.tsx', 'utf8')).toContain('tc-link-card');
    expect(chat).not.toContain("text-[#e5a76b] font-semibold");
    const css = readFileSync('src/index.css', 'utf8');
    expect(css).toContain('[class~="border-l-[#3390EC]"]');
    expect(css).toContain('[class~="hover:text-rose-100"]:hover');
  });

  it('topic row cannot squeeze on fold widths', () => {
    const panel = readFileSync('src/client/components/GroupInfoPanel.tsx', 'utf8');
    expect(panel).toContain('flex-1 min-w-0 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none');
    expect(panel).toContain('shrink-0 whitespace-nowrap');
  });

  it('version is 1.2.84 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.84'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.84"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.84');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.84'");
  });
});
