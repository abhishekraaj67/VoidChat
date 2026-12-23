import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { firstVisibleUrl, maskSpoilers, replySnippet, searchableText } from '../src/utils/message-text.ts';
import { previewTextFor } from '../src/utils/inbox-preview.ts';

// v1.2.57: search matched invisible wire markers + hidden spoiler text
// (highlight then revealed it); spoiler content leaked in chat-list
// preview, pinned bar, reply quote and the link card.
describe('v1.2.57 search + spoiler leaks', () => {
  it('searchableText is visible body only, no wire markers or spoiler', () => {
    expect(searchableText('[[SILENT]]kal meeting', null)).toBe('kal meeting');
    expect(searchableText('[[POLL:abc123]] Best chai?', null)).toBe('Best chai?');
    expect(searchableText('[[STICKER]]🔥', null)).toBe('🔥');
    expect(searchableText('hello ||secret plan|| world', null)).not.toContain('secret');
    expect(searchableText('**bold** and `code ||not spoiler||`', null)).toBe('bold and code ||not spoiler||');
    expect(searchableText('[[FWD:eve]] purana', undefined)).toContain('purana');
    expect(searchableText('hi', 'Eve')).toContain('Eve');
  });
  it('maskSpoilers hides content, keeps code literal', () => {
    expect(maskSpoilers('a ||secret|| b')).toBe('a Spoiler b');
    expect(maskSpoilers('`||literal||`')).toBe('`||literal||`');
    expect(replySnippet('||secret|| hi', null)).toBe('Spoiler hi');
  });
  it('preview masks spoiler and shows sticker emoji, not marker', () => {
    const me = { id: 'me', name: 'me' };
    expect(previewTextFor({ id: 'm1', timestamp: 1, senderId: 'x', senderName: 'bob', text: '||secret||' }, me, false)).not.toContain('secret');
    expect(previewTextFor({ id: 'm1', timestamp: 1, senderId: 'x', senderName: 'bob', text: '[[STICKER]]🔥' }, me, false)).toContain('🔥');
    expect(previewTextFor({ id: 'm1', timestamp: 1, senderId: 'x', senderName: 'bob', text: '[[STICKER]]🔥' }, me, false)).not.toContain('STICKER');
  });
  it('link card URL ignores spoiler/code/poll, trims punctuation', () => {
    expect(firstVisibleUrl('||https://secret.example/x||', null)).toBeNull();
    expect(firstVisibleUrl('`https://code.example`', null)).toBeNull();
    expect(firstVisibleUrl('[[POLL:abc]] https://poll.example', null)).toBeNull();
    expect(firstVisibleUrl('[[SILENT]]dekho https://example.com/page.', null)).toBe('https://example.com/page');
    expect(firstVisibleUrl('||hidden|| https://example.com/a_(b)', null)).toBe('https://example.com/a_(b)');
    expect(firstVisibleUrl('no link', null)).toBeNull();
  });
  it('hidden spoiler renders plain text, search uses searchableText', () => {
    const fmt = readFileSync('src/utils/textFormatter.tsx', 'utf8');
    expect(fmt).toContain('aria-hidden="true">{hidden}');
    const page = readFileSync('src/client/pages/ChatRoomPage.tsx', 'utf8');
    expect(page).toContain('searchableText(item.text');
    const area = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(area).toContain('firstVisibleUrl(msg.text');
  });
});
