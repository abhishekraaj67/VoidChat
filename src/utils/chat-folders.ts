/**
 * Chat-list folders + search matching (pure, unit-tested).
 * Folders filter joined chats only; search spans every joined chat
 * (archived included, like Telegram) plus public Discover results.
 */
export type Folder = 'all' | 'unread' | 'personal' | 'channels' | 'groups' | 'contacts';
export type ChatKind = 'saved' | 'personal' | 'group' | 'channel';

export const FOLDER_IDS: Folder[] = ['all', 'unread', 'personal', 'channels', 'groups', 'contacts'];

export function isFolder(v: string | null | undefined): v is Folder {
  return !!v && (FOLDER_IDS as string[]).includes(v);
}

export function folderMatches(folder: Folder, kind: ChatKind, unread: number): boolean {
  switch (folder) {
    case 'all': return true;
    case 'unread': return unread > 0;
    case 'personal': return kind === 'personal' || kind === 'saved';
    case 'channels': return kind === 'channel';
    case 'groups': return kind === 'group';
    case 'contacts': return kind === 'personal';
  }
}

/** Search hits the chat name and its last-message preview text. */
export function searchMatches(name: string, preview: string, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return name.toLowerCase().includes(needle) || preview.toLowerCase().includes(needle);
}

export interface FolderEmptyState { title: string; hint: string; action: 'group' | 'channel' | 'person' | null }

export function folderEmptyState(folder: Folder): FolderEmptyState {
  switch (folder) {
    case 'unread': return { title: 'All caught up', hint: 'Chats with unread messages will appear here.', action: null };
    case 'personal': return { title: 'No personal chats yet', hint: 'Search for a person above to start chatting.', action: 'person' };
    case 'channels': return { title: 'No channels yet', hint: 'Create a channel, or search to discover one.', action: 'channel' };
    case 'groups': return { title: 'No groups yet', hint: 'Create a group, or search to discover one.', action: 'group' };
    case 'contacts': return { title: 'No contacts yet', hint: 'Add a person by username to start chatting.', action: null };
    case 'all': return { title: 'No chats here yet', hint: 'Start a group or search for a person above.', action: 'group' };
  }
}

/**
 * Custom folders + deleted-from-my-list chats (v1.2.71).
 * Device-local, per account: built-in folders above stay kind
 * filters; a custom folder is a named bucket a chat can be moved
 * into from the row menu (it still shows in All chats, Telegram
 * style). "Delete" from the row menu only removes the chat from
 * MY list — personal chats also drop the server registry row via
 * /api/personal/remove; group/channel/saved rows are hidden on
 * this device and search can still find and reopen them. History
 * is never wiped and the other side's copy is never touched.
 */
import { safeGet, safeSet } from './storage.ts';

export interface CustomFolders {
  names: string[];
  /** entryKey -> folder name */
  assign: Record<string, string>;
}

export function sanitizeFolderName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 24);
}

export function customFoldersKey(username: string): string {
  return `voidchat-custom-folders-${username.trim().toLowerCase()}`;
}
export function hiddenChatsKey(username: string): string {
  return `voidchat-hidden-chats-${username.trim().toLowerCase()}`;
}

export function parseCustomFolders(raw: string | null): CustomFolders {
  try {
    const v = JSON.parse(raw || 'null') as Partial<CustomFolders> | null;
    if (!v || !Array.isArray(v.names) || typeof v.assign !== 'object' || !v.assign) {
      return { names: [], assign: {} };
    }
    const names = [...new Set(v.names.map((n) => sanitizeFolderName(String(n))).filter(Boolean))].slice(0, 20);
    const assign: Record<string, string> = {};
    for (const [k, name] of Object.entries(v.assign)) {
      if (typeof name === 'string' && names.includes(name)) assign[k] = name;
    }
    return { names, assign };
  } catch { return { names: [], assign: {} }; }
}

export function loadCustomFolders(username: string): CustomFolders {
  if (!username.trim()) return { names: [], assign: {} };
  return parseCustomFolders(safeGet('local', customFoldersKey(username)));
}
export function saveCustomFolders(username: string, folders: CustomFolders): void {
  if (!username.trim()) return;
  safeSet('local', customFoldersKey(username), JSON.stringify(folders));
}

/** Move a chat into a folder (creating it), or out with name=null. */
export function moveToFolder(folders: CustomFolders, entryKey: string, name: string | null): CustomFolders {
  const assign = { ...folders.assign };
  if (!name) { delete assign[entryKey]; return { names: folders.names, assign }; }
  const clean = sanitizeFolderName(name);
  if (!clean) return folders;
  const names = folders.names.includes(clean) ? folders.names : [...folders.names, clean].slice(0, 20);
  if (!names.includes(clean)) return folders; // folder cap reached
  assign[entryKey] = clean;
  return { names, assign };
}

export function loadHiddenChats(username: string): string[] {
  if (!username.trim()) return [];
  try {
    const v = JSON.parse(safeGet('local', hiddenChatsKey(username)) || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
export function setChatHidden(username: string, entryKey: string, hidden: boolean): string[] {
  const cur = loadHiddenChats(username);
  const next = hidden
    ? (cur.includes(entryKey) ? cur : [...cur, entryKey])
    : cur.filter((k) => k !== entryKey);
  if (username.trim()) safeSet('local', hiddenChatsKey(username), JSON.stringify(next));
  return next;
}
