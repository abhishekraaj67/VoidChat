export const SILENT_PREFIX = '[[SILENT]]';
export const MAX_MESSAGE_UNITS = 2000;
export interface ParsedPrefixes { silent: boolean; forwardedFrom: string | null; body: string }
/** Strip one silent + one forward marker in either order (legacy wire format). */
export function parsePrefixes(text: string): ParsedPrefixes {
  let body = text || ''; let silent = false; let forwardedFrom: string | null = null;
  for (let i = 0; i < 2; i += 1) {
    if (!silent && body.startsWith(SILENT_PREFIX)) { silent = true; body = body.slice(SILENT_PREFIX.length); continue; }
    const fwd: RegExpMatchArray | null = forwardedFrom === null ? body.match(/^\[\[FWD:([^\]]+)\]\]\s?/) : null;
    if (fwd) { forwardedFrom = fwd[1]; body = body.slice(fwd[0].length); continue; }
    break;
  }
  return { silent, forwardedFrom, body };
}
/** Forward wire text, or null when it would overflow (never silently cut the tail). Re-forward keeps the original sender. */
export function buildForward(senderName: string, text: string): string | null {
  const parsed = parsePrefixes(text);
  const from = parsed.forwardedFrom || senderName;
  const out = `[[FWD:${from}]] ${parsed.body}`;
  return out.length <= MAX_MESSAGE_UNITS ? out : null;
}
export function buildSilent(text: string): string | null {
  const out = SILENT_PREFIX + text;
  return out.length <= MAX_MESSAGE_UNITS ? out : null;
}
/** Truncate to a grapheme-cluster boundary within maxUnits UTF-16 units (no lone surrogates / split ZWJ emoji). */
export function truncateToBoundary(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str;
  const seg = (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  let out = '';
  if (seg) {
    for (const part of new seg(undefined, { granularity: 'grapheme' }).segment(str)) {
      if (out.length + part.segment.length > maxUnits) break;
      out += part.segment;
    }
    return out;
  }
  for (const ch of str) { if (out.length + ch.length > maxUnits) break; out += ch; }
  return out;
}
