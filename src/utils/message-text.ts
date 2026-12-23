export const SILENT_PREFIX = '[[SILENT]]';
export const MAX_MESSAGE_UNITS = 2000;
/** Forwarded-from names are account/display names: same cap as senderName. */
export const MAX_FORWARDED_FROM = 60;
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
/**
 * Structured forwarded-from (FWD migration): new stored messages carry
 * `forwardedFrom` as a field, never as a `[[FWD:name]]` text prefix, so
 * typing the marker cannot spoof the "Forwarded from" label.
 * Tri-state everywhere the field travels:
 * - string: forwarded, this is the claimed origin name (sanitized).
 * - null: new-era message, definitely not forwarded — any `[[FWD:` in
 *   the text is literal user text and renders as-is.
 * - undefined: legacy message from before the field existed — fall back
 *   to parsing the old text prefix so old forwards still render.
 */
export type ForwardedFrom = string | null | undefined;
/** Clean a claimed origin name, or null when it is not a usable name. */
export function sanitizeForwardedFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned || Array.from(cleaned).length > MAX_FORWARDED_FROM) return null;
  return cleaned;
}
/** Normalize an untrusted wire/storage value to the tri-state above:
 * a valid name stays, explicit null stays null, anything else (absent
 * legacy field, garbage) is undefined = legacy/unknown. */
export function normalizeForwardedFrom(value: unknown): ForwardedFrom {
  if (value === null) return null;
  return sanitizeForwardedFrom(value) ?? undefined;
}
/**
 * Display parts for one message. Structured era (forwardedFrom is a
 * string or null): label comes only from the field; only the silent
 * prefix is stripped from the body (silent stays a prefix — typing it
 * is the same choice as the silent-send button, no attribution harm).
 * Legacy (undefined): old prefix parsing, both marker orders.
 */
export function displayParts(text: string, forwardedFrom: ForwardedFrom): ParsedPrefixes {
  const raw = text || '';
  if (forwardedFrom === undefined) return parsePrefixes(raw);
  const silent = raw.startsWith(SILENT_PREFIX);
  return {
    silent,
    forwardedFrom: sanitizeForwardedFrom(forwardedFrom),
    body: silent ? raw.slice(SILENT_PREFIX.length) : raw,
  };
}
/**
 * True when plain text starts with a typed forward marker (either
 * marker order the legacy renderer would honour). Server rejects this
 * on new posts/edits like the poll marker; mid-text discussion of the
 * marker stays allowed.
 */
