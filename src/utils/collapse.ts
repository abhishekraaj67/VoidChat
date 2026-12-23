/**
 * Long-message collapse (Abhishek, 23 Dec 2026): long paragraphs
 * collapse automatically in chat with Show more / Show less.
 * Threshold is explicit: over 700 characters OR over 10 lines.
 * Short messages render exactly as before. Attachment Markdown
 * previews (code blocks/tables) are a separate surface and are
 * never collapsed by this rule.
 */
export const COLLAPSE_CHAR_LIMIT = 700;
export const COLLAPSE_LINE_LIMIT = 10;

export function shouldCollapse(text: string | undefined | null): boolean {
  if (!text) return false;
  if (text.length > COLLAPSE_CHAR_LIMIT) return true;
  let lines = 1;
  for (const ch of text) {
    if (ch === '\n') {
      lines += 1;
      if (lines > COLLAPSE_LINE_LIMIT) return true;
    }
  }
  return false;
}
