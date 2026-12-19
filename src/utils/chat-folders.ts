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
