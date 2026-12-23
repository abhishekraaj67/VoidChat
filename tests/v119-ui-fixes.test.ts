import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');

function findButtonsMissingType(rel: string): number[] {
  const text = read(rel);
  const missing: number[] = [];
  let idx = 0;
  while (true) {
    const pos = text.indexOf('<button', idx);
    if (pos === -1) break;
    const next = text[pos + 7];
    if (next && !/\s|>/.test(next)) {
      idx = pos + 7;
      continue;
    }
    let i = pos + 7;
    let depthBrace = 0;
    let inStr: string | null = null;
    while (i < text.length) {
      const ch = text[i];
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === inStr) inStr = null;
      } else {
        if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
        else if (ch === '{') depthBrace += 1;
        else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
        else if (ch === '>' && depthBrace === 0) break;
      }
      i += 1;
    }
    const tag = text.slice(pos, i + 1);
    if (!/\btype\s*=/.test(tag)) {
      missing.push(text.slice(0, pos).split('\n').length);
    }
    idx = i + 1;
  }
  return missing;
}

afterEach(() => vi.restoreAllMocks());

describe('v1.1.9 Bug #12: Unified chat initials helper', () => {
  it('computes consistent multi-word and single-word initials across header and sidebar', async () => {
    const fmt = await import('../src/utils/format.ts');
    const getChatInitials = (fmt as Record<string, unknown>).getChatInitials as ((name: string) => string) | undefined;
    expect(typeof getChatInitials).toBe('function');
    expect(getChatInitials!('Void Chat')).toBe('VC');
    expect(getChatInitials!('VoidChat Team — Manager 12 + Assistant 87')).toBe('VT');
    expect(getChatInitials!('Demo')).toBe('DE');
    expect(getChatInitials!('Antigravity')).toBe('AN');

    expect(read('src/client/pages/LandingPage.tsx')).toContain('getChatInitials');
    expect(read('src/client/components/Header.tsx')).toContain('getChatInitials');
  });
});

describe('v1.1.9 Bugs #1-#6: Responsive tablet split, popover bounds, searchbar & modal scroll', () => {
  it('Bug #1: App uses lg: split breakpoint so 768px tablet chat gets full width; Download text hidden below md', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('lg:flex lg:w-[');
    expect(app).not.toContain('md:flex md:w-[400px]');
    expect(read('src/client/components/Header.tsx')).toContain('lg:hidden');
    expect(read('src/client/components/ChatArea.tsx')).toContain('hidden md:inline">Download');
  });

  it('Bug #2 & #5: ChatArea keeps floating action toolbar inside viewport bounds (no sm:left-full overflow or blind overlap)', () => {
    const chat = read('src/client/components/ChatArea.tsx');
    expect(chat).not.toContain('sm:left-full');
    expect(chat).not.toContain('sm:right-full');
  });

  it('Bug #3: SearchBar placeholder fits narrow 390px screens without mid-word clipping', () => {
    const sb = read('src/client/components/SearchBar.tsx');
    expect(sb).not.toContain('placeholder="Search messages in this chat..."');
    expect(sb).toContain('min-w-0');
  });

  it('Bug #4 & #6: GroupInfoPanel scroll body has min-h-0; MessageActionMenu supports upward flip', () => {
    const gp = read('src/client/components/GroupInfoPanel.tsx');
    expect(gp).toContain('min-h-0');
    const mam = read('src/client/components/MessageActionMenu.tsx');
    expect(mam).toContain('bottom-full mb-1');
  });
});

describe('v1.1.9 Bugs #7-#9: Action deduplication, single file size display, chat switch sequence guard', () => {
  it('Bug #7: does not mount a second visible "..." button alongside MessageActionMenu', () => {
    const chat = read('src/client/components/ChatArea.tsx');
    // Keyboard fallback trigger hides visually on pointer hover when toolbar is mounted
    expect(chat).toContain('sr-only focus:not-sr-only');
  });

  it('Bug #8: attachment footer does not duplicate attachment file size', () => {
    const chat = read('src/client/components/ChatArea.tsx');
    const cardStart = chat.indexOf('/* Image Preview */');
    const cardEnd = chat.indexOf('/* Standard Text Message Bubble */');
    const tail = chat.slice(cardStart, cardEnd);
    expect(tail).not.toContain('formatFileSize(attachment.size)');
  });

  it('Bug #9: App.tsx guards rapid chat switches with openSeqRef; LandingPage clears stale selection', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('openSeqRef');
    const lp = read('src/client/pages/LandingPage.tsx');
    expect(lp).toContain('data-selected-row');
    expect(lp).toContain("setSelected('')");
  });
});

