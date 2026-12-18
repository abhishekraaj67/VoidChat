import { parseListState, safeGet, safeSet } from './storage.ts';
export const MUTE_CHANGED_EVENT = 'voidchat-mute-changed';
export function listStorageKey(username: string): string { return `voidchat-list-${username.toLowerCase()}`; }
/** Canonical mute state: listState.muted entry-keys (personal:<user>/saved/group:<id>/channel:<id>), per-account. */
export function isEntryMuted(username: string, entryKey: string): boolean {
  if (!username || !entryKey) return false;
  return parseListState(safeGet('local', listStorageKey(username))).muted.includes(entryKey);
}
export function setEntryMuted(username: string, entryKey: string, muted: boolean): boolean {
  if (!username || !entryKey) return false;
  const state = parseListState(safeGet('local', listStorageKey(username)));
  const has = state.muted.includes(entryKey);
  if (has !== muted) {
    state.muted = muted ? [...state.muted, entryKey] : state.muted.filter((k) => k !== entryKey);
    safeSet('local', listStorageKey(username), JSON.stringify(state));
  }
  try { window.dispatchEvent(new Event(MUTE_CHANGED_EVENT)); } catch { /* non-browser */ }
  return muted;
}
/** Fold legacy per-roomCode mute into the canonical entry-key state once. */
export function foldLegacyMute(username: string, entryKey: string, roomCode: string): boolean {
  const legacy = safeGet('local', `voidchat-muted-${roomCode}`) === '1';
  if (legacy && entryKey) setEntryMuted(username, entryKey, true);
  return legacy || isEntryMuted(username, entryKey);
}
