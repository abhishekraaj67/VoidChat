import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// v1.2.22: (1) block gate — an already-open personal chat froze visible
// writes after either side blocked the other (worker gate, source-level
// + internal allowed-users endpoint unit). (2) POLL marker spoofing —
// user-typed [[POLL:id]] rejected on post/edit; only /poll creates it.

async function room() {
  const { state } = fakeState();
  const r = new RoomDurableObject(state as never, {});
  await r.fetch(req('/init', { body: { roomCode: 'P0123456789A', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));
  return r;
}
async function history(r: RoomDurableObject, user = 'bob') {
  const res = await r.fetch(req('/history', { method: 'GET', headers: { 'X-Username': user } }));
  return (await res.json()) as { messages: Array<Record<string, unknown>> };
}

describe('v1.2.22 block gate + poll marker', () => {
  it('allowed-users internal endpoint returns the personal pair', async () => {
    const r = await room();
    const res = await r.fetch(req('/allowed-users', { method: 'GET' }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { allowedUsers: string[] }).allowedUsers).toEqual(['alice', 'bob']);
  });

  it('worker gate: personal P-code writes check both blocked lists, fail-closed', () => {
    const src = readFileSync('worker/index.ts', 'utf8');
    expect(src).toContain('/^P[0-9A-F]{11}$/.test(roomCode)');
    expect(src).toContain("action === 'post' || action === 'poll' || action === 'poll-vote'");
    expect(src).toContain("action === 'edit-message' || action === 'pin' || action === 'react'");
    expect(src).toContain("action === 'clear-history' || action === 'schedule'))");
    expect(src).toContain('https://do/allowed-users');
    expect(src).toContain('peerBlockedMe');
    expect(src).toContain("error: 'Chat unavailable' }), { status: 403");
    // allowed-users must not be a public room action.
    expect(src).not.toContain('delete-for-me|allowed-users');
  });

  it('typed [[POLL: post rejected, history stays empty', async () => {
    const r = await room();
    const res = await r.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'spoof-msg-00001', text: '[[POLL:fake123]] Vote now' },
    }));
    expect(res.status).toBe(400);
    expect((await history(r)).messages).toHaveLength(0);
  });

  it('edit into [[POLL: rejected, original text unchanged', async () => {
    const r = await room();
    await r.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'real-msg-000001', text: 'hello' },
    }));
    const res = await r.fetch(req('/edit-message', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'real-msg-000001', text: '[[POLL:fake123]] hi' },
    }));
    expect(res.status).toBe(400);
    expect((await history(r)).messages[0].plainText).toBe('hello');
  });

  it('mid-text marker discussion posts; typed forward marker rejected (structured field instead)', async () => {
    const r = await room();
    expect((await r.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'mid-msg-0000001', text: 'see [[POLL:x]] and [[FWD:Alice]] in the middle' },
    }))).status).toBe(200);
    expect((await r.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'fwd-msg-0000001', text: '[[FWD:Alice]] forwarded text' },
    }))).status).toBe(400);
    // v1.2.50: an unverified client claim of the origin is rejected;
    // only the server-verified forward path may set the label.
    expect((await r.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'fwd-msg-0000002', text: 'forwarded text', forwardedFrom: 'Alice' },
    }))).status).toBe(400);
  });

  it('real /poll still creates the marker message', async () => {
    const r = await room();
    const res = await r.fetch(req('/poll', {
      headers: { 'X-Username': 'alice' }, body: { question: 'Q?', options: ['a', 'b'] },
    }));
    expect([200, 201]).toContain(res.status);
    const h = await history(r);
    expect(String(h.messages[h.messages.length - 1].plainText)).toMatch(/^\[\[POLL:/);
  });

  it('version is 1.2.88 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.88'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.88"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.88');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.88'");
  });
});
