/**
 * Chat-list flags (pinned / archived / muted), per account.
 *
 * Storage is one key per flag per chat
 * (`voidchat-list-<username>:<field>:<entryKey>` = '1'), purged on
 * logout via the `voidchat-list-` prefix in storage.ts. The old single
 * whole-map key (`voidchat-list-<username>`) made every tab
 * read-modify-write ALL flags from its possibly stale in-memory copy,
 * so pinning a chat in one tab could silently drop a mute/archive made
 * in another tab (cross-tab lost-update, same class as inbox previews
 * in v1.2.26). The legacy whole-map key is still read and merged, and
 * each flag is scrubbed out of it the first time that flag is written,
 * so old data migrates without a flag day and a removed flag can never
 * resurrect from the legacy map.
 */
import { parseListState, safeGet, safeKeys, safeRemove, safeSet, type ListState } from './storage.ts';

export type ListField = keyof ListState;
export const LIST_FIELDS: ListField[] = ['pinned', 'archived', 'muted'];

/** Legacy whole-map key (pre-v1.2.28); read-merge + scrub only. */
export function listStorageKey(username: string): string {
  return `voidchat-list-${username.trim().toLowerCase()}`;
}

function listEntryPrefix(username: string): string {
  return `${listStorageKey(username)}:`;
}

export function listEntryKey(username: string, field: ListField, entryKey: string): string {
  return `${listEntryPrefix(username)}${field}:${encodeURIComponent(entryKey)}`;
}

function loadLegacy(username: string): ListState {
  return parseListState(safeGet('local', listStorageKey(username)));
}

/** Merged view: legacy whole-map flags plus per-entry flags. */
export function loadListState(username: string): ListState {
  const state = loadLegacy(username);
  if (!username.trim()) return { pinned: [], archived: [], muted: [] };
  const prefix = listEntryPrefix(username);
  for (const key of safeKeys('local', prefix)) {
    const rest = key.slice(prefix.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) continue;
    const field = rest.slice(0, sep) as ListField;
    if (!LIST_FIELDS.includes(field)) continue;
    let entryKey: string;
    try { entryKey = decodeURIComponent(rest.slice(sep + 1)); } catch { continue; }
    if (!entryKey || safeGet('local', key) !== '1') continue;
    if (!state[field].includes(entryKey)) state[field].push(entryKey);
  }
  return state;
}

export function hasListFlag(username: string, field: ListField, entryKey: string): boolean {
  if (!username.trim() || !entryKey) return false;
  if (safeGet('local', listEntryKey(username, field, entryKey)) === '1') return true;
  return loadLegacy(username)[field].includes(entryKey);
}

/** Drop one flag from the legacy map; remove the key when it empties. */
function scrubLegacyFlag(username: string, field: ListField, entryKey: string): void {
  const raw = safeGet('local', listStorageKey(username));
  if (raw === null) return;
  const legacy = parseListState(raw);
  if (!legacy[field].includes(entryKey)) return;
  legacy[field] = legacy[field].filter((k) => k !== entryKey);
  if (LIST_FIELDS.every((f) => legacy[f].length === 0)) safeRemove('local', listStorageKey(username));
  else safeSet('local', listStorageKey(username), JSON.stringify(legacy));
}

/**
 * Write ONE flag of ONE chat. No other chat's key is read or rewritten,
 * so a concurrent tab flagging a different chat cannot lose this
 * update. Returns the resulting flag value.
 */
export function setListFlag(username: string, field: ListField, entryKey: string, on: boolean): boolean {
  if (!username.trim() || !entryKey) return false;
  if (on) safeSet('local', listEntryKey(username, field, entryKey), '1');
  else safeRemove('local', listEntryKey(username, field, entryKey));
  scrubLegacyFlag(username, field, entryKey);
  return on;
}

export function toggleListFlag(username: string, field: ListField, entryKey: string): boolean {
  return setListFlag(username, field, entryKey, !hasListFlag(username, field, entryKey));
}
