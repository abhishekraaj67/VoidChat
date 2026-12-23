import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { RoomDurableObject } from '../worker/room-do.ts';
import { fakeState, fakeWs, req } from './do-fake.ts';

// Multi-file bundle (Batch D item 2): many files, one message, one
// caption — mixed legacy inline + chunked upload refs.
const dataUrl = (mime: string, bytes: number[]) =>
  `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
const TXT = [...Buffer.from('bundle note text')];

async function roomWithBundle() {
  const { state, map } = fakeState();
  const room = new RoomDurableObject(state as never, {});
  await room.fetch(req('/init', {
    body: { roomCode: 'BUNDLE00001', mode: 'private', allowedUsers: ['alice', 'bob'] },
  }));
  const res = await room.fetch(req('/post', {
    headers: { 'X-Username': 'alice' },
    body: {
      messageId: 'bundle-msg-01', text: 'teeno file ek saath',
      attachments: [
        { name: 'photo.png', size: PNG.length, type: 'image/png', dataUrl: dataUrl('image/png', PNG) },
        { name: 'note.txt', size: TXT.length, type: 'text/plain', dataUrl: dataUrl('text/plain', TXT) },
        { name: 'photo2.png', size: PNG.length, type: 'image/png', dataUrl: dataUrl('image/png', PNG) },
      ],
    },
  }));
  return { room, map, res };
}

describe('v1.2.69 multi-file bundle', () => {
  it('posts 3 files as one message with one caption', async () => {
    const { room, res } = await roomWithBundle();
    expect(res.status).toBe(200);
    const hist = await room.fetch(req('/history', { headers: { 'X-Username': 'bob' } }));
    const body = await hist.json() as { messages: Array<Record<string, unknown>> };
    expect(body.messages).toHaveLength(1);
    const m = body.messages[0];
    expect(m.plainText).toBe('teeno file ek saath');
    const atts = m.attachments as Array<{ name: string; ref: string }>;
    expect(atts.map((a) => a.name)).toEqual(['photo.png', 'note.txt', 'photo2.png']);
    expect(new Set(atts.map((a) => a.ref)).size).toBe(3);
    expect((m.attachment as { name: string }).name).toBe('photo.png');
  });

  it('broadcast frame carries the whole bundle', async () => {
    const { state } = fakeState();
    const room = new RoomDurableObject(state as never, {});
    await room.fetch(req('/init', {
      body: { roomCode: 'BUNDLE00002', mode: 'private', allowedUsers: ['alice', 'bob'] },
    }));
    const bob = fakeWs();
    const sessions = (room as unknown as { sessions: Map<unknown, unknown> }).sessions;
    sessions.set(bob, {
      participant: { id: 'bob-1', displayName: 'bob', joinedAt: Date.now() },
      verifiedUsername: 'bob', canPost: true, ws: bob,
      rateLimiter: { check: () => true }, lastTypingBroadcast: 0,
      keyExchangeAt: [], receiptAt: [], lastTypingStopBroadcast: 0, lastSeenAt: Date.now(),
    });
    await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: {
        messageId: 'bundle-msg-02', text: 'caption',
        attachments: [
          { name: 'a.png', size: PNG.length, type: 'image/png', dataUrl: dataUrl('image/png', PNG) },
          { name: 'b.txt', size: TXT.length, type: 'text/plain', dataUrl: dataUrl('text/plain', TXT) },
        ],
      },
    }));
    const frame = bob.sent.map((f) => JSON.parse(f) as Record<string, unknown>)
      .find((f) => f.type === 'stored-message');
    expect(frame).toBeTruthy();
    expect((frame?.attachments as unknown[]).length).toBe(2);
    expect(frame?.text).toBe('caption');
  });

  it('rejects more than 10 files and duplicate upload refs', async () => {
    const { room } = await roomWithBundle();
    const many = Array.from({ length: 11 }, (_, i) => ({
      name: `f${i}.txt`, size: TXT.length, type: 'text/plain', dataUrl: dataUrl('text/plain', TXT),
    }));
    const res = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'bundle-msg-03', text: '', attachments: many },
    }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    const dup = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: {
        messageId: 'bundle-msg-04', text: '',
        attachments: [{ uploadId: 'same-upload-1' }, { uploadId: 'same-upload-1' }],
      },
    }));
    expect(dup.status).toBeGreaterThanOrEqual(400);
  });

  it('deleting the bundle message removes every file chunk', async () => {
    const { room, map } = await roomWithBundle();
    expect([...map.keys()].filter((k) => k.startsWith('att:')).length).toBeGreaterThanOrEqual(3);
    const del = await room.fetch(req('/delete-message', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'bundle-msg-01' },
    }));
    expect(del.status).toBe(200);
    expect([...map.keys()].filter((k) => k.startsWith('att:'))).toHaveLength(0);
  });

  it('client wiring: multi-select staging, one caption, bundle render', () => {
    const input = readFileSync('src/client/components/MessageInput.tsx', 'utf8');
    expect(input).toContain('multiple={storedChat}');
    expect(input).toContain('one message, caption applies to all');
    expect(input).toContain('extraFiles: stagedFiles.slice(1)');
    const hook = readFileSync('src/hooks/useRoomSocket.ts', 'utf8');
    expect(hook).toContain('preparePostAttachments');
    expect(hook).toContain('pendingAttachments');
    const area = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(area).toContain('Bundle: remaining files, same message + caption');
  });
});
