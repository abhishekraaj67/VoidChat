import { describe, it, expect } from 'vitest';
import { withServerInboxPreviews } from '../src/utils/inbox-preview.ts';

// Abhishek 2026-12-19: "Chat kholne k bad bhi unread tick aa raha h,
// bahut time baad update ho raha h" — a stale server seed must not
// resurrect a badge the user already cleared by opening the chat.
describe('unread badge clears fast (same latest message)', () => {
  const local = { 'personal:abhishek': { text: 'Hi', time: 1000, lastId: 'm1', unread: 0 } };

  it('local clear wins over stale server unread', () => {
    const out = withServerInboxPreviews(local, {
      'personal:abhishek': { text: 'Hi', time: 1000, lastId: 'm1', unread: 2 },
    });
    expect(out['personal:abhishek'].unread).toBe(0);
  });

  it('server clear (read on another device) wins over local badge', () => {
    const out = withServerInboxPreviews(
      { 'personal:abhishek': { text: 'Hi', time: 1000, lastId: 'm1', unread: 3 } },
      { 'personal:abhishek': { text: 'Hi', time: 1000, lastId: 'm1', unread: 0 } },
    );
    expect(out['personal:abhishek'].unread).toBe(0);
  });

  it('genuinely newer server message still brings its unread', () => {
    const out = withServerInboxPreviews(local, {
      'personal:abhishek': { text: 'New', time: 2000, lastId: 'm2', unread: 1 },
    });
    expect(out['personal:abhishek'].unread).toBe(1);
    expect(out['personal:abhishek'].text).toBe('New');
  });
});
