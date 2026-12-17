import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.1 residual polish', () => {
  it('no tofu close glyph or stale Hinglish copy remains', () => {
    const files = [
      'src/App.tsx',
      'src/client/components/GroupInfoPanel.tsx',
      'src/client/components/InfoPanel.tsx',
      'src/client/components/MessageInput.tsx',
      'src/client/components/SettingsPanel.tsx',
      'src/client/pages/LandingPage.tsx',
      'src/hooks/useRoomSocket.ts',
    ];
    for (const f of files) {
      const src = read(f);
      expect(src, f).not.toContain('✕');
      expect(src, f).not.toContain('Silent broadcast');
      expect(src, f).not.toContain('File/voice abhi');
    }
    expect(read('src/client/components/MessageInput.tsx')).toContain('Write a broadcast message...');
    expect(read('src/client/components/GroupInfoPanel.tsx')).toContain('aria-label="Close group info"');
  });

  it('new group form keeps Create and Cancel unclipped', () => {
    const src = read('src/client/pages/LandingPage.tsx');
    expect(src).toContain('flex-1 min-w-0 bg-[#242F3D]');
    expect(src).toContain('shrink-0 whitespace-nowrap text-[#8B9BAB] text-sm px-2 cursor-pointer">Cancel</button>');
  });
});
