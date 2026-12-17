import { useEffect, useRef } from 'react';
import type React from 'react';

/**
 * Long-press for list rows (messages, chats) where the only menu path
 * used to be right-click / hover — unreachable on touch, and iOS Safari
 * does not reliably fire `contextmenu` for a press-and-hold.
 *
 * One instance lives in the parent and `bind(id)` returns handlers per
 * row: rows render from .map(), so a hook per row would break the
 * rules of hooks when the count changes.
 *
 * Mouse is ignored entirely (hover/right-click/text-selection keep
 * working). Scrolling cancels: move past the tolerance or a
 * pointercancel (browser took the gesture for scroll) disarms the
 * timer. We never preventDefault pointerdown or set touch-action:none,
 * both of which would kill scrolling.
 */
export function useLongPress(opts: {
  onLongPress: (id: string) => void;
  delay?: number;
  moveTolerance?: number;
}) {
  const delay = opts.delay ?? 480;
  const tolerance = opts.moveTolerance ?? 12;
  const cbRef = useRef(opts.onLongPress);
  cbRef.current = opts.onLongPress;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ id: string; x: number; y: number; pointerId: number } | null>(null);
  // After a long-press fires, the release still produces a click that
  // would toggle the just-opened menu closed, open the chat, or burn a
  // view-once photo. Swallow exactly that one click (capture phase).
  const suppress = useRef<string | null>(null);
  const suppressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  };
  useEffect(() => () => {
    cancel();
    if (suppressTimer.current) clearTimeout(suppressTimer.current);
  }, []);

  const armSuppress = (id: string) => { suppress.current = id; };
  const scheduleSuppressClear = () => {
    if (suppressTimer.current) clearTimeout(suppressTimer.current);
    suppressTimer.current = setTimeout(() => { suppress.current = null; }, 400);
  };

  const bind = (id: string, ignoreSelector?: string) => ({
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === 'mouse' || !e.isPrimary || e.button !== 0) return;
      if (start.current) { cancel(); return; } // second finger = pinch/scroll intent
      if (ignoreSelector && (e.target as HTMLElement).closest(ignoreSelector)) return;
      start.current = { id, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
      timer.current = setTimeout(() => {
        timer.current = null;
        if (start.current?.id !== id) return;
        armSuppress(id);
        try { navigator.vibrate?.(10); } catch { /* unsupported */ }
        cbRef.current(id);
      }, delay);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const s = start.current;
      if (!s || s.id !== id || s.pointerId !== e.pointerId) return;
      if (Math.hypot(e.clientX - s.x, e.clientY - s.y) > tolerance) cancel();
    },
    onPointerUp: () => {
      cancel();
      // Clear window starts at release, not at fire time, so a slow
      // release still has its click swallowed.
      if (suppress.current === id) scheduleSuppressClear();
    },
    onPointerCancel: () => {
      cancel();
      if (suppress.current === id) scheduleSuppressClear();
    },
    // Android Chrome fires contextmenu mid-press and the row's own
    // handler already opens the menu (idempotent set) — just disarm
    // the timer so it does not fire twice, and swallow the click.
    onContextMenu: () => {
      // contextmenu is a MouseEvent (no pointerType): only treat it as
      // the touch long-press when our own touch press is in flight, so
      // a desktop right-click never arms click suppression.
      if (start.current?.id !== id) return;
      cancel();
      armSuppress(id);
      scheduleSuppressClear();
    },
    onClickCapture: (e: React.MouseEvent) => {
      if (suppress.current !== id) return;
      // A fast tap on a menu item right after the long-press is a real
      // action, not the release click — never eat those.
      if ((e.target as HTMLElement).closest('.message-action-wrapper,[data-row-menu],[data-row-actions]')) return;
      e.preventDefault();
      e.stopPropagation();
      suppress.current = null;
    },
  });

  return { bind };
}
