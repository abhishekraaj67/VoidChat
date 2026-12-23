// Telegram-style stickers (v1.2.74, Abhishek 23 Dec 2026: "Ye
// sticker style nahi aa sakte kya"). Packs are the user's own:
// image stickers they upload (PNG/WEBP), stored on this device per
// account. No third-party/copyrighted packs are bundled — the
// starter pack is plain emoji. A sticker travels as a normal image
// attachment whose caption is the exact marker below, so stored
// chats, encrypted rooms, ticks and history all keep working; the
// renderer shows it big with no bubble background.
export const STICKER_IMG_MARKER = '[[STICKER-IMG]]';

export const MAX_STICKER_BYTES = 512 * 1024;
export const MAX_PACKS = 20;
export const MAX_STICKERS_PER_PACK = 50;
export const MAX_FAVORITES = 50;
export const MAX_RECENTS = 24;
export const MAX_PACK_NAME = 40;

export interface Sticker {
  id: string;
  kind: 'emoji' | 'image';
  emoji?: string;
  name?: string;
  type?: string;
  size?: number;
  dataUrl?: string;
}

export interface StickerPack {
  id: string;
  name: string;
  stickers: Sticker[];
}

export interface StickerState {
  packs: StickerPack[];
  favorites: Sticker[];
  recents: Sticker[];
}

const STARTER_EMOJI = ['😀', '😂', '❤️', '🔥', '🎉', '👍', '😎', '🙏', '💯', '🚀', '⭐', '👏'];

export function starterState(): StickerState {
  return {
    packs: [{
      id: 'starter',
      name: 'Starter',
      stickers: STARTER_EMOJI.map((emoji) => ({ id: `starter-${emoji}`, kind: 'emoji' as const, emoji })),
    }],
    favorites: [],
    recents: [],
  };
}

const keyFor = (username: string) => `voidchat-stickers-${(username || 'guest').trim().toLowerCase()}`;

// Magic bytes, not the claimed type: PNG signature / RIFF....WEBP.
// A renamed HTML/text file must never become a "sticker" that later
// travels as an image attachment.
export function stickerMimeFromDataUrl(dataUrl: string): 'image/png' | 'image/webp' | null {
  const m = /^data:(?:image\/(?:png|webp))?;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return null;
  const b64 = m[1];
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
  if (b64.startsWith('UklGR') && b64.slice(16, 22) === 'V0VCUA') return 'image/webp';
  return null;
}

const MAX_DATA_URL_CHARS = Math.ceil(MAX_STICKER_BYTES * 4 / 3) + 64;

function cleanSticker(raw: unknown): Sticker | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== 'string' || !s.id || s.id.length > 80) return null;
  if (s.kind === 'emoji' && typeof s.emoji === 'string' && s.emoji && s.emoji.length <= 16) {
    return { id: s.id, kind: 'emoji', emoji: s.emoji };
  }
  if (s.kind === 'image' && typeof s.dataUrl === 'string'
    && s.dataUrl.length <= MAX_DATA_URL_CHARS
    && typeof s.name === 'string') {
    const mime = stickerMimeFromDataUrl(s.dataUrl);
    if (!mime) return null;
    // Normalise: type always matches the real bytes, dataUrl mime too
    // (an empty file.type used to store data:;base64, which vanished
    // on reload).
    const dataUrl = `data:${mime};base64,${s.dataUrl.split(',')[1]}`;
    return {
      id: s.id, kind: 'image', name: s.name.slice(0, 120), type: mime,
      size: Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4), dataUrl,
    };
  }
  return null;
}

export function sanitizeStickerState(raw: unknown): StickerState {
  if (!raw || typeof raw !== 'object') return starterState();
  const r = raw as Record<string, unknown>;
  const packs: StickerPack[] = [];
  if (Array.isArray(r.packs)) {
    for (const p of r.packs.slice(0, MAX_PACKS)) {
      if (!p || typeof p !== 'object') continue;
      const pack = p as Record<string, unknown>;
      if (typeof pack.id !== 'string' || typeof pack.name !== 'string' || !pack.name.trim()) continue;
      const stickers = Array.isArray(pack.stickers)
        ? pack.stickers.map(cleanSticker).filter((x): x is Sticker => Boolean(x)).slice(0, MAX_STICKERS_PER_PACK)
        : [];
      packs.push({ id: pack.id, name: pack.name.slice(0, MAX_PACK_NAME), stickers });
    }
  }
  const list = (v: unknown, cap: number) => (Array.isArray(v)
    ? v.map(cleanSticker).filter((x): x is Sticker => Boolean(x)).slice(0, cap) : []);
  return {
    packs: packs.length ? packs : starterState().packs,
    favorites: list(r.favorites, MAX_FAVORITES),
    recents: list(r.recents, MAX_RECENTS),
  };
}

