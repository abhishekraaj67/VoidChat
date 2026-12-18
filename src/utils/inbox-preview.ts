/**
 * Device-local inbox preview: the chat list shows the last message and
 * time of every chat this device has opened, sorted by recent activity
 * (Telegram-style), instead of "Tap to chat" / member counts.
 *
 * Honesty rules:
 * - Only chats actually opened on this device get a preview. There is
 *   no server inbox summary yet, so nothing is invented for chats this
 *   device has never seen.
 * - Unread only counts messages that arrived in the open chat while
 *   the tab was hidden; opening/viewing the chat clears it. Cross-chat
 *   unread needs the server summary (queue item) — never faked here.
 * - View-once content and deleted messages never land in the preview.
 *
 * Storage is per-account (`voidchat-inbox-<username>`) and purged on
 * logout via the USER_PREFIXES list in storage.ts, so a shared browser
 * never shows the previous account's previews.
 */
import { safeGet, safeSet } from './storage.ts';
import { displayParts, truncateToBoundary } from './message-text.ts';

export interface InboxPreview {
  /** One-line preview, already prefixed ("You: …" / "Name: …"). */
  text: string;
  /** Timestamp of the last message, for time label + sorting. */
  time: number;
  /** Id of the last message seen, so replays/edits don't recount. */
  lastId: string;
  /** Messages that arrived while the tab was hidden, unseen so far. */
  unread: number;
}

export type InboxPreviewMap = Record<string, InboxPreview>;

export const INBOX_PREVIEW_EVENT = 'voidchat-inbox-preview';
export const INBOX_CLEAR_EVENT = 'voidchat-inbox-clear';
const MAX_ENTRIES = 200;
const MAX_TEXT = 140;

export function inboxStorageKey(username: string): string {
  return `voidchat-inbox-${username.trim().toLowerCase()}`;
}

/** Corrupt/wrong-shape stored JSON must never crash the chat list. */
export function parseInboxPreviews(raw: string | null): InboxPreviewMap {
  try {
    const parsed = JSON.parse(raw || '{}') as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: InboxPreviewMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue;
      const v = value as Record<string, unknown>;
      if (typeof v.text !== 'string' || typeof v.time !== 'number' || !Number.isFinite(v.time)) continue;
      out[key] = {
        text: v.text.slice(0, MAX_TEXT),
        time: v.time,
        lastId: typeof v.lastId === 'string' ? v.lastId : '',
        unread: typeof v.unread === 'number' && Number.isFinite(v.unread)
          ? Math.min(999, Math.max(0, Math.floor(v.unread))) : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function loadInboxPreviews(username: string): InboxPreviewMap {
  if (!username.trim()) return {};
  return parseInboxPreviews(safeGet('local', inboxStorageKey(username)));
}

function saveInboxPreviews(username: string, map: InboxPreviewMap): void {
  // Keep the most recent chats only; the list never needs old previews.
  const entries = Object.entries(map).sort((a, b) => b[1].time - a[1].time).slice(0, MAX_ENTRIES);
  safeSet('local', inboxStorageKey(username), JSON.stringify(Object.fromEntries(entries)));
  try { window.dispatchEvent(new Event(INBOX_PREVIEW_EVENT)); } catch { /* non-browser */ }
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

/** Own = same participant id, or same account name (stored chats keep
 *  the sender name across devices where the participant id differs). */
export function isOwnPreview(msg: PreviewMessage, me: PreviewIdentity): boolean {
  return msg.senderId === me.id
    || (Boolean(me.name) && msg.senderName.toLowerCase() === me.name.trim().toLowerCase());
}

/** One-line label for a message, or null when it must not preview. */
export function previewTextFor(msg: PreviewMessage, me: PreviewIdentity, showSender: boolean): string | null {
  if (msg.isDeleted) return null;
  let body = (msg.text || '').trim();
  body = displayParts(body, msg.forwardedFrom).body.trim();
  if (/^\[\[POLL:/.test(body)) body = '📊 Poll';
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
  const map = loadInboxPreviews(username);
  const prev = map[entryKey];
  if (!text) {
    // Latest message deleted / not previewable: drop the stale preview
    // only when it pointed at this very message.
    if (prev && prev.lastId === msg.id) {
      delete map[entryKey];
      saveInboxPreviews(username, map);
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
  map[entryKey] = { text, time: msg.timestamp, lastId: msg.id, unread };
  saveInboxPreviews(username, map);
  return true;
}

/** Viewing a chat clears its badge without touching the preview. */
export function clearInboxUnread(username: string, entryKey: string): boolean {
  if (!username.trim() || !entryKey) return false;
  const map = loadInboxPreviews(username);
  if (!map[entryKey] || map[entryKey].unread === 0) return false;
  map[entryKey] = { ...map[entryKey], unread: 0 };
  saveInboxPreviews(username, map);
  return true;
}

/**
 * Merge a server-provided Saved Messages preview into the device-local
 * map for display: whichever is newer wins, so a note saved on another
 * device shows up here, and a fresher local preview is never clobbered
 * by a stale server read. Pure — does not persist (the local record is
 * written when Saved is actually opened on this device).
 */
export function withServerSavedPreview(
  map: InboxPreviewMap,
  server: { text: string; time: number; lastId: string } | null,
): InboxPreviewMap {
  if (!server || !server.text || !server.time) return map;
  const local = map.saved;
  if (local && local.time >= server.time) return map;
  return { ...map, saved: { text: server.text, time: server.time, lastId: server.lastId, unread: local?.unread ?? 0 } };
}

/** Clear-history/delete-chat: drop the preview entirely (was: stale forever). */
export function clearInboxPreview(username: string, entryKey: string): boolean {
  if (!username.trim() || !entryKey) return false;
  const map = loadInboxPreviews(username);
  const had = entryKey in map;
  if (had) { delete map[entryKey]; saveInboxPreviews(username, map); }
  try { window.dispatchEvent(new CustomEvent(INBOX_CLEAR_EVENT, { detail: entryKey })); } catch { /* non-browser */ }
  return had;
}
