import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// Server-verified forward (v1.2.50): the "Forwarded from" origin and
// the forwarded text are read by the server from the source chat.
// A client claim on /post is rejected; only the worker's verified
// path (X-Forward-Verified, set after /forward-source) may label.

async function room() {
  const { state, map } = fakeState();
  const r = new RoomDurableObject(state as never, {});
  await r.fetch(req('/init', { body: { roomCode: 'P0123456789A', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));
  return { r, map };
}
const post = (r: RoomDurableObject, body: Record<string, unknown>, user = 'alice', verified = false) =>
  r.fetch(req('/post', {
    headers: { 'X-Username': user, ...(verified ? { 'X-Forward-Verified': '1' } : {}) },
    body,
  }));
const source = (r: RoomDurableObject, messageId: string, user = 'bob') =>
  r.fetch(req('/forward-source', { headers: { 'X-Username': user }, body: { messageId } }));
async function history(r: RoomDurableObject, user = 'bob') {
  const res = await r.fetch(req('/history', { method: 'GET', headers: { 'X-Username': user } }));
  return (await res.json()) as { messages: Array<Record<string, unknown>> };
}

describe('server-verified forward: room DO', () => {
  it('direct client claim of forwardedFrom is rejected, nothing stored', async () => {
    const { r } = await room();
    const res = await post(r, { messageId: 'claim-msg-00001', text: 'trust me, Alice said this', forwardedFrom: 'Alice' });
    expect(res.status).toBe(400);
    expect((await history(r)).messages).toHaveLength(0);
  });

  it('verified path stores the label; invalid origin still rejected', async () => {
    const { r } = await room();
    expect((await post(r, { messageId: 'fwd-msg-0000001', text: 'real forward', forwardedFrom: 'Alice' }, 'bob', true)).status).toBe(200);
    expect((await post(r, { messageId: 'fwd-msg-0000002', text: 'bad', forwardedFrom: 'x'.repeat(61) }, 'bob', true)).status).toBe(400);
    const msgs = (await history(r)).messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].forwardedFrom).toBe('Alice');
    expect(msgs[0].senderName).toBe('bob');
  });

  it('forward-source derives text + origin from the stored message', async () => {
    const { r } = await room();
    await post(r, { messageId: 'src-msg-0000001', text: 'hello from alice' });
    const res = await source(r, 'src-msg-0000001');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'hello from alice', forwardedFrom: 'alice' });
  });

  it('re-forward keeps the first origin; silent prefix is stripped', async () => {
    const { r } = await room();
    await post(r, { messageId: 'src-msg-0000002', text: '[[SILENT]]quiet words', forwardedFrom: 'Meera' }, 'bob', true);
    const res = await source(r, 'src-msg-0000002', 'alice');
    expect(await res.json()).toEqual({ text: 'quiet words', forwardedFrom: 'Meera' });
  });

  it('poll forwards its question text, not the marker', async () => {
    const { r } = await room();
    const poll = await r.fetch(req('/poll', {
      headers: { 'X-Username': 'alice' },
      body: { question: 'Best day?', options: ['Mon', 'Tue'] },
    }));
    expect([200, 201]).toContain(poll.status);
    const msgs = (await history(r)).messages;
    const pollMsg = msgs[msgs.length - 1];
    const res = await source(r, String(pollMsg.messageId));
    expect(res.status).toBe(200);
    const body = await res.json() as { text: string; forwardedFrom: string };
    expect(body.text).toBe('Best day?');
    expect(body.forwardedFrom).toBe('alice');
  });

  it('non-member, unknown, deleted and hidden-for-me never forward', async () => {
    const { r } = await room();
    await post(r, { messageId: 'src-msg-0000003', text: 'secret-ish' });
    expect((await source(r, 'src-msg-0000003', 'mallory')).status).toBe(403);
    expect((await source(r, 'no-such-msg-001')).status).toBe(404);
    // Hidden for me (delete-for-me) reads as absent for that user only.
    await r.fetch(req('/delete-for-me', { headers: { 'X-Username': 'bob' }, body: { messageId: 'src-msg-0000003' } }));
    expect((await source(r, 'src-msg-0000003', 'bob')).status).toBe(404);
    expect((await source(r, 'src-msg-0000003', 'alice')).status).toBe(200);
    // Deleted for everyone: gone for all.
    await r.fetch(req('/delete-message', { headers: { 'X-Username': 'alice' }, body: { messageId: 'src-msg-0000003' } }));
    expect((await source(r, 'src-msg-0000003', 'alice')).status).toBe(404);
  });

  it('wiring: worker verifies, client claims nothing', () => {
    const worker = readFileSync('worker/index.ts', 'utf8');
    expect(worker).toContain("url.pathname === '/api/forward'");
    expect(worker).toContain("'X-Forward-Verified': '1'");
    expect(worker).toContain("'https://do/forward-source'");
    const api = readFileSync('src/services/api.ts', 'utf8');
    expect(api).toContain('export async function forwardStoredMessage');
    expect(api).not.toContain('forwardedFrom }');
    const page = readFileSync('src/client/pages/ChatRoomPage.tsx', 'utf8');
    expect(page).toContain('forwardStoredMessage(roomCode, code, forwardMsg.id');
    expect(page).not.toContain('forwardedFrom: fwd.forwardedFrom');
  });

  it('version is 1.2.59 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.59'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.59"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.59');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.59'");
  });
});
