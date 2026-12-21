import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import {
  buildForward, displayParts, hasTypedForwardMarker,
  normalizeForwardedFrom, sanitizeForwardedFrom,
} from '../src/utils/message-text.ts';
import { sanitizeInnerPayload } from '../src/hooks/payload-sanitize.ts';
import { previewTextFor } from '../src/utils/inbox-preview.ts';

// FWD structured-fields migration: new forwards carry a forwardedFrom
// field; a typed [[FWD:name]] prefix can no longer spoof the label;
// legacy stored messages (prefix in text, no field) still render.

async function room() {
  const { state, map } = fakeState();
  const r = new RoomDurableObject(state as never, {});
  await r.fetch(req('/init', { body: { roomCode: 'P0123456789A', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));
  return { r, map };
}
async function history(r: RoomDurableObject, user = 'bob') {
  const res = await r.fetch(req('/history', { method: 'GET', headers: { 'X-Username': user } }));
  return (await res.json()) as { messages: Array<Record<string, unknown>> };
}
// v1.2.45: a forwardedFrom claim is accepted only on the worker's
// verified path; this helper simulates that internal header.
const post = (r: RoomDurableObject, body: Record<string, unknown>, user = 'alice') =>
  r.fetch(req('/post', { headers: { 'X-Username': user, 'X-Forward-Verified': '1' }, body }));

describe('fwd structured: message-text', () => {
  it('displayParts: structured label only from field, typed marker literal', () => {
    expect(displayParts('hello', 'Alice')).toEqual({ silent: false, forwardedFrom: 'Alice', body: 'hello' });
    expect(displayParts('[[FWD:Alice]] hello', null))
      .toEqual({ silent: false, forwardedFrom: null, body: '[[FWD:Alice]] hello' });
    expect(displayParts('[[SILENT]]hello', 'Alice'))
      .toEqual({ silent: true, forwardedFrom: 'Alice', body: 'hello' });
    // Silent + typed marker on a new-era message: silent strips, marker stays literal.
    expect(displayParts('[[SILENT]][[FWD:Alice]] hello', null))
      .toEqual({ silent: true, forwardedFrom: null, body: '[[FWD:Alice]] hello' });
  });
  it('displayParts: legacy (undefined) still parses prefix, both orders', () => {
    expect(displayParts('[[FWD:Alice]] hello', undefined).forwardedFrom).toBe('Alice');
    expect(displayParts('[[SILENT]][[FWD:Alice]] hello', undefined))
      .toEqual({ silent: true, forwardedFrom: 'Alice', body: 'hello' });
    expect(displayParts('[[FWD:Alice]] [[SILENT]]hello', undefined))
      .toEqual({ silent: true, forwardedFrom: 'Alice', body: 'hello' });
    expect(displayParts('plain', undefined).forwardedFrom).toBeNull();
  });
  it('buildForward: structured, re-forward keeps origin, poll forwards question', () => {
    expect(buildForward('Bob', 'hi')).toEqual({ forwardedFrom: 'Bob', body: 'hi' });
    expect(buildForward('Bob', 'hi', 'Alice')).toEqual({ forwardedFrom: 'Alice', body: 'hi' });
    expect(buildForward('Bob', '[[FWD:Alice]] hi')).toEqual({ forwardedFrom: 'Alice', body: 'hi' });
    expect(buildForward('Bob', '[[SILENT]]hi', 'Alice')).toEqual({ forwardedFrom: 'Alice', body: 'hi' });
    expect(buildForward('Bob', '[[POLL:abc123]] Best day?'))
      .toEqual({ forwardedFrom: 'Bob', body: 'Best day?' });
    expect(buildForward('Bob', 'x'.repeat(2001))).toBeNull();
    expect(buildForward('Bob', '   ')).toBeNull();
    expect(buildForward('', 'hi')).toBeNull();
  });
  it('sanitize/normalize tri-state', () => {
    expect(sanitizeForwardedFrom('  Alice  ')).toBe('Alice');
    expect(sanitizeForwardedFrom('Al\nice')).toBe('Alice');
    expect(sanitizeForwardedFrom('')).toBeNull();
    expect(sanitizeForwardedFrom('x'.repeat(61))).toBeNull();
    expect(sanitizeForwardedFrom(42)).toBeNull();
    expect(normalizeForwardedFrom(null)).toBeNull();
    expect(normalizeForwardedFrom(undefined)).toBeUndefined();
    expect(normalizeForwardedFrom('Alice')).toBe('Alice');
    expect(normalizeForwardedFrom({ evil: 1 })).toBeUndefined();
  });
  it('hasTypedForwardMarker: anchored, silent-aware, mid-text allowed', () => {
    expect(hasTypedForwardMarker('[[FWD:Alice]] hi')).toBe(true);
    expect(hasTypedForwardMarker('[[SILENT]][[FWD:Alice]] hi')).toBe(true);
    expect(hasTypedForwardMarker('see [[FWD:Alice]] mid-text')).toBe(false);
    expect(hasTypedForwardMarker('[[SILENT]] hi')).toBe(false);
    expect(hasTypedForwardMarker('[[fwd:Alice]] hi')).toBe(false);
  });
  it('inbox preview: structured body clean, typed marker stays literal', () => {
    const me = { id: 'me', name: 'me' };
    const base = { id: 'm1', senderId: 'bob', senderName: 'bob', timestamp: 1 };
    expect(previewTextFor({ ...base, text: 'hello', forwardedFrom: 'Alice' }, me, true)).toBe('bob: hello');
    expect(previewTextFor({ ...base, text: '[[FWD:Alice]] hello', forwardedFrom: null }, me, true))
      .toBe('bob: [[FWD:Alice]] hello');
    expect(previewTextFor({ ...base, text: '[[FWD:Alice]] hello' }, me, true)).toBe('bob: hello');
  });
  it('history_sync sanitize keeps tri-state, drops garbage to legacy', () => {
    const payload = sanitizeInnerPayload({
      version: 2, kind: 'history_sync', messages: [
        { messageId: 'm-00000001', senderId: 'bob-1', senderName: 'bob', text: 'hi', timestamp: Date.now(), forwardedFrom: 'Alice' },
        { messageId: 'm-00000002', senderId: 'bob-1', senderName: 'bob', text: '[[FWD:Alice]] hi', timestamp: Date.now(), forwardedFrom: null },
        { messageId: 'm-00000003', senderId: 'bob-1', senderName: 'bob', text: 'hi', timestamp: Date.now(), forwardedFrom: 'x'.repeat(100) },
      ],
    }, 'bob-1');
    if (!payload || payload.kind !== 'history_sync') throw new Error('expected history_sync');
    expect(payload.messages.map((m) => m.forwardedFrom)).toEqual(['Alice', null, undefined]);
  });
});

describe('fwd structured: room DO', () => {
  it('structured forward stored as field + clean body; normal post stamps null', async () => {
    const { r } = await room();
    expect((await post(r, { messageId: 'fwd-msg-0000001', text: 'forwarded text', forwardedFrom: 'Alice' })).status).toBe(200);
    expect((await post(r, { messageId: 'plain-msg-00001', text: 'hello' })).status).toBe(200);
    const msgs = (await history(r)).messages;
    const fwd = msgs.find((m) => m.messageId === 'fwd-msg-0000001');
    const plain = msgs.find((m) => m.messageId === 'plain-msg-00001');
    expect(fwd?.forwardedFrom).toBe('Alice');
    expect(fwd?.plainText).toBe('forwarded text');
    expect(plain?.forwardedFrom).toBeNull();
  });
  it('typed [[FWD: post rejected (plain and silent-prefixed), nothing stored', async () => {
    const { r } = await room();
    expect((await post(r, { messageId: 'spoof-msg-00001', text: '[[FWD:Alice]] hi' })).status).toBe(400);
    expect((await post(r, { messageId: 'spoof-msg-00002', text: '[[SILENT]][[FWD:Alice]] hi' })).status).toBe(400);
    // Even alongside a structured claim, double encoding is rejected.
    expect((await post(r, { messageId: 'spoof-msg-00003', text: '[[FWD:Alice]] hi', forwardedFrom: 'Alice' })).status).toBe(400);
    expect((await history(r)).messages).toHaveLength(0);
  });
  it('invalid forwardedFrom rejected, not silently stored', async () => {
    const { r } = await room();
    expect((await post(r, { messageId: 'bad-msg-0000001', text: 'hi', forwardedFrom: 'x'.repeat(61) })).status).toBe(400);
    expect((await post(r, { messageId: 'bad-msg-0000002', text: 'hi', forwardedFrom: 42 })).status).toBe(400);
    expect((await post(r, { messageId: 'bad-msg-0000003', text: 'hi', forwardedFrom: '   ' })).status).toBe(400);
    expect((await history(r)).messages).toHaveLength(0);
  });
  it('edit into typed marker rejected; structured label survives edit', async () => {
    const { r } = await room();
    await post(r, { messageId: 'fwd-msg-0000001', text: 'original', forwardedFrom: 'Alice' });
    const bad = await r.fetch(req('/edit-message', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'fwd-msg-0000001', text: '[[FWD:Bob]] changed' },
    }));
    expect(bad.status).toBe(400);
    const ok = await r.fetch(req('/edit-message', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'fwd-msg-0000001', text: 'changed' },
    }));
    expect(ok.status).toBe(200);
    const m = (await history(r)).messages[0];
    expect(m.plainText).toBe('changed');
    expect(m.forwardedFrom).toBe('Alice');
  });
  it('legacy entry migrates origin to field on edit', async () => {
    const { r, map } = await room();
    await post(r, { messageId: 'legacy-msg-0001', text: 'placeholder' });
    // Simulate a pre-migration stored entry: prefix in text, no field.
    for (const [k, v] of map.entries()) {
      const e = v as Record<string, unknown>;
      if (e && e.messageId === 'legacy-msg-0001') {
        e.plainText = '[[FWD:Alice]] old forwarded';
        delete e.forwardedFrom;
        map.set(k, e);
      }
    }
    const res = await r.fetch(req('/edit-message', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'legacy-msg-0001', text: 'old forwarded (edited)' },
    }));
    expect(res.status).toBe(200);
    const m = (await history(r)).messages.find((x) => x.messageId === 'legacy-msg-0001');
    expect(m?.plainText).toBe('old forwarded (edited)');
    expect(m?.forwardedFrom).toBe('Alice');
  });
  it('delete clears the field', async () => {
    const { r } = await room();
    await post(r, { messageId: 'fwd-msg-0000001', text: 'original', forwardedFrom: 'Alice' });
    await r.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' }, body: { messageId: 'fwd-msg-0000001' },
    }));
    const m = (await history(r)).messages[0];
    expect(m.deleted).toBe(true);
    expect(m.forwardedFrom).toBeNull();
  });
  it('client wiring: label from field, encrypted path never labels', () => {
    const chat = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(chat).toContain('displayParts(text, msg.forwardedFrom)');
    const hook = readFileSync('src/hooks/useRoomSocket.ts', 'utf8');
    expect(hook).toContain('forwardedFrom: null,');
    expect(hook).toContain('forwardedFrom: frame.forwardedFrom');
    expect(hook).toContain('forwardedFrom: m.forwardedFrom');
    const page = readFileSync('src/client/pages/ChatRoomPage.tsx', 'utf8');
    expect(page).toContain('forwardStoredMessage(roomCode, code, forwardMsg.id');
  });
});