describe('v1.1.9 Bugs #10-#11: Light mode selected row & avatar foreground contrast', () => {
  it('uses tc-avatar exemption for solid colorFor avatars and Light mode selected row highlight tokens', () => {
    const css = read('src/index.css');
    expect(css).toContain('.tc-avatar');
    expect(css).toContain('[data-selected-row="true"]');
    const lp = read('src/client/pages/LandingPage.tsx');
    expect(lp).toContain('tc-avatar');
  });
});

describe('v1.1.9 Bugs #13-#15: Keyboard Escape, ARIA, button types, in-app Story dialog, admin topic gate, English copy', () => {
  it('Bug #13: every <button> in src/ declares explicit type=, no window.prompt, proper ARIA on tabs and Night Mode', () => {
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walk(full));
        else if (ent.name.endsWith('.tsx')) out.push(path.relative(root, full));
      }
      return out;
    };
    const offenders: Record<string, number[]> = {};
    for (const rel of walk(path.join(root, 'src'))) {
      const m = findButtonsMissingType(rel);
      if (m.length) offenders[rel] = m;
    }
    expect(offenders).toEqual({});

    const lp = read('src/client/pages/LandingPage.tsx');
    expect(lp).not.toContain('window.prompt');
    expect(lp).toContain('role="switch"');
    expect(lp).toContain('aria-checked={night}');

    const mi = read('src/client/components/MessageInput.tsx');
    expect(mi).toContain('role="tablist"');
    expect(mi).toContain('role="tab"');
    expect(mi).toContain('aria-selected={panel ===');
    expect(mi).toContain("'GIFs'");
  });

  it('Bug #14: Topic creation in GroupInfoPanel is gated strictly to admins', () => {
    const gp = read('src/client/components/GroupInfoPanel.tsx');
    const idx = gp.indexOf('New topic');
    expect(idx).toBeGreaterThan(-1);
    const windowSlice = gp.slice(Math.max(0, idx - 260), idx + 260);
    expect(windowSlice).toContain('isAdmin');
  });

  it('Bug #15: zero Hinglish copy in client components and FAQ states private default for new groups', () => {
    const clientFiles = [
      'src/client/components/InfoPanel.tsx',
      'src/client/components/GroupInfoPanel.tsx',
      'src/client/components/ChatArea.tsx',
      'src/client/components/PollCard.tsx',
      'src/client/pages/ChatRoomPage.tsx',
    ];
    const hinglishWords = /\b(sirf|nahi|jayega|jayegi|karna|karo|dikhta|purana|banta|abhi|rahi|chhodne|wapas|ghusega|bhej|sakta|sakte|naya|naye|chalta|dusra|dusre)\b/i;
    for (const rel of clientFiles) {
      // Strip single-line and block comments so internal notes never cause false positives
      const codeNoComments = read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(codeNoComments, `${rel} still contains Hinglish`).not.toMatch(hinglishWords);
    }
    expect(read('src/client/components/InfoPanel.tsx').toLowerCase()).toContain('private by default');
  });
});

describe('v1.1.9 Bug #16: Concurrent GET coalescing eliminates duplicate mount fetches', () => {
  it('coalesces simultaneous getProfile/listStories/listGroups/listChannels calls into one HTTP fetch each', async () => {
    let profileCalls = 0;
    let storiesCalls = 0;
    let groupsCalls = 0;
    let channelsCalls = 0;
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/api/profile')) {
        profileCalls += 1;
        return new Response(JSON.stringify({ profile: { username: 'alice', displayName: 'Alice', bio: '', photo: '', emojiStatus: '', privacy: { lastSeen: 'everyone', photo: 'everyone' }, blocked: [], totpEnabled: false, recoveryCodesRemaining: 0 } }), { status: 200 });
      }
      if (url.includes('/api/stories')) {
        storiesCalls += 1;
        return new Response(JSON.stringify({ stories: [] }), { status: 200 });
      }
      if (url.includes('/api/groups')) {
        groupsCalls += 1;
        return new Response(JSON.stringify({ groups: [] }), { status: 200 });
      }
      if (url.includes('/api/channels')) {
        channelsCalls += 1;
        return new Response(JSON.stringify({ channels: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const api = await import('../src/services/api.ts');
    await Promise.all([api.getProfile(), api.getProfile()]);
    await Promise.all([api.listStories(), api.listStories()]);
    await Promise.all([api.listGroups(), api.listGroups()]);
    await Promise.all([api.listChannels(''), api.listChannels('')]);

    expect(profileCalls).toBe(1);
    expect(storiesCalls).toBe(1);
    expect(groupsCalls).toBe(1);
    expect(channelsCalls).toBe(1);
  });
});
