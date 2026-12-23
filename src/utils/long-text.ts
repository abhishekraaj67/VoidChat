/**
 * Long-text -> .md file (v1.2.61, owner decision 23 Dec 2026).
 *
 * The 2000-character message limit stays exactly as it is. Text over
 * the limit is never truncated or rejected: the composer offers
 * one-tap "Send as .md file" — the full text rides as a .md
 * attachment (exact original bytes) with a short summary caption.
 */

import { MAX_MESSAGE_UNITS, truncateToBoundary } from './message-text.ts';
import { MAX_ATTACHMENT_BYTES } from './file-types.ts';
import type { EncryptedFileAttachment } from '../types/protocol.ts';

/** Composer hard cap: far above any report, low enough to stay fast.
 *  The real ceiling is the 3 MB attachment limit, checked in bytes. */
export const MAX_COMPOSER_UNITS = 1_000_000;

export const SUMMARY_MAX_UNITS = 140;

/** True when plain text cannot go as a message (2000 cap, silent
 *  prefix counts toward it). 2000 fits, 2001 does not — unchanged. */
export function isOverTextLimit(text: string, silent = false): boolean {
  const limit = silent ? MAX_MESSAGE_UNITS - '[[SILENT]]'.length : MAX_MESSAGE_UNITS;
  return text.trim().length > limit;
}

const stripMdMarkers = (line: string): string => line
  .replace(/^\s{0,3}#{1,6}\s+/, '')
  .replace(/^\s*>\s?/, '')
  .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/(\*\*|__|~~|`)/g, '')
  .replace(/<[^>]*>/g, '')
  .trim();

/** Summary caption suggestion: first heading, else first real line. */
export function suggestSummary(text: string): string {
  const lines = (text || '').split('\n');
  const heading = lines.find((l) => /^\s{0,3}#{1,6}\s+\S/.test(l));
  const first = heading || lines.find((l) => stripMdMarkers(l).length > 0) || '';
  const clean = stripMdMarkers(first).replace(/\s+/g, ' ');
  if (!clean) return 'Long message (Markdown file)';
  return clean.length > SUMMARY_MAX_UNITS
    ? `${truncateToBoundary(clean, SUMMARY_MAX_UNITS - 1).trimEnd()}…`
    : clean;
}

/** report-2026-12-23.md style name from the first heading/line. */
export function markdownFileName(text: string, now = new Date()): string {
  const base = suggestSummary(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const slug = truncateToBoundary(base, 48).replace(/-+$/, '') || 'report';
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${slug}-${y}-${m}-${d}.md`;
}

const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
};

export type MarkdownAttachmentResult =
  | { ok: true; attachment: EncryptedFileAttachment }
  | { ok: false; error: string };

/**
 * Build the .md attachment. Content is the EXACT composer text —
 * no trim, no added heading — so the downloaded file is byte-for-
 * byte what the sender wrote. The 3 MB attachment limit still
 * applies (Batch D owns changing it).
 */
export function buildMarkdownAttachment(text: string, now = new Date()): MarkdownAttachmentResult {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) return { ok: false, error: 'Nothing to send — the message is empty.' };
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      error: `This text is ${(bytes.length / (1024 * 1024)).toFixed(1)} MB — over the 3 MB file limit. Split it into parts and send each as its own .md file.`,
    };
  }
  return {
    ok: true,
    attachment: {
      name: markdownFileName(text, now),
      size: bytes.length,
      type: 'text/markdown',
      dataUrl: `data:text/markdown;base64,${bytesToBase64(bytes)}`,
    },
  };
}

/**
 * Decode a text attachment data URL for preview. Only the first
 * maxBytes are decoded (a 3 MB file must not freeze the chat);
 * `truncated` tells the UI to say the preview is partial.
 */
export function decodeTextDataUrl(
  dataUrl: string,
  maxBytes = 64 * 1024,
): { text: string; truncated: boolean } | null {
  const m = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/.exec((dataUrl || '').trim());
  if (!m) return null;
  const b64 = m[1];
  const maxB64 = Math.floor(maxBytes / 3) * 4;
  const slice = b64.length > maxB64 ? b64.slice(0, maxB64) : b64;
  try {
    const bin = atob(slice);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return {
      text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
      truncated: b64.length > maxB64,
    };
  } catch {
    return null;
  }
}
