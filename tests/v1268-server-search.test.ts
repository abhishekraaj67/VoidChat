import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { RoomDurableObject } from '../worker/room-do.ts';
import { fakeState, req } from './do-fake.ts';

// Server-side full-history + attachment search (Batch D item 4),
// spoiler-safe: hidden words neither match nor leak in snippets.
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
async function setup() {
  const room = new RoomDurableObject(fakeState().state as never, {});
  await room.fetch(req('/init', {
    body: { roomCode: 'SEARCH00001', mode: 'private', allowedUsers: ['alice', 'bob'] },
  }));
  const post = (user: string, body: Record<string, unknown>) =>
    room.fetch(req('/post', { headers: { 'X-Username': user }, body }));
  await post('alice', { messageId: 'search-msg-01', text: 'kal mandi me gehu ka bhav kya tha' });
  await post('bob', { messageId: 'search-msg-02', text: 'secret plan ||gehu wala raaz|| kal bataunga' });
  await post('alice', {
    messageId: 'search-msg-03', text: 'photo bhej di',
    attachments: [
      { name: 'gehu-field.png', size: PNG.length, type: 'image/png', dataUrl: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}` },
      { name: 'bill.pdf', size: 4, type: 'application/pdf', dataUrl: `data:application/pdf;base64,${Buffer.from([0x25, 0x50, 0x44, 0x46]).toString('base64')}` },
    ],
  });
  await post('bob', { messageId: 'search-msg-04', text: 'gehu delete hoga' });
  await room.fetch(req('/delete-message', { headers: { 'X-Username': 'bob' }, body: { messageId: 'search-msg-04' } }));
  return room;
}
const search = async (room: RoomDurableObject, user: string, q: string) => {
  const res = await room.fetch(req(`/search?q=${encodeURIComponent(q)}`, { headers: { 'X-Username': user } }));
  return { status: res.status, body: await res.json() as { results?: Array<Record<string, unknown>>; total?: number; error?: string } };
};

describe('v1.2.69 server search', () => {
  it('matches text across full history, newest first', async () => {
    const room = await setup();
    const { status, body } = await search(room, 'alice', 'mandi');
    expect(status).toBe(200);
    expect(body.results?.map((r) => r.messageId)).toEqual(['search-msg-01']);
    expect(String(body.results?.[0].snippet)).toContain('mandi');
  });
  it('spoiler content never matches and never leaks in snippet', async () => {
    const room = await setup();
    const hidden = await search(room, 'alice', 'raaz');
    expect(hidden.body.total).toBe(0);
    const visible = await search(room, 'alice', 'secret plan');
    expect(visible.body.total).toBe(1);
    expect(String(visible.body.results?.[0].snippet)).not.toContain('raaz');
    expect(String(visible.body.results?.[0].snippet)).not.toContain('gehu wala');
  });
  it('attachment names match, bundle-aware', async () => {
    const room = await setup();
    const { body } = await search(room, 'bob', 'gehu-field');
    expect(body.results?.map((r) => r.messageId)).toEqual(['search-msg-03']);
    expect(body.results?.[0].attachmentNames).toEqual(['gehu-field.png', 'bill.pdf']);
  });
  it('deleted messages do not match; non-members are refused', async () => {
    const room = await setup();
    const { body } = await search(room, 'alice', 'gehu');
    expect(body.results?.map((r) => r.messageId)).not.toContain('search-msg-04');
    const outsider = await search(room, 'carol', 'gehu');
    expect(outsider.status).toBe(403);
  });
  it('encrypted rooms refuse server search honestly', async () => {
    const room = new RoomDurableObject(fakeState().state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'SEARCHENC01', mode: 'private' } }));
    const res = await room.fetch(req('/search?q=hello', { headers: { 'X-Username': 'alice' } }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('on your device');
  });
  it('client wiring: debounced server search, honest labels', () => {
    const page = readFileSync('src/client/pages/ChatRoomPage.tsx', 'utf8');
    expect(page).toContain('searchRoomMessages(roomCode, q)');
    expect(page).toContain('Searching full history');
    expect(page).toContain('Encrypted room: search runs only on this device');
    const bar = readFileSync('src/client/components/SearchBar.tsx', 'utf8');
    expect(bar).toContain("'FULL HISTORY' : 'LOCAL ONLY'");
  });
});
