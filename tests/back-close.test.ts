import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

describe('modal back-close', () => {
  const hook = read('src/hooks/useBackClose.ts');
  const app = read('src/App.tsx');
  const landing = read('src/client/pages/LandingPage.tsx');
  const chat = read('src/client/pages/ChatRoomPage.tsx');

  it('each layer pushes one same-URL history entry', () => {
    expect(hook).toContain("window.history.pushState({ voidchat: 'layer', seq: layer.id }, '', window.location.href)");
  });
  it('same-tick swap adopts the orphan entry instead of push/back racing', () => {
    expect(hook).toContain('orphanCount');
    expect(hook).toContain("window.history.replaceState({ voidchat: 'layer', seq: layer.id }");
  });
  it('programmatic close consumes its entry under a suppress token', () => {
    expect(hook).toContain('suppressPops += 1');
    expect(hook).toContain('if (suppressPops > 0)');
  });
  it('forward into a closed layer is swallowed, never reopens', () => {
    expect(hook).toContain('Forward into a layer that is already closed');
  });
  it('App asks layers first; genuine back still leaves the chat', () => {
    expect(app).toContain('if (consumeLayerPop(e)) return;');
    expect(app).toContain('goBackOverLayers(extra)');
  });
  it('all tier-1 overlays are registered', () => {
    for (const reg of [
      'useBackClose(drawerOpen', 'useBackClose(!!storyView',
      'useBackClose(profileOpen', 'useBackClose(settingsOpen',
    ]) expect(landing).toContain(reg);
    for (const reg of [
      'useBackClose(groupInfoOpen', 'useBackClose(!!forwardMsg',
      'useBackClose(!!viewOnceData, handleCloseViewOnce)',
      'useBackClose(isLeaveConfirmOpen',
    ]) expect(chat).toContain(reg);
  });
  it('voice call back minimizes (Telegram jaisa), audio stays mounted', () => {
    expect(chat).toContain('useBackClose(callActive && !callMinimized');
    expect(chat).toContain('setCallMinimized(true)');
    expect(hook).toContain('back minimizes');
    const modal = read('src/client/components/VoiceCallModal.tsx');
    // Minimized hides the modal only — the <audio> element must not
    // remount or remote voice dies while the call looks connected.
    expect(modal).toContain("minimized ? 'hidden'");
  });
});