export function loadStickerState(username: string): StickerState {
  try {
    const raw = localStorage.getItem(keyFor(username));
    return raw ? sanitizeStickerState(JSON.parse(raw)) : starterState();
  } catch {
    return starterState();
  }
}

/** False when device storage is full — caller must say so, not pretend. */
export function saveStickerState(username: string, state: StickerState): boolean {
  try {
    localStorage.setItem(keyFor(username), JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function validateStickerFile(file: { name: string; type: string; size: number }): string | null {
  // Extension and claimed type must agree (empty type is allowed —
  // some Android pickers send none — the bytes are sniffed on add).
  const ext = /\.(png|webp)$/i.exec(file.name)?.[1].toLowerCase();
  const typeOk = !file.type || file.type === 'image/png' || file.type === 'image/webp';
  const agree = !file.type || !ext || file.type === `image/${ext}`;
  if ((!ext && !file.type) || !typeOk || !agree) {
    return `${file.name}: stickers must be PNG or WEBP images.`;
  }
  if (file.size <= 0) return `${file.name}: file is empty.`;
  if (file.size > MAX_STICKER_BYTES) {
    return `${file.name}: sticker is ${(file.size / 1024).toFixed(0)} KB — limit is ${MAX_STICKER_BYTES / 1024} KB.`;
  }
  return null;
}

export const sameSticker = (a: Sticker, b: Sticker) =>
  a.id === b.id || (a.kind === 'image' && b.kind === 'image' && a.dataUrl === b.dataUrl)
  || (a.kind === 'emoji' && b.kind === 'emoji' && a.emoji === b.emoji);

export function toggleFavorite(state: StickerState, sticker: Sticker): StickerState {
  const has = state.favorites.some((f) => sameSticker(f, sticker));
  return {
    ...state,
    favorites: has
      ? state.favorites.filter((f) => !sameSticker(f, sticker))
      : [sticker, ...state.favorites].slice(0, MAX_FAVORITES),
  };
}

export function pushRecent(state: StickerState, sticker: Sticker): StickerState {
  return {
    ...state,
    recents: [sticker, ...state.recents.filter((r) => !sameSticker(r, sticker))].slice(0, MAX_RECENTS),
  };
}

export function addStickerToPack(state: StickerState, packId: string, sticker: Sticker): StickerState {
  return {
    ...state,
    packs: state.packs.map((p) => (p.id === packId
      && p.stickers.length < MAX_STICKERS_PER_PACK
      && !p.stickers.some((s) => sameSticker(s, sticker))
      ? { ...p, stickers: [...p.stickers, sticker] }
      : p)),
  };
}

export function removeStickerFromPack(state: StickerState, packId: string, sticker: Sticker): StickerState {
  // Removed means gone: favorites/recents hold copies, so purge those
  // too or the "removed" sticker stays sendable from the strip.
  return {
    packs: state.packs.map((p) => (p.id === packId
      ? { ...p, stickers: p.stickers.filter((s) => !sameSticker(s, sticker)) }
      : p)),
    favorites: state.favorites.filter((s) => !sameSticker(s, sticker)),
    recents: state.recents.filter((s) => !sameSticker(s, sticker)),
  };
}

export function createPack(state: StickerState, name: string): { state: StickerState; error?: string } {
  const clean = name.trim().slice(0, MAX_PACK_NAME);
  if (!clean) return { state, error: 'Write a pack name first.' };
  if (state.packs.length >= MAX_PACKS) return { state, error: `Pack limit is ${MAX_PACKS} — remove an old pack first.` };
  if (state.packs.some((p) => p.name.toLowerCase() === clean.toLowerCase())) {
    return { state, error: `"${clean}" pack already exists.` };
  }
  const pack: StickerPack = { id: `pack-${Date.now().toString(36)}`, name: clean, stickers: [] };
  return { state: { ...state, packs: [...state.packs, pack] } };
}

/** Exact marker body (silent prefix already stripped by displayParts). */
export const isStickerImageBody = (body: string) => body.trim() === STICKER_IMG_MARKER;
