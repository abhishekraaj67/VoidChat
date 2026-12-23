import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseMarkdown, inlineText } from '../src/utils/markdown.ts';
import { shouldCollapse } from '../src/utils/collapse.ts';

// v1.2.79: MD table preview + compact collapsible file card.
// Abhishek's screenshot (23 Dec 17:29 IST): a Hindi script table in
// the preview crushed its columns on mobile and split words letter
// by letter (कथावाचक -> कथावा/चक), and the preview bubble filled
// the whole screen. Fix: table scrolls sideways with a readable
// column minimum and normal word-break; the file card is compact
// on one side; long previews start collapsed with Show more/less.
const read = (f: string) => readFileSync(f, 'utf8');

describe('md table preview + compact file card v1.2.79', () => {
  it('parses the Hindi script table intact', () => {
    const blocks = parseMarkdown([
      '| समय | वाचक | संवाद | दृश्य |',
      '|---|---|---|---|',
      '| 2.0–8.6 | कथावाचक | रात के बारह बजकर बावन मिनट थे | घड़ी में 12:52 |',
    ].join('\n'));
    const table = blocks.find((b) => b.kind === 'table');
    expect(table?.kind).toBe('table');
    if (table?.kind === 'table') {
      expect(table.head).toHaveLength(4);
      expect(inlineText(table.rows[0][1])).toBe('कथावाचक');
    }
  });

  it('table scrolls sideways, columns keep a minimum, words never split per letter', () => {
    const preview = read('src/client/components/AttachmentPreview.tsx');
    // Scroll box + content-sized table (not crushed to bubble width)
    expect(preview).toContain('max-w-full overflow-x-auto overscroll-x-contain');
    expect(preview).toContain('w-max min-w-full');
    expect(preview).not.toContain('<table className="w-full');
    // Readable column floor/cap on header and body cells
    expect(preview).toContain('min-w-[5.5rem] max-w-[13rem]');
    // Normal word-break; the letter-splitting anywhere wrap is gone
    // from table cells
    expect(preview).toContain('[word-break:normal] [overflow-wrap:break-word]');
    const tableSection = preview.slice(preview.indexOf("case 'table'"), preview.indexOf('default: return null'));
    expect(tableSection).not.toContain('overflow-wrap:anywhere');
    expect(tableSection).not.toContain('whitespace-nowrap');
  });

  it('long preview collapses with Show more/less, short preview has no button', () => {
    const preview = read('src/client/components/AttachmentPreview.tsx');
    expect(preview).toContain('CollapsiblePreview');
    expect(preview).toContain('shouldCollapse(text)');
    expect(preview).toContain("collapsed ? 'max-h-36 overflow-hidden'");
    expect(preview).toContain("'max-h-80 overflow-y-auto overflow-x-hidden'");
    expect(preview).toContain("expanded ? 'Show less' : 'Show more'");
    expect(preview).toContain('aria-expanded={expanded}');
    expect(preview).toContain('data-no-longpress="true"');
    // Both Markdown and plain-text previews use it
    expect(preview).toContain('<CollapsiblePreview text={decoded.text} md>');
    expect(preview).toContain('<CollapsiblePreview text={decoded.text}>');
    // Same threshold as long messages
    expect(shouldCollapse('x'.repeat(701))).toBe(true);
    expect(shouldCollapse('short preview')).toBe(false);
  });

  it('file card is compact and one-sided, name truncates to one line', () => {
    const chat = read('src/client/components/ChatArea.tsx');
    // File bubbles narrower than text bubbles on mobile
    expect(chat).toContain("isFile && !isStickerImg ? 'max-w-[85%] sm:max-w-[65%]'");
    // Card itself capped so a wide table cannot stretch it full-screen
    expect(chat).toContain('w-full max-w-[320px] sm:max-w-[400px]');
    expect(chat).toContain('font-semibold text-[#FFFFFF] truncate" title={attachment.name}');
  });

  it('version sync', () => {
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.80'");
    expect(read('package.json')).toContain('"version": "1.2.80"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.80');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.80'");
  });
});
