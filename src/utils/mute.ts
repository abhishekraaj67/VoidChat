import { hasListFlag, setListFlag } from './list-state.ts';
import { safeGet, safeRemove } from './storage.ts';
export const MUTE_CHANGED_EVENT = 'voidchat-mute-changed';
export { listStorageKey } from './list-state.ts';
/** Canonical mute state: list-state 'muted' entry-keys (personal:<user>/saved/group:<id>/channel:<id>), per-account, one key per chat. */
export function isEntryMuted(username: string, entryKey: string): boolean {
  return hasListFlag(username, 'muted', entryKey);
}
export function setEntryMuted(username: string, entryKey: string, muted: boolean): boolean {
  if (!username || !entryKey) return false;
  setListFlag(username, 'muted', entryKey, muted);
  try { window.dispatchEvent(new Event(MUTE_CHANGED_EVENT)); } catch { /* non-browser */ }
  return muted;
}
/**
 * Fold legacy per-roomCode mute into the canonical entry-key state once.
 * The legacy key is removed after folding: leaving it at '1' made a
 * later list unmute (personal/Saved rows carry no roomCode, so the list
 * could not clear it) silently re-mute the chat on next open.
 */
export function foldLegacyMute(username: string, entryKey: string, roomCode: string): boolean {
  const legacy = safeGet('local', `voidchat-muted-${roomCode}`) === '1';
  if (legacy && entryKey) {
    setEntryMuted(username, entryKey, true);
    safeRemove('local', `voidchat-muted-${roomCode}`);
  }
  return legacy || isEntryMuted(username, entryKey);
}
