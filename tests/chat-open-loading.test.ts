import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/** Chat-open flash fix (Abhishek real-user bug, 2026-12-19 evening):
 *  opening a chat briefly showed "No messages yet" + "Connecting..."
 *  with a disabled composer before history loaded. Stored (cloud)
 *  chats post over HTTP, so neither the empty state nor the composer
 *  may wait for the socket / first history page. */
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('chat-open loading state', () => {
  it('hook tracks historyLoaded: false on open/reset, true when first fetch settles', () => {
    const hook = read('src/hooks/useRoomSocket.ts');
    expect(hook).toContain('const [historyLoaded, setHistoryLoaded] = useState(false)');
    expect(hook).toContain('finally { if (!cancelled) setHistoryLoaded(true); }');
    expect(hook).toContain('setHistoryLoaded(false);');
    // A hung fetch cannot leave a permanent loading state.
    expect(hook).toContain('12000');
    // Clear-history is known-empty, not loading.
    expect(hook).toContain('setHistoryLoaded(true);');
    expect(hook).toContain('historyLoaded,');
  });

  it('empty state is suppressed until history loads; loading row instead', () => {
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('suppressEmptyState={!historyLoaded}');
    expect(page).toContain('historyLoading={!historyLoaded}');
    expect(page).not.toContain('suppressEmptyState={false}');
    const area = read('src/client/components/ChatArea.tsx');
    expect(area).toContain('historyLoading && timeline.length === 0');
    expect(area).toContain('Loading messages…');
    expect(area).toContain('!suppressEmptyState');
  });

  it('stored composer does not wait for the socket; encrypted route still does', () => {
    const hook = read('src/hooks/useRoomSocket.ts');
    expect(hook).toContain('const isReadyToSend = storedChat\n    ? true');
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('const isInputDisabled = roomExpired || !isReadyToSend;');
    expect(page).toContain("!storedChat && status === 'connecting'");
    expect(page).not.toContain("status !== 'connected' || !isReadyToSend");
  });

  it('version is 1.2.46 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.46'");
    expect(read('package.json')).toContain('"version": "1.2.46"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.46');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.46'");
  });
});
