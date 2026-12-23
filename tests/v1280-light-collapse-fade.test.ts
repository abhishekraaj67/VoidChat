import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// v1.2.81: light-mode collapse fade. The long-message fade
// (ChatArea from-[#182533]/90) and the long file-preview fade
// (AttachmentPreview from-[#0E1621], added v1.2.77) kept their dark
// gradient start in light mode while the bubble/preview surface
// flips white — a dark smudge at the bottom of every collapsed
// long message/preview. The light override layer flips both.
const read = (f: string) => readFileSync(f, 'utf8');
const css = read('src/index.css');

describe('light collapse fade v1.2.81', () => {
  it('both fade gradients flip light in light mode', () => {
    expect(css).toContain('html[data-theme="light"] [class~="from-[#182533]/90"]');
    expect(css).toContain('html[data-theme="light"] [class~="from-[#0E1621]"]');
    expect(css).toContain('linear-gradient(to top, rgba(255,255,255,.96), transparent)');
  });

  it('the two fade sites still use the guarded classes', () => {
    expect(read('src/client/components/ChatArea.tsx'))
      .toContain('bg-gradient-to-t from-[#182533]/90 to-transparent');
    expect(read('src/client/components/AttachmentPreview.tsx'))
      .toContain('bg-gradient-to-t from-[#0E1621] to-transparent');
  });
});
