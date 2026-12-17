import { useEffect, useRef } from 'react';

/**
 * Focus trap for aria-modal dialogs: Tab/Shift+Tab cycle inside the
 * dialog, focus moves in on open and returns to the opener on close.
 * A module-level stack makes only the topmost dialog trap, so a
 * confirmation opened over Settings does not fight the panel below.
 */
const trapStack: symbol[] = [];
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.getClientRects().length > 0,
  );
}

export function useFocusTrap<T extends HTMLElement>(active = true) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    const id = Symbol('focus-trap');
    trapStack.push(id);
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Move focus in, but never steal it from an autofocused field the
    // dialog itself already focused.
    if (!root.contains(document.activeElement)) {
      const first = (root.matches('[data-autofocus]') ? root : root.querySelector<HTMLElement>('[data-autofocus]')) ?? focusables(root)[0];
      (first ?? root).focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || trapStack[trapStack.length - 1] !== id) return;
      const items = focusables(root);
      if (items.length === 0) { e.preventDefault(); root.focus({ preventScroll: true }); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      if (e.shiftKey && (current === first || current === root || !root.contains(current))) {
        e.preventDefault(); last.focus({ preventScroll: true });
      } else if (!e.shiftKey && (current === last || current === root || !root.contains(current))) {
        e.preventDefault(); first.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const i = trapStack.indexOf(id);
      if (i >= 0) trapStack.splice(i, 1);
      // Restore synchronously (deferred restore steals focus from a
      // same-tick successor modal), and only when focus is still in
      // the closing dialog or lost to body — never yank it from
      // somewhere the app deliberately moved it.
      const cur = document.activeElement;
      if (opener && opener.isConnected && (!cur || cur === document.body || root.contains(cur))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [active]);
  return ref;
}
