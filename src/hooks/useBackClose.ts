import { useEffect, useRef } from 'react';

/**
 * Modal back-close: every open overlay layer pushes one history entry
 * (same URL, state only), so mobile/browser back closes the top layer
 * instead of leaving the chat or the app. App's popstate handler asks
 * consumeLayerPop() first; only a genuine back past every layer falls
 * through to the leave-chat logic.
 *
 * Programmatic close (X / backdrop / Escape) must consume its own
 * entry, or the next back press is a dead no-op and the consume pop
 * itself would look like "leave chat". Release is deferred one
 * macrotask so a same-tick swap (drawer -> settings, profile ->
 * settings) adopts the orphan entry via replaceState instead of a
 * push/back race that could close the sibling or the chat.
 *
 * Voice call (Abhishek 2026-12-17, Telegram jaisa): back minimizes
 * the call to the in-chat bar, call chalti rehti hai — ChatRoomPage
 * registers it like any other layer.
 */

interface Layer {
  id: number;
  close: () => void;
  /** Entry already popped by a back press, or discarded on leave. */
  settled: boolean;
}

const stack: Layer[] = [];
let seq = 0;
let suppressPops = 0;
let orphanCount = 0;
let orphanTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleOrphanConsume() {
  if (orphanTimer) clearTimeout(orphanTimer);
  orphanTimer = setTimeout(() => {
    orphanTimer = null;
    const n = orphanCount;
    orphanCount = 0;
    if (n > 0) {
      suppressPops += 1;
      try { window.history.go(-n); } catch { /* history unavailable */ }
    }
  }, 0);
}

/** Returns true when the pop belonged to a layer (or a suppressed
 *  consume/forward-swallow) and App must not treat it as leave-chat. */
export function consumeLayerPop(event: PopStateEvent): boolean {
  if (suppressPops > 0) {
    suppressPops -= 1;
    return true;
  }
  const state = event.state as { voidchat?: string; seq?: number } | null;
  if (state?.voidchat === 'layer') {
    const idx = stack.findIndex((l) => l.id === state.seq);
    if (idx >= 0) {
      // Back landed on a lower layer: close everything above it.
      const above = stack.splice(idx + 1);
      for (let i = above.length - 1; i >= 0; i -= 1) {
        above[i].settled = true;
        above[i].close();
      }
      return true;
    }
    // Forward into a layer that is already closed: swallow it and step
    // back, never reopen the modal.
    suppressPops += 1;
    try { window.history.back(); } catch { /* history unavailable */ }
    return true;
  }
  if (stack.length > 0) {
    // Back landed below every layer (chat entry or base): close the
    // layer(s) only, stay in the chat / on the list.
    const all = stack.splice(0);
    for (let i = all.length - 1; i >= 0; i -= 1) {
      all[i].settled = true;
      all[i].close();
    }
    return true;
  }
  return false;
}

/**
 * Leaving the chat while layers are open (e.g. confirm-leave closes
 * its modal and leaves in the same tick): step back over every layer
 * entry plus `extra` entries below them (the chat entry) in one go,
 * swallowing the resulting pop so it cannot exit the app.
 */
export function goBackOverLayers(extra: number): void {
  if (orphanTimer) { clearTimeout(orphanTimer); orphanTimer = null; }
  const layers = stack.length + orphanCount;
  for (const l of stack) l.settled = true;
  stack.length = 0;
  orphanCount = 0;
  const total = layers + extra;
  if (total > 0) {
    suppressPops += 1;
    try { window.history.go(-total); } catch { /* history unavailable */ }
  }
}

export function useBackClose(open: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const layer: Layer = { id: ++seq, close: () => closeRef.current(), settled: false };
    try {
      if (orphanCount > 0) {
        // Swap-adoption: reuse the entry the closing sibling released.
        orphanCount -= 1;
        if (orphanCount === 0 && orphanTimer) { clearTimeout(orphanTimer); orphanTimer = null; }
        window.history.replaceState({ voidchat: 'layer', seq: layer.id }, '', window.location.href);
      } else {
        window.history.pushState({ voidchat: 'layer', seq: layer.id }, '', window.location.href);
      }
    } catch {
      return undefined; // history unavailable: X/Escape still work
    }
    stack.push(layer);
    return () => {
      const idx = stack.indexOf(layer);
      if (idx >= 0) stack.splice(idx, 1);
      if (layer.settled) return; // back press / leave already handled it
      orphanCount += 1;
      scheduleOrphanConsume();
    };
  }, [open]);
}
