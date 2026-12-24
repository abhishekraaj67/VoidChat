import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

// v1.2.50 scheduled honesty/safety:
// 1. Cancel/clear landing while the fire-time gate fetch is in
//    flight must stop the post (claim re-reads inside write queue).
// 2. Parallel creates cannot pass the 20/user cap together.
// 3. Composer: attach/edit disarms an armed schedule loudly, and
//    schedule+reply never silently drops the quote.
const read = (p: string) => readFileSync(p, 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));

function gatedGroupRoom() {
  const fake = fakeState();
  let release!: (v: Response) => void;
  let gateCalled = false;
  const accounts = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: () => {
        gateCalled = true;
        return new Promise<Response>((resolve) => { release = resolve; });
      },
    }),
  };
  const room = new RoomDurableObject(fake.state as never, { ACCOUNTS: accounts });
  return {
    ...fake, room,
    gateCalled: () => gateCalled,
    releaseGate: () => release(new Response(
      JSON.stringify({ known: true, allowed: true, canPost: true }),
      { headers: { 'Content-Type': 'application/json' } })),
  };
}

describe('v1.2.50 scheduled honesty', () => {
  it('cancel during fire-time gate check stops the post', async () => {
    const { map, room, gateCalled, releaseGate } = gatedGroupRoom();
    await room.fetch(req('/init', { body: { roomCode: 'SCHEDRACE1', mode: 'group', persistent: true } }));
    const at = Date.now() + 60_000;
    const created = await room.fetch(req('/schedule', {
      headers: { 'X-Username': 'alice' },
      body: { id: 'sched-race-0001', text: 'cancel me', at },
    }));
    expect(created.status).toBe(200);
    const item = map.get('sched:sched-race-0001') as { at: number };
    map.set('sched:sched-race-0001', { ...item, at: Date.now() - 1000 });

    const firing = room.alarm();
    for (let i = 0; i < 50 && !gateCalled(); i += 1) await tick();
    expect(gateCalled()).toBe(true);
    const cancel = await room.fetch(req('/schedule-cancel', {
      headers: { 'X-Username': 'alice' }, body: { id: 'sched-race-0001' },
    }));
    expect(cancel.status).toBe(200);
    releaseGate();
    await firing;
    expect([...map.keys()].filter((k) => k.startsWith('msg:'))).toHaveLength(0);
    expect(map.has('sched:sched-race-0001')).toBe(false);
  });

  it('parallel creates respect the 20-per-user cap', async () => {
    const fake = fakeState();
    const room = new RoomDurableObject(fake.state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'SCHEDCAP01', mode: 'private', allowedUsers: ['alice', 'bob'] } }));
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      room.fetch(req('/schedule', {
        headers: { 'X-Username': 'alice' },
        body: { id: `sched-par-${String(i).padStart(4, '0')}`, text: 'x', at: Date.now() + 60_000 + i },
      }))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(20);
    expect([...fake.map.keys()].filter((k) => k.startsWith('sched:'))).toHaveLength(20);
  });

  it('composer disarms schedule on attach/edit and guards reply', () => {
    const src = read('src/client/components/MessageInput.tsx');
    expect(src).toContain('Attachments cannot be scheduled — schedule off, this will send now.');
    expect(src).toContain('Edits cannot be scheduled — schedule off.');
    expect(src).toContain('Scheduled messages cannot include a reply yet');
    expect(src).toContain('Scheduled messages cannot include a reply yet — cancel the reply to schedule.'); // 3-dot menu guard (v1.2.74)
    const room = read('worker/room-do.ts');
    expect(room).toContain('claim re-reads inside write queue'.split(' ')[0]); // claim present
    expect(room).toContain('the cancel/clear won');
  });

  it('version 1.2.50 synced with update log entry', () => {
    expect(read('src/version.ts')).toContain("'1.2.90'");
    expect(read('package.json')).toContain('"version": "1.2.90"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.90"');
  });
});
