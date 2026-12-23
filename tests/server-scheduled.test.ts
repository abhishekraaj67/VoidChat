import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// Server-scheduled messages (v1.2.37): stored chats hold the item in
// the room DO and the DO alarm posts it, app open or not.
async function personalRoom() {
  const fake = fakeState();
  const room = new RoomDurableObject(fake.state as never, {});
  await room.fetch(req('/init', { body: { roomCode: 'SCHEDROOM1', mode: 'private', allowedUsers: ['alice', 'bob'] } }));
  return { ...fake, room };
}
const sched = (room: RoomDurableObject, user: string, body: unknown) =>
  room.fetch(req('/schedule', { headers: { 'X-Username': user }, body }));

describe('server-scheduled messages', () => {
  it('creates, lists own only, alarm fires into history and clears', async () => {
    const { state, map, room } = await personalRoom();
    const at = Date.now() + 60_000;
    const res = await sched(room, 'alice', { id: 'sched-aaaa-0001', text: 'kal milte hain', at });
    expect(res.status).toBe(200);
    expect(await state.storage.getAlarm()).toBe(at);

    const mine = await (await room.fetch(req('/scheduled', { method: 'GET', headers: { 'X-Username': 'alice' } }))).json() as { scheduled: unknown[] };
    expect(mine.scheduled).toHaveLength(1);
    const theirs = await (await room.fetch(req('/scheduled', { method: 'GET', headers: { 'X-Username': 'bob' } }))).json() as { scheduled: unknown[] };
    expect(theirs.scheduled).toHaveLength(0);

    // Time arrives: alarm posts it like a normal stored message.
    const item = map.get('sched:sched-aaaa-0001') as { at: number };
    map.set('sched:sched-aaaa-0001', { ...item, at: Date.now() - 1000 });
    await room.alarm();
    const msgs = [...map.entries()].filter(([k]) => k.startsWith('msg:')).map(([, v]) => v as { plainText?: string; senderName?: string });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].plainText).toBe('kal milte hain');
    expect(msgs[0].senderName).toBe('alice');
    expect(map.has('sched:sched-aaaa-0001')).toBe(false);
    expect(await state.storage.getAlarm()).toBeNull();
  });

  it('duplicate create is idempotent; other owner cannot reuse or cancel', async () => {
    const { map, room } = await personalRoom();
    const at = Date.now() + 60_000;
    await sched(room, 'alice', { id: 'sched-bbbb-0001', text: 'hi', at });
    const dupe = await sched(room, 'alice', { id: 'sched-bbbb-0001', text: 'hi', at });
    expect(((await dupe.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    expect([...map.keys()].filter((k) => k.startsWith('sched:'))).toHaveLength(1);
    expect((await sched(room, 'bob', { id: 'sched-bbbb-0001', text: 'x', at })).status).toBe(400);
    const cancel = await room.fetch(req('/schedule-cancel', { headers: { 'X-Username': 'bob' }, body: { id: 'sched-bbbb-0001' } }));
    expect(cancel.status).toBe(404);
    const own = await room.fetch(req('/schedule-cancel', { headers: { 'X-Username': 'alice' }, body: { id: 'sched-bbbb-0001' } }));
    expect(own.status).toBe(200);
    expect(map.has('sched:sched-bbbb-0001')).toBe(false);
  });

  it('rejects past time, far future, markers, non-member; caps at 20', async () => {
    const { room } = await personalRoom();
    expect((await sched(room, 'alice', { id: 'sched-cccc-0001', text: 'x', at: Date.now() - 1000 })).status).toBe(400);
    expect((await sched(room, 'alice', { id: 'sched-cccc-0002', text: 'x', at: Date.now() + 40 * 86400_000 })).status).toBe(400);
    expect((await sched(room, 'alice', { id: 'sched-cccc-0003', text: '[[POLL:abc]]', at: Date.now() + 60_000 })).status).toBe(400);
    expect((await sched(room, 'mallory', { id: 'sched-cccc-0004', text: 'x', at: Date.now() + 60_000 })).status).toBe(403);
    for (let i = 0; i < 20; i += 1) {
      expect((await sched(room, 'alice', { id: `sched-cap-${String(i).padStart(4, '0')}`, text: 'x', at: Date.now() + 60_000 + i })).status).toBe(200);
    }
    expect((await sched(room, 'alice', { id: 'sched-cap-0021', text: 'x', at: Date.now() + 60_000 })).status).toBe(429);
  });

  it('ephemeral ad-hoc room refuses server scheduling (client queue stays)', async () => {
    const fake = fakeState();
    const eph = new RoomDurableObject(fake.state as never, {});
    await eph.fetch(req('/init', { body: { roomCode: 'EPHEMROOM1', mode: 'group' } }));
    const res = await sched(eph, 'alice', { id: 'sched-dddd-0001', text: 'x', at: Date.now() + 60_000 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code?: string }).code).toBe('not-stored');
  });

  it('member removed after scheduling cannot post at fire time', async () => {
    const fake = fakeState();
    const accounts = {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async () => new Response(JSON.stringify({ known: true, allowed: false, canPost: false }), { headers: { 'Content-Type': 'application/json' } }),
      }),
    };
    const room = new RoomDurableObject(fake.state as never, { ACCOUNTS: accounts });
    await room.fetch(req('/init', { body: { roomCode: 'GROUPROOM1', mode: 'group', persistent: true } }));
    expect((await sched(room, 'alice', { id: 'sched-eeee-0001', text: 'spam', at: Date.now() + 60_000 })).status).toBe(200);
    const item = fake.map.get('sched:sched-eeee-0001') as { at: number };
    fake.map.set('sched:sched-eeee-0001', { ...item, at: Date.now() - 1000 });
    await room.alarm();
    expect([...fake.map.keys()].filter((k) => k.startsWith('msg:'))).toHaveLength(0);
    expect(fake.map.has('sched:sched-eeee-0001')).toBe(false);
  });

  it('clear-history wipes pending scheduled items', async () => {
    const { map, room } = await personalRoom();
    await sched(room, 'alice', { id: 'sched-ffff-0001', text: 'x', at: Date.now() + 60_000 });
    expect(map.has('sched:sched-ffff-0001')).toBe(true);
    const res = await room.fetch(req('/clear-history', { headers: { 'X-Username': 'alice' }, body: {} }));
    expect(res.status).toBe(200);
    expect(map.has('sched:sched-ffff-0001')).toBe(false);
  });

  it('version is 1.2.72 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.72'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.72"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.72');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.72'");
  });
});