export function hasTypedForwardMarker(text: string): boolean {
  const raw = text || '';
  const rest = raw.startsWith(SILENT_PREFIX) ? raw.slice(SILENT_PREFIX.length) : raw;
  return /^\[\[FWD:/.test(rest);
}
/**
 * True when plain text would render as a poll card: a typed [[POLL:
 * marker at the start, optionally behind one [[SILENT]] prefix (the
 * renderer strips silent first, so [[SILENT]][[POLL:id]] used to
 * bypass every server guard and spoof a live poll — v1.2.50).
 * Mid-text discussion of the marker stays allowed.
 */
export function hasTypedPollMarker(text: string): boolean {
  const raw = text || '';
  const rest = raw.startsWith(SILENT_PREFIX) ? raw.slice(SILENT_PREFIX.length) : raw;
  return /^\[\[POLL:/.test(rest);
}
/** Same guard for approval cards (v1.2.59): [[APPROVAL:id]] is minted
 *  only by the server (/approval); a typed one would spoof a card. */
export function hasTypedApprovalMarker(text: string): boolean {
  const raw = text || '';
  const rest = raw.startsWith(SILENT_PREFIX) ? raw.slice(SILENT_PREFIX.length) : raw;
  return /^\[\[APPROVAL:/.test(rest);
}
export interface ForwardPayload { forwardedFrom: string; body: string }
/**
 * Build a structured forward, or null when the body would overflow
 * (never silently cut the tail). Re-forward keeps the original sender:
 * structured field first, then the legacy text prefix, then the
 * immediate sender. A forwarded poll forwards its question text, not
 * the poll marker (the poll itself lives in the source room).
 */
export function buildForward(
  senderName: string,
  text: string,
  existingForwardedFrom?: ForwardedFrom,
): ForwardPayload | null {
  const parsed = displayParts(text, existingForwardedFrom);
  const from = sanitizeForwardedFrom(parsed.forwardedFrom) || sanitizeForwardedFrom(senderName);
  if (!from) return null;
  let body = parsed.body;
  const poll = body.match(/^\[\[(?:POLL|APPROVAL):[A-Za-z0-9_-]{1,64}\]\]\s?([\s\S]*)$/);
  if (poll) body = poll[1];
  if (!body.trim() || body.length > MAX_MESSAGE_UNITS) return null;
  return { forwardedFrom: from, body };
}
/** Quote snippet for a reply: visible body only — silent/forward
 *  markers stripped, poll keeps its question, sticker/GIF keep the
 *  emoji, so a quote never shows raw [[...]] markers. */
export function replySnippet(text: string, forwardedFrom?: ForwardedFrom): string {
  let body = displayParts(text || '', forwardedFrom).body.trim();
  const poll = body.match(/^\[\[(?:POLL|APPROVAL):[A-Za-z0-9_-]{1,64}\]\]\s?([\s\S]*)$/);
  if (poll) body = poll[1].trim() || 'Poll';
  if (body === '[[STICKER-IMG]]') body = 'Sticker';
  const sticker = body.match(/^\[\[(?:STICKER|GIF)\]\]([\s\S]+)$/);
  if (sticker) body = sticker[1].trim();
  return truncateToBoundary(maskSpoilers(body), 160);
}
/** Split keeping inline-code segments (odd indexes) untouched: spoiler
 *  markers inside `code` are literal text, exactly as the renderer
 *  treats them, so masking/search/link scans must not touch them. */
function mapOutsideCode(text: string, fn: (part: string) => string): string {
  return text.split(/(`[^`\n]+`)/g).map((part, i) => (i % 2 === 1 ? part : fn(part))).join('');
}

/** Spoiler content replaced by a label: previews, pinned bar and reply
 *  quotes are plain text, so ||secret|| there leaked the secret in full
 *  (chat-list preview, pin bar, quote) while the bubble hid it. */
export function maskSpoilers(text: string): string {
  return mapOutsideCode(text || '', (part) => part.replace(/\|\|[^|]+\|\|/g, 'Spoiler'));
}

/**
 * Text in-chat search may match: the visible body only. Raw text matched
 * invisible wire markers (searching "silent" found every silent message,
 * "poll" every poll) and hidden spoiler content, whose highlight then
 * revealed it. Poll keeps its question, sticker/GIF their emoji, the
 * forwarded-from label is visible so it stays searchable; formatting
 * markers themselves are not words the reader can see.
 */
export function searchableText(text: string, forwardedFrom?: ForwardedFrom): string {
  const parsed = displayParts(text || '', forwardedFrom);
  let body = parsed.body;
  const poll = body.match(/^\[\[(?:POLL|APPROVAL):[A-Za-z0-9_-]{1,64}\]\]\s?([\s\S]*)$/);
  if (poll) body = poll[1];
  if (body.trim() === '[[STICKER-IMG]]') body = 'sticker';
  const sticker = body.match(/^\[\[(?:STICKER|GIF)\]\]([\s\S]+)$/);
  if (sticker) body = sticker[1];
  body = mapOutsideCode(body, (part) => part
    .replace(/\|\|[^|]+\|\|/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^\*\n]+)\*/g, '$1'));
  body = body.replace(/`([^`\n]+)`/g, '$1');
  return parsed.forwardedFrom ? `${body} ${parsed.forwardedFrom}` : body;
}

/**
 * First URL the link card may show: visible body only, never a URL
 * hidden inside a spoiler or inline code (the card printed it in full
 * under the bubble), never a poll/sticker marker body. Trailing
 * punctuation is trimmed and only http/https passes.
 */
export function firstVisibleUrl(text: string, forwardedFrom?: ForwardedFrom): string | null {
  const body = displayParts(text || '', forwardedFrom).body;
  if (/^\[\[(?:POLL:|APPROVAL:|STICKER\]\]|STICKER-IMG\]\]|GIF\]\])/.test(body)) return null;
  const visible = mapOutsideCode(body, (part) => part.replace(/\|\|[^|]+\|\|/g, ' '))
    .replace(/`[^`\n]+`/g, ' ');
  const match = visible.match(/https?:\/\/[^\s<>"'`]+/);
  if (!match) return null;
  let url = match[0];
  const trailing = url.match(/[.,;:!?)}\]"'>|]+$/);
  if (trailing) {
    let cut = trailing[0];
    if (cut.endsWith(')')) {
      const head = url.slice(0, -cut.length);
      const open = (head.match(/\(/g) || []).length;
      const close = (head.match(/\)/g) || []).length;
      if (open > close) cut = cut.slice(0, -1);
    }
    url = url.slice(0, url.length - cut.length);
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : null;
  } catch { return null; }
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
