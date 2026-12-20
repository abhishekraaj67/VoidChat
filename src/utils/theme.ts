import { safeGet, safeSet } from './storage.ts';

/**
 * Single place that owns the colour theme. The drawer Night Mode
 * switch (LandingPage) and Settings > Chat Settings (SettingsPanel)
 * both change it while the other stays mounted, so every change is
 * broadcast on window and listeners re-read the stored value —
 * otherwise the switch keeps showing the mount-time state (Light
 * chosen in Settings, drawer switch still on).
 */
export const THEME_CHANGED_EVENT = 'voidchat-theme-change';
export const THEME_KEY = 'voidchat-theme';

export type ThemeName = 'dark' | 'light';

export function getTheme(): ThemeName {
  return safeGet('local', THEME_KEY) === 'light' ? 'light' : 'dark';
}

export function applyTheme(theme: ThemeName): void {
  safeSet('local', THEME_KEY, theme);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme;
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(THEME_CHANGED_EVENT, { detail: theme }));
  }
}

/** Subscribe to theme changes made anywhere; returns unsubscribe. */
export function onThemeChange(fn: (theme: ThemeName) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const handler = () => fn(getTheme());
  window.addEventListener(THEME_CHANGED_EVENT, handler);
  // Another tab changing the theme fires storage, not our event.
  const storageHandler = (e: StorageEvent) => {
    if (e.key === THEME_KEY) fn(getTheme());
  };
  window.addEventListener('storage', storageHandler);
  return () => {
    window.removeEventListener(THEME_CHANGED_EVENT, handler);
    window.removeEventListener('storage', storageHandler);
  };
}
