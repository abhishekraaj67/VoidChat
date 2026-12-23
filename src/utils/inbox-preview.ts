/**
 * Device-local inbox preview: the chat list shows the last message and
 * time of every chat this device has opened, sorted by recent activity
 * (Telegram-style), instead of "Tap to chat" / member counts.
 *
 * Honesty rules:
 * - The server inbox summary (v1.2.29, GET /api/inbox) seeds previews
 *   for joined cloud chats on any device; whichever of server/local
 *   is newer wins, so a fresher local record is never clobbered.
 * - Unread only counts messages that arrived in the open chat while
 *   the tab was hidden; opening/viewing the chat clears it. The
 *   server summary carries no read marker, so cross-chat unread is
 *   never faked from it — the local badge is preserved as-is.
 * - View-once content and deleted messages never land in the preview.
 *
 * Storage is per-account and per-chat
 * (`voidchat-inbox-<username>:<entryKey>`), purged on logout via the
 * USER_PREFIXES list in storage.ts, so a shared browser never shows
 * the previous account's previews. One key per chat (v1.2.26): the
 * old single whole-map key made every tab read-modify-write ALL
 * previews, so two tabs recording different chats could silently
 * drop each other's update (cross-tab lost-update). The legacy
 * whole-map key is still read and merged (newer entry wins) and each
 * chat's legacy entry is scrubbed the first time that chat is
 * written/cleared, so old data migrates without a flag day and a
 * cleared chat can never resurrect from the legacy map.
 */
import { safeGet, safeSet, safeRemove, safeKeys } from './storage.ts';
import { displayParts, truncateToBoundary, maskSpoilers } from './message-text.ts';

export interface InboxPreview {
  /** One-line preview, already prefixed ("You: …" / "Name: …"). */
  text: string;
  /** Timestamp of the last message, for time label + sorting. */
  time: number;
  /** Id of the last message seen, so replays/edits don't recount. */
  lastId: string;
  /** Messages that arrived while the tab was hidden, unseen so far. */
  unread: number;
  /** Server page was full and older unread may exist: badge shows N+. */
  unreadCapped?: boolean;
}

export type InboxPreviewMap = Record<string, InboxPreview>;

export const INBOX_PREVIEW_EVENT = 'voidchat-inbox-preview';
export const INBOX_CLEAR_EVENT = 'voidchat-inbox-clear';
const MAX_ENTRIES = 200;
const MAX_TEXT = 140;

/** Legacy whole-map key (pre-v1.2.26); read-merge + scrub only. */
export function inboxStorageKey(username: string): string {
  return `voidchat-inbox-${username.trim().toLowerCase()}`;
}

function inboxEntryPrefix(username: string): string {
  return `${inboxStorageKey(username)}:`;
}

export function inboxEntryKey(username: string, entryKey: string): string {
  return `${inboxEntryPrefix(username)}${encodeURIComponent(entryKey)}`;
}

/** One stored entry, shape-validated; null when corrupt/wrong-shape. */
function parseEntry(value: unknown): InboxPreview | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.text !== 'string' || typeof v.time !== 'number' || !Number.isFinite(v.time)) return null;
  return {
    text: v.text.slice(0, MAX_TEXT),
    time: v.time,
    lastId: typeof v.lastId === 'string' ? v.lastId : '',
    unread: typeof v.unread === 'number' && Number.isFinite(v.unread)
      ? Math.min(999, Math.max(0, Math.floor(v.unread))) : 0,
  };
}

