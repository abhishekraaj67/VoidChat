import React, { useRef, useState } from 'react';
import { Clock3, MoreVertical, Plus, Star } from 'lucide-react';
import {
  Sticker, StickerState, addStickerToPack, createPack, loadStickerState,
  pushRecent, removeStickerFromPack, sameSticker, saveStickerState,
  toggleFavorite, validateStickerFile, stickerMimeFromDataUrl, MAX_STICKER_BYTES,
} from '../../utils/stickers.ts';

/**
 * Telegram-style sticker panel (v1.2.74): favorites (star) + recents
 * strip on top, then pack-wise grids. Packs are the user's own —
 * upload PNG/WEBP images into a named pack. Long-press, right-click
 * or the ⋮ button on a sticker opens favorite / add-to-pack /
 * remove actions.
 */
export const StickerPanel: React.FC<{
  username: string;
  disabled: boolean;
  onSendSticker: (sticker: Sticker) => void;
}> = ({ username, disabled, onSendSticker }) => {
  const [state, setState] = useState<StickerState>(() => loadStickerState(username));
  const [note, setNote] = useState('');
  const [newPackName, setNewPackName] = useState('');
  const [menu, setMenu] = useState<{ sticker: Sticker; packId?: string } | null>(null);
  const fileInputs = useRef<Map<string, HTMLInputElement>>(new Map());
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressed = useRef(false);

  const apply = (next: StickerState, okNote = '') => {
    // Commit only what actually saved — showing unsaved stickers
    // that vanish on reload is a lie. (Removals shrink storage, so
    // they still save when full.)
    if (saveStickerState(username, next)) { setState(next); setNote(okNote); }
    else setNote('Device storage is full — change not saved. Remove some old stickers first.');
  };

  const send = (sticker: Sticker) => {
    if (disabled || longPressed.current) { longPressed.current = false; return; }
    apply(pushRecent(state, sticker));
    onSendSticker(sticker);
  };

  const addFiles = async (packId: string, files: FileList | null) => {
    if (!files?.length) return;
    let next = state;
    const errors: string[] = [];
    for (const file of Array.from(files)) {
      const err = validateStickerFile(file);
      if (err) { errors.push(err); continue; }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('read failed'));
        reader.readAsDataURL(file);
      }).catch(() => '');
      if (!dataUrl) { errors.push(`${file.name}: could not be read.`); continue; }
      const mime = stickerMimeFromDataUrl(dataUrl);
      if (!mime) { errors.push(`${file.name}: not a real PNG/WEBP image.`); continue; }
      const sticker: Sticker = {
        id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'image', name: file.name, type: mime, size: file.size,
        dataUrl: `data:${mime};base64,${dataUrl.split(',')[1]}`,
      };
      const before = next.packs.find((p) => p.id === packId)?.stickers.length ?? 0;
      next = addStickerToPack(next, packId, sticker);
      const after = next.packs.find((p) => p.id === packId)?.stickers.length ?? 0;
      if (after === before) errors.push(`${file.name}: pack is full or sticker already there.`);
    }
    apply(next, errors.length ? '' : 'Sticker added to the pack.');
    if (errors.length) setNote(errors[0]);
  };

  const stickerButton = (sticker: Sticker, packId?: string, big = false) => (
    <span key={`${packId || 'strip'}-${sticker.id}`} className="relative inline-block shrink-0 pt-2 pr-2">
      <button
        type="button" disabled={disabled}
        aria-label={sticker.kind === 'emoji' ? `Send sticker ${sticker.emoji}` : `Send sticker ${sticker.name || ''}`}
        className={`${big ? 'w-full aspect-square' : 'w-14 h-14'} flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed select-none`}
        onClick={() => send(sticker)}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ sticker, packId }); }}
        onPointerDown={() => {
          longPressed.current = false;
          pressTimer.current = setTimeout(() => { longPressed.current = true; setMenu({ sticker, packId }); }, 550);
        }}
        onPointerUp={() => { if (pressTimer.current) clearTimeout(pressTimer.current); }}
        onPointerLeave={() => { if (pressTimer.current) clearTimeout(pressTimer.current); }}
        onPointerCancel={() => { if (pressTimer.current) clearTimeout(pressTimer.current); }}
      >
        {sticker.kind === 'emoji'
          ? <span className={big ? 'text-5xl leading-none' : 'text-4xl leading-none'}>{sticker.emoji}</span>
          : <img src={sticker.dataUrl} alt={sticker.name || 'sticker'} className="w-full h-full object-contain pointer-events-none" draggable={false} />}
      </button>
      <button
        type="button" aria-label="Sticker options"
        className="absolute -top-2 -right-2 w-11 h-11 rounded-full text-[#8B9BAB] hover:text-white flex items-center justify-center cursor-pointer"
        onClick={(e) => { e.stopPropagation(); setMenu({ sticker, packId }); }}
      >
        <span className="w-6 h-6 rounded-full bg-[#242F3D] grid place-items-center"><MoreVertical className="w-3.5 h-3.5" /></span>
      </button>
    </span>
  );

  const isFav = menu ? state.favorites.some((f) => sameSticker(f, menu.sticker)) : false;

  return (
    <div className="text-white">
      {/* Favorites + recents strip */}
      <div className="flex items-center gap-1 overflow-x-auto pb-1" aria-label="Favorite and recent stickers">
        <Star className="w-4 h-4 text-amber-400 shrink-0" aria-label="Favorites" />
        {state.favorites.length
          ? state.favorites.map((s) => stickerButton(s))
          : <span className="text-[11px] text-[#8B9BAB] shrink-0">Favorites show here</span>}
        <Clock3 className="w-4 h-4 text-[#8B9BAB] shrink-0 ml-2" aria-label="Recent" />
        {state.recents.length
          ? state.recents.map((s) => stickerButton(s))
          : <span className="text-[11px] text-[#8B9BAB] shrink-0">Recents show here</span>}
      </div>

      {menu && (
        <div className="my-1.5 rounded-xl bg-[#0E1621] border border-[#242F3D] px-3 py-2 text-[13px]" role="menu" aria-label="Sticker options">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" role="menuitem" className="min-h-11 px-3 rounded-full text-[#6AB3F3] hover:bg-white/10 cursor-pointer"
              onClick={() => { apply(toggleFavorite(state, menu.sticker), isFav ? 'Removed from favorites.' : 'Added to favorites.'); setMenu(null); }}>
              {isFav ? '★ Remove from favorites' : '☆ Add to favorites'}
            </button>
            {menu.packId && menu.packId !== 'starter' && (
              <button type="button" role="menuitem" className="min-h-11 px-3 rounded-full text-rose-300 hover:bg-rose-950/40 cursor-pointer"
                onClick={() => { apply(removeStickerFromPack(state, menu.packId!, menu.sticker), 'Removed from pack.'); setMenu(null); }}>
                Remove from pack
              </button>
            )}
            <button type="button" className="ml-auto min-h-11 px-3 rounded-full text-[#8B9BAB] hover:text-white hover:bg-white/10 cursor-pointer" onClick={() => setMenu(null)}>Close</button>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="text-[#8B9BAB]">Add to pack:</span>
            {state.packs.filter((p) => p.id !== 'starter').map((p) => (
              <button key={p.id} type="button" role="menuitem"
                className="min-h-11 px-3 py-2 rounded-full bg-white/10 hover:bg-white/20 cursor-pointer"
                onClick={() => {
                  const next = addStickerToPack(state, p.id, menu.sticker);
                  const added = (next.packs.find((x) => x.id === p.id)?.stickers.length ?? 0)
                    > (state.packs.find((x) => x.id === p.id)?.stickers.length ?? 0);
                  apply(next, added ? `Added to "${p.name}" pack.` : `Already in "${p.name}" or the pack is full.`);
                  setMenu(null);
                }}>
                {p.name}
              </button>
            ))}
            {state.packs.every((p) => p.id === 'starter') && (
              <span className="text-[#8B9BAB]">make your own pack below first</span>
            )}
          </div>
        </div>
      )}

      <div className="max-h-64 overflow-y-auto overscroll-contain pr-0.5">
        {state.packs.map((pack) => (
          <div key={pack.id} className="mt-2">
            <div className="flex items-center gap-2 text-[12px] font-semibold text-[#8B9BAB]">
              <span className="text-white/90">{pack.name}</span>
              <span>{pack.stickers.length}</span>
              {pack.id !== 'starter' && (
                <>
                  <button type="button" className="ml-auto min-h-11 px-2 inline-flex items-center gap-1 rounded-full text-[#6AB3F3] hover:bg-white/10 cursor-pointer"
                    onClick={() => fileInputs.current.get(pack.id)?.click()}>
                    <Plus className="w-3.5 h-3.5" /> Add stickers
                  </button>
                  <input
                    ref={(el) => { if (el) fileInputs.current.set(pack.id, el); }}
                    type="file" accept=".png,.webp,image/png,image/webp" multiple className="hidden"
                    aria-label={`Add stickers to ${pack.name}`}
                    onChange={(e) => { void addFiles(pack.id, e.target.files); e.target.value = ''; }}
                  />
                </>
              )}
            </div>
            {pack.stickers.length ? (
              <div className="grid grid-cols-5 gap-1 mt-1">
                {pack.stickers.map((s) => stickerButton(s, pack.id, true))}
              </div>
            ) : (
              <p className="text-[11px] text-[#8B9BAB] mt-1">
                Khali pack — "Add stickers" se apni PNG/WEBP image daalo (har sticker {MAX_STICKER_BYTES / 1024} KB tak).
              </p>
            )}
          </div>
        ))}
      </div>

      <div className="mt-2 flex items-center gap-2">
        <input
          value={newPackName} onChange={(e) => setNewPackName(e.target.value)}
          placeholder="New pack name" aria-label="New sticker pack name" maxLength={40}
          className="flex-1 min-w-0 bg-[#0E1621] rounded-lg px-3 py-2 text-sm outline-none"
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            const r = createPack(state, newPackName);
            if (r.error) setNote(r.error); else { apply(r.state, 'Pack created — now add stickers.'); setNewPackName(''); }
          }}
        />
        <button
          type="button"
          className="min-h-11 shrink-0 bg-[#3390EC] rounded-full px-4 py-2 text-sm font-semibold cursor-pointer"
          onClick={() => {
            const r = createPack(state, newPackName);
            if (r.error) setNote(r.error); else { apply(r.state, 'Pack created — now add stickers.'); setNewPackName(''); }
          }}
        >
          Create pack
        </button>
      </div>
      <p className="mt-1 text-[11px] text-[#8B9BAB]">
        Your stickers stay on this device. Long-press or ⋮ opens favorite/pack options.
      </p>
      {note && <p role="status" className="mt-1 text-[12px] text-[#6AB3F3]">{note}</p>}
    </div>
  );
};
