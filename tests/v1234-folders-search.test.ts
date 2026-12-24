import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { folderMatches, folderEmptyState, isFolder, searchMatches } from '../src/utils/chat-folders.ts';

const read = (p: string) => readFileSync(p, 'utf8');

describe('v1.2.50 folders + search correctness', () => {
  it('folder matching per kind/unread', () => {
    expect(folderMatches('all', 'group', 0)).toBe(true);
    expect(folderMatches('unread', 'group', 0)).toBe(false);
    expect(folderMatches('unread', 'group', 2)).toBe(true);
    expect(folderMatches('personal', 'saved', 0)).toBe(true);
    expect(folderMatches('contacts', 'saved', 0)).toBe(false);
    expect(folderMatches('contacts', 'personal', 0)).toBe(true);
    expect(folderMatches('channels', 'group', 0)).toBe(false);
    expect(folderMatches('groups', 'group', 0)).toBe(true);
  });
  it('saved folder value is validated', () => {
    expect(isFolder('groups')).toBe(true);
    expect(isFolder('garbage')).toBe(false);
    expect(isFolder(null)).toBe(false);
  });
  it('search matches name and last-message preview', () => {
    expect(searchMatches('Family', 'hello', 'fam')).toBe(true);
    expect(searchMatches('Family', 'Dinner at 8', 'dinner')).toBe(true);
    expect(searchMatches('Family', 'hello', 'xyz')).toBe(false);
    expect(searchMatches('Family', 'hello', '  ')).toBe(true);
  });
  it('empty states are folder-specific', () => {
    expect(folderEmptyState('unread').title).toBe('All caught up');
    expect(folderEmptyState('unread').action).toBeNull();
    expect(folderEmptyState('channels').action).toBe('channel');
    expect(folderEmptyState('contacts').action).toBeNull();
  });
  it('landing wiring: folder click leaves search, archived searchable, discover empty-state guard', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('const chooseFolder');
    expect(landing).toContain('chooseFolder(f.id)');
    expect(landing).toContain('(searching || (!listState.archived.includes(e.key) && !hiddenChats.includes(e.key)))');
    expect(landing).toContain('e.joined && listState.archived.includes(e.key)');
    expect(landing).toContain('visible.length === 0 && discover.length === 0');
    expect(landing).toContain('archivedUnread');
    expect(read('src/utils/storage.ts')).toContain("'voidchat-folder-'");
  });
  it('version is 1.2.89 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.89'");
    expect(read('package.json')).toContain('"version": "1.2.89"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.89');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.89'");
  });
});
