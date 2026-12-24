import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { hasTypedPollMarker } from '../src/utils/message-text.ts';

// v1.2.50 fresh-sweep batch:
// 1. [[SILENT]][[POLL:id]] bypassed every anchored poll-marker guard
//    (renderer strips silent first) and spoofed a live PollCard.
// 2. History reading yanked to bottom on peer-typing toggle when the
//    last message was own (v1.2.50 pin re-armed on every effect run).
const read = (p: string) => readFileSync(p, 'utf8');
async function room() {
  const { state } = fakeState();
  const r = new RoomDurableObject(state as never, {});
  await r.fetch(req('/init', { body: { roomCode: 'P0123456789B', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));
  return r;
}
describe('v1.2.50 silent-poll spoof + history scroll yank', () => {
  it('hasTypedPollMarker sees through one silent prefix only', () => {
    expect(hasTypedPollMarker('[[POLL:x]]')).toBe(true);
    expect(hasTypedPollMarker('[[SILENT]][[POLL:x]]')).toBe(true);
    expect(hasTypedPollMarker('[[SILENT]]hello')).toBe(false);
    expect(hasTypedPollMarker('see [[POLL:x]] mid-text')).toBe(false);
    expect(hasTypedPollMarker('[[SILENT]][[SILENT]][[POLL:x]]')).toBe(false);
  });
  it('silent+poll post/edit/schedule rejected; silent text allowed', async () => {
    const r = await room();
    const post = (id: string, text: string) => r.fetch(req('/post', { headers: { 'X-Username': 'alice' }, body: { messageId: id, text } }));
    expect((await post('spoof-silent-01', '[[SILENT]][[POLL:fake123]] Vote')).status).toBe(400);
    expect((await post('silent-ok-00001', '[[SILENT]]quiet hello')).status).toBe(200);
    expect((await r.fetch(req('/edit-message', { headers: { 'X-Username': 'alice' }, body: { messageId: 'silent-ok-00001', text: '[[SILENT]][[POLL:fake123]]' } }))).status).toBe(400);
    expect((await r.fetch(req('/schedule', { headers: { 'X-Username': 'alice' }, body: { id: 'sched-silent-01', text: '[[SILENT]][[POLL:fake123]]', at: Date.now() + 60000 } }))).status).toBe(400);
    const src = read('worker/room-do.ts');
    expect(src.match(/hasTypedPollMarker/g)?.length).toBeGreaterThanOrEqual(6);
    expect(src).not.toContain('/^\\[\\[POLL:/.test');
  });
  it('only a NEW own message re-pins; typing toggle cannot yank', () => {
    const src = read('src/client/components/ChatArea.tsx');
    expect(src).toContain('prevLastIdRef');
    expect(src).toContain('const isNewOwn = Boolean(lastIsOwn && lastId !== prevLastIdRef.current);');
    expect(src).not.toContain('if (lastIsOwn) pinToBottomRef.current = true;');
    // prev id updates before the search early-return
    expect(src.indexOf('prevLastIdRef.current = lastId;')).toBeLessThan(src.indexOf('if (searchQuery) return;'));
  });
  it('version is 1.2.89 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.89'");
    expect(read('package.json')).toContain('"version": "1.2.89"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.89');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.89'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.89"');
  });
});
