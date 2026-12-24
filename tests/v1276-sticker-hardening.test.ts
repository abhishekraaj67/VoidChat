import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  starterState, sanitizeStickerState, validateStickerFile, pushRecent,
  toggleFavorite, addStickerToPack, removeStickerFromPack,
  stickerMimeFromDataUrl, type Sticker,
} from '../src/utils/stickers.ts';

// v1.2.79: sticker hardening — magic bytes over claimed type, empty
// MIME no longer vanishes on reload, removed sticker leaves
// favorites/recents too, no false "added" notes, storage-full does
// not commit unsaved state, scroll cancels long-press.
const read = (f: string) => readFileSync(f, 'utf8');
const png = (id: string): Sticker => ({
  id, kind: 'image', name: `${id}.png`, type: 'image/png', size: 100,
  dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
});

describe('sticker hardening v1.2.79', () => {
  it('magic bytes decide the mime, renamed files are rejected', () => {
    expect(stickerMimeFromDataUrl('data:image/png;base64,iVBORw0KGgo=')).toBe('image/png');
    expect(stickerMimeFromDataUrl('data:;base64,iVBORw0KGgo=')).toBe('image/png');
    expect(stickerMimeFromDataUrl('data:image/png;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==')).toBeNull();
    expect(validateStickerFile({ name: 'evil.png', type: 'text/html', size: 100 })).toContain('PNG or WEBP');
    expect(validateStickerFile({ name: 'a.png', type: 'image/webp', size: 100 })).toContain('PNG or WEBP');
    expect(validateStickerFile({ name: 'a.png', type: '', size: 100 })).toBeNull();
  });

  it('sanitize drops fake/oversized images and giant emoji, normalises type', () => {
    const s = sanitizeStickerState({
      packs: [{ id: 'p1', name: 'P', stickers: [
        { ...png('ok'), type: 'text/html' },
        { id: 'fake', kind: 'image', name: 'f.png', type: 'image/png', dataUrl: 'data:image/png;base64,PHNjcmlwdD4=' },
        { id: 'big', kind: 'image', name: 'b.png', type: 'image/png', dataUrl: `data:image/png;base64,iVBORw0KGgo${'A'.repeat(900000)}` },
        { id: 'e', kind: 'emoji', emoji: 'x'.repeat(100) },
      ] }],
      favorites: [], recents: [],
    });
    expect(s.packs[0].stickers).toHaveLength(1);
    expect(s.packs[0].stickers[0].type).toBe('image/png');
  });

  it('removing from a pack also purges favorites and recents copies', () => {
    let s = starterState();
    s = { ...s, packs: [...s.packs, { id: 'p1', name: 'P', stickers: [png('a')] }] };
    s = toggleFavorite(s, png('a'));
    s = pushRecent(s, png('a'));
    s = removeStickerFromPack(s, 'p1', png('a'));
    expect(s.favorites).toHaveLength(0);
    expect(s.recents).toHaveLength(0);
    expect(addStickerToPack(s, 'p1', png('a')).packs[1].stickers).toHaveLength(1);
  });

  it('panel: save-then-commit, pointercancel, honest add note, version sync', () => {
    const panel = read('src/client/components/StickerPanel.tsx');
    expect(panel).toContain('onPointerCancel');
    expect(panel).toContain('Already in');
    expect(panel).toContain('change not saved');
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.85'");
    expect(read('package.json')).toContain('"version": "1.2.85"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.85');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.85'");
  });
});
