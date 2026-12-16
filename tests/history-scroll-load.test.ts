import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { getRoomHistory } from '../src/services/api.ts';

/** History scroll-load client: paged fetch (limit/before), cursor from
 *  the server response, scroll-top trigger with position preserve, and
 *  the two guards that keep it from misfiring (notification spam from
 *  prepended old pages, timeline cap slicing prepends back off). */
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

afterEach(() => vi.restoreAllMocks());

describe('getRoomHistory pagination', () => {
  it('builds limit/before query and parses hasMore/nextCursor', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      urls.push(String(input));
      return new Response(JSON.stringify({
        messages: [{ messageId: 'm1', senderId: 'alice', senderName: 'alice', plainText: 'hi', timestamp: 1000 }],
        hasMore: true,
        nextCursor: 'alice:bob:m1',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const page = await getRoomHistory('ROOM1234', { limit: 50, before: 'alice:bob:m0' });
    expect(urls[0]).toContain('/api/rooms/ROOM1234/history?limit=50&before=alice%3Abob%3Am0');
    expect(page.messages).toHaveLength(1);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe('alice:bob:m1');
  });

  it('no params = plain history URL, missing cursor fields default safely', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    });
    const page = await getRoomHistory('ROOM1234');
    expect(urls[0]).toContain('/api/rooms/ROOM1234/history');
    expect(urls[0]).not.toContain('?');
    expect(page).toEqual({ messages: [], hasMore: false, nextCursor: null });
  });
});

describe('scroll-load wiring guards', () => {
  it('hook: page size, cursor ref, cap headroom, room-switch guard', () => {
    const hook = read('src/hooks/useRoomSocket.ts');
    expect(hook).toContain('HISTORY_PAGE_SIZE = 50');
    expect(hook).toContain('MAX_TIMELINE_ITEMS = 1200');
    expect(hook).toContain('historyCursorRef');
    expect(hook).toContain('loadOlderHistory');
    // A load resolving after a chat switch must not leak into the new room.
    expect(hook).toContain('roomCodeRef.current !== code');
  });

  it('chat area: top trigger + scroll position preserve + loading row', () => {
    const area = read('src/client/components/ChatArea.tsx');
    expect(area).toContain('el.scrollTop < 120');
    expect(area).toContain('prevTop + (node.scrollHeight - prevHeight)');
    expect(area).toContain('Loading older messages');
  });

  it('prepended old pages never fire incoming notifications', () => {
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('historySeededAtRef');
    expect(page).toContain('isOldHistory');
  });
});
