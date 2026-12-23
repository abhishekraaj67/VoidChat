import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  starterState, sanitizeStickerState, validateStickerFile, toggleFavorite,
  pushRecent, addStickerToPack, removeStickerFromPack, createPack,
  isStickerImageBody, STICKER_IMG_MARKER, MAX_STICKER_BYTES, type Sticker,
} from '../src/utils/stickers.ts';
import { previewTextFor } from '../src/utils/inbox-preview.ts';
import { replySnippet, searchableText } from '../src/utils/message-text.ts';

// v1.2.74 (Abhishek, 23 Dec 2026): Telegram-style stickers — pill
// tabs, favorites/recents strip, own packs from uploaded PNG/WEBP,
// big no-bubble rendering, long-press favorite/save.
const read = (f: string) => readFileSync(f, 'utf8');
const img = (id: string): Sticker => ({
  id, kind: 'image', name: `${id}.png`, type: 'image/png', size: 1000,
  dataUrl: `data:image/png;base64,iVBORw0KGgo${id}=`,
});

describe('sticker packs (own uploads, no bundled third-party packs)', () => {
  it('starter pack is plain emoji only', () => {
    const s = starterState();
    expect(s.packs).toHaveLength(1);
    expect(s.packs[0].stickers.every((x) => x.kind === 'emoji')).toBe(true);
  });

  it('file validation: PNG/WEBP only, size cap with clear error', () => {
    expect(validateStickerFile({ name: 'a.png', type: 'image/png', size: 1000 })).toBeNull();
    expect(validateStickerFile({ name: 'a.webp', type: 'image/webp', size: 1000 })).toBeNull();
    expect(validateStickerFile({ name: 'a.jpg', type: 'image/jpeg', size: 1000 })).toContain('PNG or WEBP');
    expect(validateStickerFile({ name: 'a.png', type: 'image/png', size: MAX_STICKER_BYTES + 1 })).toContain('limit is 512 KB');
    expect(validateStickerFile({ name: 'a.png', type: 'image/png', size: 0 })).toContain('empty');
  });

  it('create pack, add/remove sticker, duplicate and name guards', () => {
    let s = starterState();
    const made = createPack(s, 'Mere stickers');
    expect(made.error).toBeUndefined();
    s = made.state;
    expect(createPack(s, 'mere stickers').error).toContain('already exists');
    expect(createPack(s, '  ').error).toContain('pack name');
    const packId = s.packs[1].id;
    s = addStickerToPack(s, packId, img('one'));
    s = addStickerToPack(s, packId, img('one')); // duplicate dataUrl
    expect(s.packs[1].stickers).toHaveLength(1);
    s = removeStickerFromPack(s, packId, img('one'));
    expect(s.packs[1].stickers).toHaveLength(0);
  });

  it('favorites toggle and recents dedupe, newest first', () => {
    let s = starterState();
    s = toggleFavorite(s, img('a'));
    expect(s.favorites).toHaveLength(1);
    s = toggleFavorite(s, img('a'));
    expect(s.favorites).toHaveLength(0);
    s = pushRecent(pushRecent(s, img('a')), img('b'));
    s = pushRecent(s, img('a'));
    expect(s.recents.map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('sanitize drops junk and non-png/webp data URLs', () => {
    const s = sanitizeStickerState({
      packs: [{ id: 'p', name: 'P', stickers: [img('ok'), { id: 'x', kind: 'image', name: 'x.gif', type: 'image/gif', dataUrl: 'data:image/gif;base64,R0lGOD==' }, null] }],
      favorites: 'nope',
      recents: [{ id: 'e', kind: 'emoji', emoji: '🔥' }],
    });
    expect(s.packs[0].stickers.map((x) => x.id)).toEqual(['ok']);
    expect(s.favorites).toEqual([]);
    expect(s.recents[0].emoji).toBe('🔥');
    expect(sanitizeStickerState(null).packs[0].id).toBe('starter');
  });
});

describe('sticker message wiring', () => {
  it('marker is exact; preview/snippet/search say Sticker, never raw marker', () => {
    expect(isStickerImageBody(STICKER_IMG_MARKER)).toBe(true);
    expect(isStickerImageBody('[[STICKER-IMG]] hello')).toBe(false);
    const preview = previewTextFor(
      { text: STICKER_IMG_MARKER, senderName: 'Abhishek', attachment: { name: 's.png', type: 'image/png' } } as never,
      { id: '', name: 'me' }, false,
    );
    expect(preview).toContain('Sticker');
    expect(preview).not.toContain('[[');
    expect(replySnippet(STICKER_IMG_MARKER)).toBe('Sticker');
    expect(searchableText(STICKER_IMG_MARKER)).toBe('sticker');
  });

  it('panel: pill tabs at bottom, favorites/recents strip, pack upload', () => {
    const input = read('src/client/components/MessageInput.tsx');
    expect(input).toContain('Telegram-style pill tabs at the bottom');
    expect(input).toContain("['emoji', 'Emoji']");
    expect(input).toContain("['gif', 'GIFs']");
    expect(input).toContain("['sticker', 'Stickers']");
    expect(input).toContain('<StickerPanel');
    expect(input).toContain('STICKER_IMG_MARKER');
    const panel = read('src/client/components/StickerPanel.tsx');
    expect(panel).toContain('Favorite and recent stickers');
    expect(panel).toContain('Create pack');
    expect(panel).toContain('accept=".png,.webp,image/png,image/webp"');
    expect(panel).toContain('Add to favorites');
    expect(panel).toContain('Add to pack');
  });

  it('chat renders sticker big with no bubble; long-press save menu', () => {
    const s = read('src/client/components/ChatArea.tsx');
    expect(s).toContain('isStickerImg');
    expect(s).toContain('w-44 h-44');
    expect(s).toContain('no bubble background');
    expect(s).toContain('Add to favorites');
    expect(s).toContain('Save to pack');
  });

  it('version is 1.2.74 everywhere it is asserted', () => {
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.74'");
    expect(read('package.json')).toContain('"version": "1.2.74"');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.74'");
  });
});
