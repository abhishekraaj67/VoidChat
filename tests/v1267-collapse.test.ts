import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { shouldCollapse, COLLAPSE_CHAR_LIMIT, COLLAPSE_LINE_LIMIT } from '../src/utils/collapse.ts';

// Long paragraphs collapse automatically (Abhishek order, 23 Dec):
// >700 chars or >10 lines, Show more/less, short messages untouched,
// Long MD/text attachment previews collapse by the same threshold
// since v1.2.79 (Abhishek: preview filled the whole screen).
describe('v1.2.69 long-message collapse', () => {
  it('threshold is explicit: 700 chars / 10 lines', () => {
    expect(COLLAPSE_CHAR_LIMIT).toBe(700);
    expect(COLLAPSE_LINE_LIMIT).toBe(10);
    expect(shouldCollapse('x'.repeat(700))).toBe(false);
    expect(shouldCollapse('x'.repeat(701))).toBe(true);
    expect(shouldCollapse(Array(10).fill('line').join('\n'))).toBe(false);
    expect(shouldCollapse(Array(11).fill('line').join('\n'))).toBe(true);
  });
  it('short/empty messages never collapse', () => {
    expect(shouldCollapse('hello')).toBe(false);
    expect(shouldCollapse('')).toBe(false);
    expect(shouldCollapse(undefined)).toBe(false);
    expect(shouldCollapse(null)).toBe(false);
  });
  it('chat wiring: Show more/less, search match auto-expands', () => {
    const area = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(area).toContain('shouldCollapse(msg.text)');
    expect(area).toContain("'Show less' : 'Show more'");
    expect(area).toContain('aria-expanded={expanded}');
    expect(area).toContain('collapsible(msg, renderSpecialText(msg, roomCode, currentUserName, searchQuery), isSearchMatch)');
    // MD/text preview collapses too since v1.2.79.
    const preview = readFileSync('src/client/components/AttachmentPreview.tsx', 'utf8');
    expect(preview).toContain('shouldCollapse(text)');
  });
});