/** Corrupt/wrong-shape stored JSON must never crash the chat list. */
export function parseInboxPreviews(raw: string | null): InboxPreviewMap {
  try {
    const parsed = JSON.parse(raw || '{}') as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: InboxPreviewMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      const entry = parseEntry(value);
      if (entry) out[key] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

function loadLegacyPreviews(username: string): InboxPreviewMap {
  return parseInboxPreviews(safeGet('local', inboxStorageKey(username)));
}

function loadEntryPreviews(username: string): InboxPreviewMap {
  const prefix = inboxEntryPrefix(username);
  const out: InboxPreviewMap = {};
  for (const key of safeKeys('local', prefix)) {
    let entryKey: string;
    try { entryKey = decodeURIComponent(key.slice(prefix.length)); } catch { continue; }
    if (!entryKey) continue;
    try {
      const entry = parseEntry(JSON.parse(safeGet('local', key) || 'null'));
      if (entry) out[entryKey] = entry;
    } catch { /* corrupt entry skipped, rest of list survives */ }
  }
  return out;
}

export function loadInboxPreviews(username: string): InboxPreviewMap {
  if (!username.trim()) return {};
  const merged = loadLegacyPreviews(username);
  for (const [entryKey, entry] of Object.entries(loadEntryPreviews(username))) {
    // Newer wins; per-entry wins ties (it is the current format, and
    // an equal-time legacy copy is the same write seen twice).
    if (!merged[entryKey] || entry.time >= merged[entryKey].time) merged[entryKey] = entry;
  }
  return merged;
}

/** Current stored entry for one chat (legacy + per-entry merged). */
function loadOnePreview(username: string, entryKey: string): InboxPreview | undefined {
  let perEntry: InboxPreview | null = null;
  try {
    perEntry = parseEntry(JSON.parse(safeGet('local', inboxEntryKey(username, entryKey)) || 'null'));
  } catch { /* corrupt */ }
  const legacy = loadLegacyPreviews(username)[entryKey];
  if (perEntry && legacy) return perEntry.time >= legacy.time ? perEntry : legacy;
  return perEntry ?? legacy;
}

/** Drop one chat from the legacy map; remove the key when it empties. */
function scrubLegacyEntry(username: string, entryKey: string): void {
  const raw = safeGet('local', inboxStorageKey(username));
  if (raw === null) return;
  const legacy = parseInboxPreviews(raw);
  if (!(entryKey in legacy)) return;
  delete legacy[entryKey];
  if (Object.keys(legacy).length === 0) safeRemove('local', inboxStorageKey(username));
  else safeSet('local', inboxStorageKey(username), JSON.stringify(legacy));
}

function emitPreviewEvent(): void {
  try { window.dispatchEvent(new Event(INBOX_PREVIEW_EVENT)); } catch { /* non-browser */ }
}

/** Keep only the most recent chats; prune oldest per-entry keys. */
function pruneEntries(username: string, keepEntryKey: string): void {
  const entries = Object.entries(loadEntryPreviews(username));
  if (entries.length <= MAX_ENTRIES) return;
  entries.sort((a, b) => b[1].time - a[1].time);
  for (const [entryKey] of entries.slice(MAX_ENTRIES)) {
    if (entryKey !== keepEntryKey) safeRemove('local', inboxEntryKey(username, entryKey));
  }
}

/**
 * Write ONE chat's preview. No other chat's key is read or rewritten,
 * so a concurrent tab recording a different chat cannot lose this
 * update (the old whole-map read-modify-write could). Returns false
 * when the write did not land (quota/blocked).
 */
function saveOnePreview(username: string, entryKey: string, entry: InboxPreview): boolean {
  if (!safeSet('local', inboxEntryKey(username, entryKey), JSON.stringify(entry))) return false;
  scrubLegacyEntry(username, entryKey);
  pruneEntries(username, entryKey);
  emitPreviewEvent();
  return true;
}

function removeOnePreview(username: string, entryKey: string): void {
  safeRemove('local', inboxEntryKey(username, entryKey));
  scrubLegacyEntry(username, entryKey);
  emitPreviewEvent();
}

export interface PreviewMessage {
  id: string;
  senderId: string;
  senderName: string;
  text?: string;
  timestamp: number;
  isDeleted?: boolean;
  isViewOnce?: boolean;
  isVoiceNote?: boolean;
  voiceDurationSec?: number;
  attachment?: { name: string; type: string } | null;
  pendingAttachment?: { name: string; type: string } | null;
  forwardedFrom?: string | null;
}

export interface PreviewIdentity { id: string; name: string }

/** Own = same account name. The participant id is per-device and
 *  survives account switches on the same browser, so matching it made
 *  the previous account's messages preview as "You:" (same bug ChatArea
 *  fixed for bubbles). Id is only a fallback when no name is known on
 *  either side — and empty ids must never match: the server inbox seed
 *  passes senderId '' with me.id '', and '' === '' labelled every
 *  server preview "You:" regardless of sender (20 Dec observation). */
export function isOwnPreview(msg: PreviewMessage, me: PreviewIdentity): boolean {
  const myName = me.name.trim().toLowerCase();
  const senderName = msg.senderName.trim().toLowerCase();
  if (myName && senderName) return senderName === myName;
  return Boolean(me.id) && Boolean(msg.senderId) && msg.senderId === me.id;
}

/** One-line label for a message, or null when it must not preview. */
export function previewTextFor(msg: PreviewMessage, me: PreviewIdentity, showSender: boolean): string | null {
  if (msg.isDeleted) return null;
  let body = (msg.text || '').trim();
  body = displayParts(body, msg.forwardedFrom).body.trim();
  if (/^\[\[POLL:/.test(body)) body = '📊 Poll';
  const approval = body.match(/^\[\[APPROVAL:[A-Za-z0-9_-]{1,64}\]\]\s?([\s\S]*)$/);
  if (approval) body = `✅ Approval: ${approval[1].trim() || 'Approval card'}`;
  if (body === '[[STICKER-IMG]]') body = '🖼 Sticker';
  const sticker = body.match(/^\[\[(?:STICKER|GIF)\]\]([\s\S]+)$/);
  if (sticker) body = sticker[1].trim();
  body = maskSpoilers(body);
  const att = msg.attachment || msg.pendingAttachment || null;
  if (msg.isViewOnce) body = '👁 View once';
  else if (msg.isVoiceNote) body = `🎤 Voice message${msg.voiceDurationSec ? ` (${Math.round(msg.voiceDurationSec)}s)` : ''}`;
  else if (!body && att) {
    body = att.type.startsWith('image/') ? '🖼 Photo'
      : att.type.startsWith('video/') ? '🎬 Video'
      : att.type.startsWith('audio/') ? '🎵 Audio'
      : `📎 ${att.name}`;
  } else if (body && att && !att.type.startsWith('image/')) {
    body = `📎 ${body}`;
  }
  if (!body) return null;
  body = truncateToBoundary(body.replace(/\s+/g, ' '), MAX_TEXT);
  if (isOwnPreview(msg, me)) return `You: ${body}`;
  return showSender && msg.senderName ? `${msg.senderName}: ${body}` : body;
}

export type UnreadMode = 'count' | 'preserve' | 'clear';

export interface RecordPreviewOpts {
  showSender: boolean;
  /**
   * Unread handling is three-state, never a boolean: 'count' adds
   * `unreadBy` for genuinely new incoming messages that arrived while
   * the tab was hidden; 'preserve' keeps the badge (hidden tab, edits,
   * replays, reactions — none of those mean the user saw anything);
   * 'clear' is only for a chat actually being viewed. The old boolean
   * wiped the badge on any non-counting update while still hidden.
   */
  unread: UnreadMode;
  /** New incoming messages in this update (burst); default 1, 0 allowed. */
  unreadBy?: number;
  /** Adjustment in 'preserve' mode, e.g. -1 when the counted latest
   *  message was deleted before being seen. */
  unreadDelta?: number;
  /**
   * Allow the preview to move backwards in time. Only for a genuine
   * local regression (latest message deleted / history cleared, so an
   * older message becomes latest again). Without it a stale tab whose
   * timeline ends earlier can never overwrite a newer preview/unread
   * written by another tab (monotonic guard).
   */
  allowRegress?: boolean;
}

/**
 * Record the latest visible message of an opened chat.
 * Returns true when storage changed.
 */
export function recordInboxPreview(
  username: string,
  entryKey: string,
  msg: PreviewMessage,
  me: PreviewIdentity,
  opts: RecordPreviewOpts,
): boolean {
  if (!username.trim() || !entryKey) return false;
  const text = previewTextFor(msg, me, opts.showSender);
  const prev = loadOnePreview(username, entryKey);
  if (!text) {
    // Latest message deleted / not previewable: drop the stale preview
    // only when it pointed at this very message.
    if (prev && prev.lastId === msg.id) {
      removeOnePreview(username, entryKey);
      return true;
    }
    return false;
  }
  const isNew = !prev || prev.lastId !== msg.id;
  // Monotonic guard: an older message never replaces a newer preview
  // (stale tab / out-of-order effect), unless the caller knows the
  // timeline genuinely regressed (delete/clear rollback).
  if (prev && isNew && msg.timestamp < prev.time && !opts.allowRegress) {
    return false;
  }
  const prevUnread = prev?.unread || 0;
  const unread = opts.unread === 'clear' ? 0
    : opts.unread === 'preserve'
      ? Math.min(999, Math.max(0, prevUnread + (opts.unreadDelta || 0)))
      : isNew && !isOwnPreview(msg, me)
        ? Math.min(999, prevUnread + Math.max(0, Math.floor(opts.unreadBy ?? 1)))
        : prevUnread;
  if (prev && prev.text === text && prev.time === msg.timestamp && prev.unread === unread && !isNew) {
    return false;
  }
  return saveOnePreview(username, entryKey, { text, time: msg.timestamp, lastId: msg.id, unread });
}

/** Viewing a chat clears its badge without touching the preview. */
export function clearInboxUnread(username: string, entryKey: string): boolean {
  if (!username.trim() || !entryKey) return false;
  const prev = loadOnePreview(username, entryKey);
  if (!prev || prev.unread === 0) return false;
  return saveOnePreview(username, entryKey, { ...prev, unread: 0 });
}

export interface ServerPreviewSeed { text: string; time: number; lastId: string; unread?: number; unreadCapped?: boolean }

/**
 * Merge server inbox seeds into the device-local map for display:
 * whichever is newer wins per chat, so a message from another device
 * (or a chat never opened here) shows up, and a fresher local preview
 * is never clobbered by a stale server read. Unread comes from the
 * server read marker when the seed carries it (v1.2.30, so reading on
 * one device clears the badge everywhere); without it the local badge
 * is preserved, never invented. Pure — does not persist.
 */
export function withServerInboxPreviews(
  map: InboxPreviewMap,
  server: Record<string, ServerPreviewSeed>,
): InboxPreviewMap {
  let out = map;
  for (const [key, seed] of Object.entries(server)) {
    if (!seed || !seed.text || !seed.time) continue;
    const local = out[key];
    if (local && local.time > seed.time) continue;
    if (out === map) out = { ...map };
    // Same latest message on both sides: the smaller unread wins.
    // A badge cleared by opening the chat here (local 0) must not be
    // resurrected by a stale server seed fetched before the read
    // marker landed, and a badge cleared on another device (seed 0)
    // must clear here too. (Abhishek 2026-12-19: unread tick bahut
    // der baad update ho raha tha.)
    const sameLatest = local && local.time === seed.time && local.lastId === seed.lastId;
    out[key] = { text: seed.text, time: seed.time, lastId: seed.lastId,
      unread: typeof seed.unread === 'number'
        ? (sameLatest ? Math.min(seed.unread, local.unread) : seed.unread)
        : (local?.unread ?? 0),
      unreadCapped: seed.unreadCapped === true && typeof seed.unread === 'number' && seed.unread > 0 };
  }
  return out;
}

/** Saved-only wrapper kept for older callers/tests. */
export function withServerSavedPreview(
  map: InboxPreviewMap,
  server: ServerPreviewSeed | null,
): InboxPreviewMap {
  return server ? withServerInboxPreviews(map, { saved: server }) : map;
}

/** Clear-history/delete-chat: drop the preview entirely (was: stale forever). */
export function clearInboxPreview(username: string, entryKey: string): boolean {
  if (!username.trim() || !entryKey) return false;
  const had = loadOnePreview(username, entryKey) !== undefined;
  if (had) removeOnePreview(username, entryKey);
  try { window.dispatchEvent(new CustomEvent(INBOX_CLEAR_EVENT, { detail: entryKey })); } catch { /* non-browser */ }
  return had;
}
