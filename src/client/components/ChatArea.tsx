
import React, { useEffect, useRef, useState } from 'react';
import { displayParts, firstVisibleUrl } from '../../utils/message-text.ts';
import { TimelineItem, ChatMessage } from '../../types/protocol.ts';
import { formatTimestamp, formatFileSize, formatCallDuration } from '../../utils/format.ts';
import { MessageActionMenu } from './MessageActionMenu.tsx';
import { VoiceNotePlayer } from './VoiceNotePlayer.tsx';
import { PollCard } from './PollCard.tsx';
import { ApprovalCard } from './ApprovalCard.tsx';
import { AttachmentPreview } from './AttachmentPreview.tsx';
import { LinkPreviewCard } from './LinkPreviewCard.tsx';
import { renderFormattedMessageText } from '../../utils/textFormatter.tsx';
import { useLongPress } from '../../hooks/useLongPress.ts';
import { useBackClose } from '../../hooks/useBackClose.ts';
import { receiptInfoRows } from '../../utils/receipts.ts';
import { shouldCollapse } from '../../utils/collapse.ts';
import {
  isStickerImageBody, loadStickerState, saveStickerState, toggleFavorite,
  addStickerToPack, createPack, validateStickerFile, type Sticker,
} from '../../utils/stickers.ts';
import {
  Lock,
  ShieldCheck,
  MessageSquare,
  Paperclip,
  Download,
  File,
  FileText,
  FileCode,
  FileArchive,
  Image as ImageIcon,
  Pin,
  Eye,
  EyeOff,
  CornerDownRight,
  Ban,
  Clock,
  Check,
  CheckCheck,
  AlertCircle,
  Info,
  ChevronDown,
  Forward,
  MoreHorizontal,
} from 'lucide-react';

interface ChatAreaProps {
  timeline: TimelineItem[];
  currentUserId: string;
  isEncrypted: boolean;
  peerTyping: string | null;
  searchQuery?: string;
  activeMatchMessageId?: string | null;
  onReply: (message: ChatMessage) => void;
  onReact: (messageId: string, emoji: string) => void;
  onEdit: (message: ChatMessage) => void;
  onPin: (messageId: string, isPinned: boolean) => void;
  onDeleteForMe: (messageId: string) => void;
  onDeleteForEveryone: (messageId: string) => void;
  onOpenViewOnce: (imageUrl: string, senderName: string, messageId: string) => void;
  onRetry?: (messageId: string) => void;
  onRetryAttachment?: (messageId: string) => void;
  onControlUpload?: (messageId: string, action: 'pause' | 'resume' | 'cancel') => void;
  onBlockSender?: (senderId: string) => void;
  onReportSender?: (senderName: string, messageId: string) => void;
  suppressEmptyState?: boolean;
  /** First history page still loading: show a loading row, never the false empty state. */
  historyLoading?: boolean;
  roomCode?: string;
  currentUserName?: string;
  onForward?: (message: ChatMessage) => void;
  chatKind?: 'chat' | 'channel' | 'saved';
  chatTitle?: string;
  hasMoreHistory?: boolean;
  loadingOlderHistory?: boolean;
  onLoadOlder?: () => Promise<void>;
  /** participantId -> display name, for Message info in encrypted rooms. */
  participantNames?: Record<string, string>;
}

function getFileIcon(filename: string, mimeType: string) {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  if (mimeType.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
    return <ImageIcon className="w-5 h-5 text-[#3390EC]" />;
  }
  if (['ts', 'tsx', 'js', 'jsx', 'json', 'py', 'rs', 'go', 'html', 'css', 'c', 'cpp', 'sh', 'sql'].includes(ext)) {
    return <FileCode className="w-5 h-5 text-emerald-400" />;
  }
  if (['zip', 'tar', 'gz', 'rar', '7z'].includes(ext)) {
    return <FileArchive className="w-5 h-5 text-amber-400" />;
  }
  if (['pdf', 'txt', 'md', 'doc', 'docx', 'rtf'].includes(ext) || mimeType.startsWith('text/')) {
    return <FileText className="w-5 h-5 text-cyan-400" />;
  }
  return <File className="w-5 h-5 text-[#8B9BAB]" />;
}


function renderSpecialText(msg: ChatMessage, roomCode: string, username: string, searchQuery?: string): React.ReactNode {
  const text = msg.text || '';
  // Forward label comes from the structured field on new messages
  // (legacy prefix only when the field is absent), so a typed [[FWD:
  // marker renders as literal text, never as attribution.
  const parsed = displayParts(text, msg.forwardedFrom);
  const body = parsed.body;
  const prefix = <>{parsed.silent && <span title="Silent message">🔕 </span>}{parsed.forwardedFrom && <span className="block text-[11px] text-[#6AB3F3] italic">Forwarded from {parsed.forwardedFrom}</span>}</>;
  // Marker UI only for exact structured shapes our own composer emits;
  // anything else renders as plain text so typed markers can't spoof UI.
  // A forwarded poll is question text (buildForward strips the marker),
  // so a poll marker with a forward label is never a live poll card.
  const poll = parsed.forwardedFrom ? null : body.match(/^\[\[POLL:([A-Za-z0-9_-]{1,64})\]\](\s[\s\S]*)?$/);
  if (poll) return <>{prefix}<PollCard roomCode={roomCode} pollId={poll[1]} username={username} /></>;
  const approval = parsed.forwardedFrom ? null : body.match(/^\[\[APPROVAL:([A-Za-z0-9_-]{1,64})\]\](\s[\s\S]*)?$/);
  if (approval) return <>{prefix}<ApprovalCard roomCode={roomCode} approvalId={approval[1]} username={username} /></>;
  const sticker = body.match(/^\[\[STICKER\]\](\p{Extended_Pictographic}\uFE0F?)$/u);
  if (sticker) return <>{prefix}<span className="text-6xl leading-none">{sticker[1]}</span></>;
  const gif = body.match(/^\[\[GIF\]\](\p{Extended_Pictographic}\uFE0F?)$/u);
  if (gif) return <>{prefix}<span className="inline-block text-6xl leading-none animate-bounce" title="GIF">{gif[1]}</span></>;
  return <>{prefix}{renderFormattedMessageText(body, searchQuery)}</>;
}

const SENDER_COLORS = ['#E17076', '#E5A76B', '#A695E7', '#7BC862', '#65AADD', '#EE7AAE', '#6EC9CB'];
const senderColor = (name: string) => SENDER_COLORS[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % SENDER_COLORS.length];
const dayLabel = (ts: number) => {
  const d = new Date(ts); const now = new Date();
  const same = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, now)) return 'Today';
  if (same(d, new Date(now.getTime() - 86400000))) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
};
const isEmojiOnly = (t: string) => {
  const clean = (t || '').trim();
  return clean.length > 0 && clean.length <= 12 && !/[A-Za-z0-9]/.test(clean) && /\p{Extended_Pictographic}/u.test(clean);
};

const DeliveryStatus = React.memo(function DeliveryStatus({
  msg,
  onRetry,
}: {
  msg: ChatMessage;
  onRetry?: (messageId: string) => void;
}) {
  if (msg.status === 'sending') {
    return <Clock className="w-3 h-3 text-[#8B9BAB] animate-pulse" aria-label="Sending — queued, will send automatically when online" />;
  }
  if (msg.status === 'read') {
    return <CheckCheck className="w-3.5 h-3.5 text-[#3390EC]" aria-label="Read by everyone" />;
  }
  if (msg.status === 'delivered') {
    return <CheckCheck className="w-3.5 h-3.5 text-[#A9BCCB]" aria-label="Delivered to everyone" />;
  }
  if (msg.status === 'partial' || msg.status === 'failed') {
    const label = msg.status === 'partial' ? 'Partially delivered. Click to retry the rest.' : 'Sending failed. Click to retry.';
    return onRetry ? (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRetry(msg.id);
        }}
        className="inline-flex items-center gap-0.5 text-rose-400 hover:text-rose-300 text-[10px] hover:underline cursor-pointer"
        title={label}
      >
        <AlertCircle className="w-3 h-3" />
        <span>{msg.status === 'partial' ? 'Retry rest' : 'Retry'}</span>
      </button>
    ) : (
      <AlertCircle className="w-3 h-3 text-rose-400" aria-label={label} />
    );
  }
  return <Check className="w-3.5 h-3.5 text-[#A9BCCB]" aria-label="Sent to server" />;
});

export const ChatArea: React.FC<ChatAreaProps> = ({
  timeline,
  currentUserId,
  isEncrypted,
  peerTyping,
  searchQuery,
  activeMatchMessageId,
  onReply,
  onReact,
  onEdit,
  onPin,
  onDeleteForMe,
  onDeleteForEveryone,
  onOpenViewOnce,
  onRetry,
  onRetryAttachment,
  onControlUpload,
  onBlockSender,
  onReportSender,
  suppressEmptyState,
  historyLoading,
  roomCode = '',
  currentUserName = '',
  onForward,
  chatKind = 'chat',
  chatTitle = '',
  hasMoreHistory = false,
  loadingOlderHistory = false,
  onLoadOlder,
  participantNames = {},
}) => {
  const [activeActionMenuId, setActiveActionMenuId] = React.useState<string | null>(null);
  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  // Long messages collapse automatically (v1.2.67); per-message
  // expand state, search match auto-expands so the highlight shows.
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [stickerMenuId, setStickerMenuId] = useState<string | null>(null);
  const [stickerNote, setStickerNote] = useState('');
  // Save a received sticker into my favorites / a pack (v1.2.74).
  const saveReceivedSticker = async (msg: ChatMessage, where: 'favorite' | 'pack') => {
    const att = msg.attachment;
    if (!att) return;
    let dataUrl = att.dataUrl;
    if (!dataUrl && att.streamUrl) {
      try {
        const blob = await (await fetch(att.streamUrl)).blob();
        dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('read failed'));
          reader.readAsDataURL(blob);
        });
      } catch { /* handled below */ }
    }
    const sticker: Sticker = {
      id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'image', name: att.name, type: att.type, size: att.size, dataUrl,
    };
    const err = !dataUrl ? 'Sticker has not loaded yet — try again in a moment.'
      : validateStickerFile({ name: att.name, type: att.type, size: att.size });
    if (err) { setStickerNote(err); return; }
    let state = loadStickerState(currentUserName);
    if (where === 'favorite') {
      state = toggleFavorite(state, sticker);
    } else {
      let pack = state.packs.find((pk) => pk.id !== 'starter');
      if (!pack) {
        const made = createPack(state, 'My stickers');
        state = made.state;
        pack = state.packs[state.packs.length - 1];
      }
      state = addStickerToPack(state, pack.id, sticker);
    }
    setStickerNote(saveStickerState(currentUserName, state)
      ? (where === 'favorite' ? 'Saved to favorites.' : 'Saved to pack.')
      : 'Device storage is full — sticker not saved.');
    setStickerMenuId(null);
  };
  const collapsible = (msg: ChatMessage, node: React.ReactNode, forceExpand = false): React.ReactNode => {
    if (!shouldCollapse(msg.text)) return node;
    const expanded = forceExpand || expandedIds.has(msg.id);
    return (
      <span className="block">
        <span className={expanded ? 'block' : 'block max-h-40 overflow-hidden relative'}>
          {node}
          {!expanded && <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[#182533]/90 to-transparent pointer-events-none" />}
        </span>
        <button type="button" aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            setExpandedIds((prev) => {
              const next = new Set(prev);
              if (next.has(msg.id)) next.delete(msg.id); else next.add(msg.id);
              return next;
            });
          }}
          className="mt-1 text-xs font-medium text-[#6AB3F3] hover:underline cursor-pointer">
          {expanded ? 'Show less' : 'Show more'}
        </button>
      </span>
    );
  };
  // Touch path to message actions: press-and-hold any bubble (text,
  // file/media, voice, poll, approval, view-once). Buttons/links are
  // pressable too — the hook swallows the release click, so holding
  // Download / vote / play opens the action sheet instead of firing
  // that control. Only real text-entry controls are excluded.
  const longPress = useLongPress({ onLongPress: (id) => setActiveActionMenuId(id) });
  // Mobile Back closes the open menu instead of leaving the chat.
  useBackClose(activeActionMenuId !== null, () => setActiveActionMenuId(null));
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const [showScrollDown, setShowScrollDown] = useState(false);
  // Opening a chat must land on the latest message (v1.2.49).
  // ChatArea is not remounted on a desktop chat switch, so a
  // nearBottom=false earned reading history in the previous chat
  // used to suppress auto-scroll in the next one, landing it
  // mid-history with only the scroll-down button as a clue; and a
  // smooth scroll on first load could be interrupted by the next
  // timeline update (history page, typing, pins). Pin to the
  // bottom instantly on open/switch until the user scrolls up.
  const pinToBottomRef = useRef(true);
  // Highest scrollTop seen since the pin armed. Unpin must measure
  // CUMULATIVE upward travel from here: comparing consecutive scroll
  // events missed slow drags/trackpad tails (<=4px per event), so the
  // pin stayed armed deep in history and the next typing/reaction
  // yanked the reader to the bottom (v1.2.52).
  const maxScrollTopRef = useRef(0);
  // Last timeline message id seen by the auto-scroll effect: only a
  // NEW own message may re-pin. Without this, peer typing toggling
  // (or a reaction/edit/prepend) re-ran the effect with the last
  // message still ours and yanked history readers to the bottom.
  const prevLastIdRef = useRef<string | null>(null);
  useEffect(() => {
    pinToBottomRef.current = true;
    nearBottomRef.current = true;
    maxScrollTopRef.current = 0;
    prevLastIdRef.current = null;
    setShowScrollDown(false);
  }, [roomCode]);


  // Close action toolbar on outside press. pointerdown (not
  // mousedown) so touch outside-taps close too; the keyboard "..."
  // trigger is excluded or its own press would close-then-reopen.
  useEffect(() => {
    const handleClickOutside = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.message-action-wrapper') && !target.closest('.message-bubble-target') && !target.closest('.message-actions-trigger')) {
        setActiveActionMenuId(null);
      }
    };
    document.addEventListener('pointerdown', handleClickOutside);
    return () => document.removeEventListener('pointerdown', handleClickOutside);
  }, []);

  // Escape closes the toolbar and returns focus to its "..." trigger.
  useEffect(() => {
    if (!activeActionMenuId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const id = activeActionMenuId;
      setActiveActionMenuId(null);
      document.querySelector<HTMLElement>(`[data-msg-actions="${CSS.escape(id)}"]`)?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [activeActionMenuId]);

  // Auto-scroll only when already near the bottom (or the new message is
  // our own); never yank the view away while reading history.
  useEffect(() => {
    const last = timeline[timeline.length - 1];
    const lastId = last?.kind === 'message' ? last.id : null;
    const lastIsOwn = last?.kind === 'message' && (currentUserName
      ? last.senderName.toLowerCase() === currentUserName.toLowerCase()
      : last.senderId === currentUserId);
    const isNewOwn = Boolean(lastIsOwn && lastId !== prevLastIdRef.current);
    prevLastIdRef.current = lastId;
    if (searchQuery) return;
    if (isNewOwn) pinToBottomRef.current = true;
    if (pinToBottomRef.current || nearBottomRef.current || isNewOwn) {
      // Instant while pinned (chat open / own send): a smooth
      // scroll here is what left chats stranded mid-history when
      // the next timeline update cancelled it. Re-pin next frame
      // so late layout (images, voice players, pins) cannot drift
      // the landing spot either.
      const behavior = pinToBottomRef.current ? 'auto' : 'smooth';
      bottomRef.current?.scrollIntoView({ behavior });
      if (pinToBottomRef.current) {
        requestAnimationFrame(() => {
          if (pinToBottomRef.current) bottomRef.current?.scrollIntoView({ behavior: 'auto' });
        });
      }
    }
  }, [timeline, peerTyping, searchQuery, currentUserId, currentUserName, roomCode]);

  // Software keyboard open/close resizes the visual viewport; if the
  // reader was at the bottom, keep the last message above the composer
  // instead of leaving it hidden behind the keyboard.
  useEffect(() => {
    const onViewportResize = () => {
      if (!pinToBottomRef.current && !nearBottomRef.current) return;
      requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ behavior: 'auto' }));
    };
    window.visualViewport?.addEventListener('resize', onViewportResize);
    return () => window.visualViewport?.removeEventListener('resize', onViewportResize);
  }, []);

  // Scroll to active search match
  useEffect(() => {
    if (activeMatchMessageId) {
      pinToBottomRef.current = false;
      const el = document.getElementById(`msg-container-${activeMatchMessageId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [activeMatchMessageId]);

  // Reply-quote jump: the quoted original may sit in an older history
  // page that is not loaded yet — tapping used to do nothing at all.
  // Load older pages (bounded) until it renders; if it still is not
  // there, say so instead of a silent dead click.
  const [jumpNote, setJumpNote] = useState('');
  const jumpNoteTimer = useRef<number | undefined>(undefined);
  const jumpingRef = useRef(false);
  const hasMoreRef = useRef(hasMoreHistory);
  hasMoreRef.current = hasMoreHistory;
  const onLoadOlderRef = useRef(onLoadOlder);
  onLoadOlderRef.current = onLoadOlder;
  const showJumpNote = (text: string) => {
    window.clearTimeout(jumpNoteTimer.current);
    setJumpNote(text);
    if (text) jumpNoteTimer.current = window.setTimeout(() => setJumpNote(''), 5000);
  };
  const scrollToMessage = async (messageId: string) => {
    if (!messageId || jumpingRef.current) return;
    pinToBottomRef.current = false;
    const find = () => document.getElementById(`msg-container-${messageId}`);
    let el = find();
    if (!el && onLoadOlderRef.current) {
      jumpingRef.current = true;
      showJumpNote('Loading the original message…');
      try {
        for (let page = 0; page < 5 && !el && hasMoreRef.current; page++) {
          await onLoadOlderRef.current();
          // Let the prepended page render before looking again.
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          el = find();
        }
      } catch { /* fall through to the not-found note */ }
      jumpingRef.current = false;
    }
    if (el) {
      showJumpNote('');
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('ring-2', 'ring-[#3390EC]', 'bg-[#3390EC]/10');
      setTimeout(() => {
        el.classList.remove('ring-2', 'ring-[#3390EC]', 'bg-[#3390EC]/10');
      }, 1500);
    } else {
      showJumpNote(hasMoreRef.current
        ? 'Original message is further up — scroll up to load more history, then select the quote again.'
        : 'Original message could not be found — it may have been deleted.');
    }
  };

  // Scroll-load older history near the top, preserving the reading
  // position: capture height before the prepend, then shift scrollTop
  // by the added height once the new page has rendered.
  const loadOlderPreservingScroll = React.useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || !onLoadOlder) return;
    const prevHeight = el.scrollHeight;
    const prevTop = el.scrollTop;
    void onLoadOlder().then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const node = scrollContainerRef.current;
        if (node) node.scrollTop = prevTop + (node.scrollHeight - prevHeight);
      }));
    });
  }, [onLoadOlder]);

  // Short content (few visible messages but older pages exist) never
  // fires a scroll event — load until the viewport can scroll.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !hasMoreHistory || loadingOlderHistory || searchQuery) return;
    if (timeline.length > 0 && el.scrollHeight <= el.clientHeight + 40) loadOlderPreservingScroll();
  }, [timeline, hasMoreHistory, loadingOlderHistory, searchQuery, loadOlderPreservingScroll]);

  // Check if there are actual active chat messages (excluding system notices & deleted items)
  const hasChatMessages = timeline.some(
    (item) => item.kind === 'message' && !(item as ChatMessage).isDeleted
  );

  return (
    <div
      id="chat-area"
      ref={scrollContainerRef}
      onScroll={() => {
        const el = scrollContainerRef.current;
        if (el) {
          const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
          // User scrolling up away from the bottom releases the
          // open-chat pin; programmatic pinning only ever moves
          // scrollTop down, and older-page prepends shift it down
          // too, so neither can unpin by accident.
          if (el.scrollTop > maxScrollTopRef.current) maxScrollTopRef.current = el.scrollTop;
          if (maxScrollTopRef.current - el.scrollTop > 4 && distance > 160) {
            pinToBottomRef.current = false;
          }
          nearBottomRef.current = distance < 160;
          setShowScrollDown(distance > 320);
          if (el.scrollTop < 120 && hasMoreHistory && !loadingOlderHistory) {
            loadOlderPreservingScroll();
          }
        }
      }}
      className="flex-1 overflow-y-auto overflow-x-hidden px-3 py-3 sm:px-6 md:px-12 sm:py-5 text-sm font-sans select-text flex flex-col"
    >
      {historyLoading && timeline.length === 0 && (
        <div className="my-auto flex items-center justify-center py-10 text-center" role="status" aria-label="Loading messages">
          <span className="text-sm text-[#8B9BAB]">Loading messages…</span>
        </div>
      )}

      {/* Empty state — shown when there are 0 real chat messages */}
      {!hasChatMessages && timeline.length === 0 && !suppressEmptyState && (
        <div
          id="empty-chat-state"
          className="my-auto flex flex-col items-center justify-center py-10 sm:py-16 text-center select-none animate-in fade-in duration-200"
        >
          <div className="w-10 h-10 rounded-xl bg-[#17212B] border border-[#242F3D] flex items-center justify-center text-[#8B9BAB] mb-3 shadow-xs">
            <MessageSquare className="w-4 h-4 text-[#3390EC]/70" />
          </div>
          <p className="text-[15px] font-medium text-white">
            No messages yet
          </p>
          <p className="text-sm text-[#8B9BAB] mt-1">
            Send a message to start chatting.
          </p>
        </div>
      )}

      {(loadingOlderHistory || (hasMoreHistory && timeline.length > 0)) && (
        <div className="flex justify-center py-2" role="status" aria-label={loadingOlderHistory ? 'Loading older messages' : 'Older messages available'}>
          <span className="text-xs text-[#8B9BAB]">{loadingOlderHistory ? 'Loading older messages…' : 'Scroll up for older messages'}</span>
        </div>
      )}

      {jumpNote && (
        <div className="sticky top-0 z-10 flex justify-center py-1" role="status">
          <span className="text-xs text-[#6AB3F3] bg-[#17212B] border border-[#242F3D] rounded-full px-3 py-1 shadow">{jumpNote}</span>
        </div>
      )}

      {timeline.map((item, index) => {
        if (item.kind === 'system') {
          return (
            <div
              key={item.id}
              className="flex items-center justify-center gap-2 my-2 py-1 text-xs text-[#8B9BAB]"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-[#242F3D]"></span>
              <span className="text-center">{item.content}</span>
              <span className="text-[10px] text-[#8B9BAB]/70">
                {formatTimestamp(item.timestamp)}
              </span>
            </div>
          );
        }

        const msg = item as ChatMessage;
        const isChannel = chatKind === 'channel';
        // Own = authenticated username only. senderId is a per-device
        // participantId that survives account switches on the same
        // browser, so it made the previous account's messages look own.
        const isOwn = !isChannel && (currentUserName ? msg.senderName.toLowerCase() === currentUserName.toLowerCase() : msg.senderId === currentUserId);
        // Channel posts stay left-aligned, but the owner can still
        // edit/delete their own post.
        const canManageOwn = currentUserName ? msg.senderName.toLowerCase() === currentUserName.toLowerCase() : isOwn;
        const prevTs = index > 0 ? timeline[index - 1].timestamp : 0;
        const newDay = !prevTs || dayLabel(prevTs) !== dayLabel(msg.timestamp) || new Date(prevTs).getDate() !== new Date(msg.timestamp).getDate();
        const nextItem = index < timeline.length - 1 ? timeline[index + 1] : null;
        const nextSameSender = Boolean(nextItem && nextItem.kind === 'message' && (nextItem as ChatMessage).senderId === msg.senderId && Math.abs((nextItem as ChatMessage).timestamp - msg.timestamp) < 5 * 60 * 1000);
        const emojiOnly = !msg.attachment && !msg.replyTo && isEmojiOnly(msg.text || '');
        const isFile = Boolean(msg.attachment);
        const isStickerImg = Boolean(msg.attachment?.type.startsWith('image/')
          && isStickerImageBody(displayParts(msg.text || '', msg.forwardedFrom).body));
        const attachment = msg.attachment;
        const isImage = attachment?.type.startsWith('image/');
        const fileKindLabel = isImage ? 'Photo'
          : attachment?.type.startsWith('video/') ? 'Video'
          : attachment?.type.startsWith('audio/') ? 'Audio' : 'File';
        const ext = attachment?.name.split('.').pop()?.toUpperCase() || 'FILE';
        const isSearchMatch = activeMatchMessageId === msg.id;

        // Grouping & Spacing calculation:
        // Consecutive messages from the same sender within 5 mins have tight 6px spacing without repeated sender header.
        const prevItem = index > 0 ? timeline[index - 1] : null;
        const isConsecutive =
          prevItem &&
          prevItem.kind === 'message' &&
          (prevItem as ChatMessage).senderId === msg.senderId &&
          Math.abs(msg.timestamp - (prevItem as ChatMessage).timestamp) < 5 * 60 * 1000 &&
          !msg.isPinned &&
          !(prevItem as ChatMessage).isPinned;

        // Deleted Message View
        if (msg.isDeleted) {
          return (
            <div
              key={msg.id}
              id={`msg-container-${msg.id}`}
              className={`flex flex-col ${
              isOwn ? 'items-end' : 'items-start'
            } max-w-3xl mx-auto w-full ${
              isConsecutive ? 'mt-1' : 'mt-3 sm:mt-4'
            }`}
            >
              {!isConsecutive && (
                <div className="flex items-center gap-2 mb-1 px-1 text-[11px] text-[#8B9BAB] select-none">
                  <span className="tc-sender-name font-semibold" style={{ '--sender': isOwn ? '#6AB3F3' : '#e5a76b' } as React.CSSProperties}>
                    {msg.senderName}
                  </span>
                  <span>·</span>
                  <span>{formatTimestamp(msg.timestamp)}</span>
                </div>
              )}
              <div className={`px-3.5 py-2 rounded-xl bg-[#0E1621]/60 border border-[#242F3D]/50 text-xs italic text-[#8B9BAB] flex items-center gap-2 w-fit max-w-[85%] sm:max-w-[65%] ${isOwn ? 'self-end' : 'self-start'}`}>
                <Ban className="w-3.5 h-3.5 text-[#8B9BAB]/60" />
                <span>This message was deleted</span>
                <button
                  type="button"
                  onClick={() => onDeleteForMe(msg.id)}
                  className="not-italic text-[#3390EC] hover:underline cursor-pointer ml-1"
                >
                  Remove
                </button>
                {!isOwn && onBlockSender && (
                  <button
                    type="button"
                    onClick={() => onBlockSender(msg.senderId)}
                    className="not-italic text-rose-400 hover:underline cursor-pointer"
                  >
                    Block
                  </button>
                )}
              </div>
            </div>
          );
        }

        // Calculate active user reactions
        const userReactions = Object.entries(msg.reactions || {})
          .filter(([_, users]) => users.includes(currentUserId)
            || (currentUserName ? users.includes(currentUserName.toLowerCase()) : false))
          .map(([emoji]) => emoji);

        return (
          <React.Fragment key={msg.id}>
          {newDay && (
            <div className="flex justify-center my-3" aria-label={dayLabel(msg.timestamp)}>
              <span className="rounded-full bg-[#17212B]/90 px-3 py-1 text-[13px] font-medium text-white shadow-sm">{dayLabel(msg.timestamp)}</span>
            </div>
          )}
          <div
            id={`msg-container-${msg.id}`}
            onMouseEnter={() => setHoveredId(msg.id)}
            onMouseLeave={() => setHoveredId((h) => (h === msg.id ? null : h))}
            {...longPress.bind(msg.id, 'input,textarea,select,[data-no-longpress]')}
            onContextMenu={(e) => {
              e.preventDefault();
              longPress.bind(msg.id).onContextMenu();
              setActiveActionMenuId(msg.id);
            }}
            data-msg-contextmenu="true"
            className={`tc-longpress flex flex-col ${
              isOwn ? 'items-end' : 'items-start'
            } max-w-3xl mx-auto w-full group relative transition-all rounded-xl ${
              isConsecutive ? 'mt-1' : 'mt-3 sm:mt-4'
            } ${isSearchMatch ? 'ring-2 ring-[#3390EC] p-1 bg-[#3390EC]/5' : ''}`}
          >
            {/* Message body: w-fit ensures bubble size matches content, max-w ensures it doesn't exceed viewport fraction.
                IMPORTANT: No min-w-0 here — that would starve the bubble of natural content width inside a flex column,
                causing short words like 'hi' or 'hello' to wrap character-by-character. */}
            {/* One max-w only: a second max-w-full here silently won the
                cascade and every long bubble spanned the full row, so
                own and incoming both looked left/full-width. self-end/
                self-start pins the side even if the row alignment
                changes; flex-col + items-* keeps the bubble on its own
                side when the reply quote above it is wider. */}
            <div className={`relative w-fit flex flex-col ${isOwn ? 'self-end items-end' : 'self-start items-start'} ${isChannel ? 'max-w-[88%] sm:max-w-[75%] min-w-[min(240px,88%)]' : isFile && !isStickerImg ? 'max-w-[85%] sm:max-w-[65%]' : 'max-w-[85%] sm:max-w-[65%]'}`}>
                {/* Quoted Reply Preview (if message is a reply) */}
                {msg.replyTo && (
                  <div
                    role="button" tabIndex={0} aria-label="Jump to replied message"
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); scrollToMessage(msg.replyTo!.messageId || msg.replyTo!.id); } }}
                    onClick={(e) => {
                      e.stopPropagation();
                      scrollToMessage(msg.replyTo!.messageId || msg.replyTo!.id);
                    }}
                    className={`mb-1.5 p-2 rounded-lg text-xs border-l-2 border-l-[#3390EC] border border-[#242F3D] cursor-pointer hover:bg-[#202B36] transition-colors max-w-full ${
                      isOwn ? 'bg-[#182533]' : 'bg-[#0E1621]'
                    }`}
                    title="Click to jump to replied message"
                  >
                    <div className="flex items-center gap-1 text-[11px] text-[#3390EC] font-semibold mb-0.5">
                      <CornerDownRight className="w-3 h-3" />
                      <span>{msg.replyTo.senderName}</span>
                    </div>
                    <div className="text-[#8B9BAB] truncate text-[11px]">
                      {msg.replyTo.snippet || (msg.replyTo.fileName ? `[File] ${msg.replyTo.fileName}` : '[Media]')}
                    </div>
                  </div>
                )}

              {/* VOICE NOTE PLAYER */}
              {msg.isVoiceNote && attachment?.dataUrl ? (
                <div id={`chat-voicenote-${msg.id}`} className="space-y-1">
                  <VoiceNotePlayer
                    dataUrl={attachment.dataUrl}
                    durationSec={msg.voiceDurationSec}
                    isOwn={isOwn}
                    isViewOnce={msg.isViewOnce}
                    isViewed={msg.isViewed}
                    onViewOnceDestroy={() => {
                      if (!msg.isViewed && onOpenViewOnce) {
                        onOpenViewOnce(attachment.dataUrl, msg.senderName, msg.id);
                      }
                    }}
                  />
                  {msg.text && (
                    <div className="mt-1.5 text-xs text-[#FFFFFF] [overflow-wrap:anywhere] [word-break:normal] whitespace-pre-wrap">
                      {collapsible(msg, renderSpecialText(msg, roomCode, currentUserName, searchQuery), isSearchMatch)}
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-1 mt-1 text-[10px] text-[#8B9BAB] select-none pr-1">
                    <span>{formatTimestamp(msg.timestamp)}</span>
                    {isOwn && (
                      <span className="inline-flex items-center ml-0.5">
                        <DeliveryStatus msg={msg} onRetry={onRetry} />
                      </span>
                    )}
                  </div>
                </div>
              ) : msg.isViewOnce ? (
                <div
                  id={`chat-viewonce-${msg.id}`}
                  role={!isOwn && !msg.isViewed ? 'button' : undefined}
                  tabIndex={!isOwn && !msg.isViewed ? 0 : undefined}
                  aria-label={!isOwn && !msg.isViewed ? 'View once photo, select to view' : undefined}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !isOwn && !msg.isViewed && attachment?.dataUrl) {
                      e.preventDefault();
                      onOpenViewOnce(attachment.dataUrl, msg.senderName, msg.id);
                    }
                  }}
                  className={`p-3 sm:p-3.5 rounded-2xl text-xs w-full transition-all border ${
                    msg.isViewed
                      ? 'bg-[#17212B] border-[#242F3D] text-[#8B9BAB]'
                      : 'bg-[#182533] border-[#3390EC]/40 hover:border-[#3390EC]/70 text-[#FFFFFF] shadow-md cursor-pointer'
                  }`}
                  onClick={() => {
                    if (!isOwn && !msg.isViewed && attachment?.dataUrl) {
                      onOpenViewOnce(attachment.dataUrl, msg.senderName, msg.id);
                    }
                  }}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold text-xs shrink-0 ${
                        msg.isViewed
                          ? 'bg-[#17212B] text-[#8B9BAB] border border-[#242F3D]'
                          : 'bg-[#3390EC]/20 text-[#3390EC] border border-[#3390EC]/40'
                      }`}
                    >
                      {msg.isViewed ? <EyeOff className="w-4 h-4" /> : '1×'}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-xs text-[#FFFFFF]">
                        {msg.isViewed ? 'Photo' : 'Photo'}
                      </div>
                      <div className="text-[11px] text-[#8B9BAB] mt-0.5 leading-tight">
                        {msg.isViewed
                          ? isOwn
                            ? 'Opened'
                            : 'Opened'
                          : isOwn
                          ? 'Photo sent'
                          : 'Select to view'}
                      </div>
                    </div>
                  </div>

                  {msg.text && (
                    <div className="mt-2.5 pt-2 border-t border-[#242F3D] text-xs text-[#FFFFFF] font-sans [overflow-wrap:anywhere] [word-break:normal] whitespace-pre-wrap">
                      {collapsible(msg, renderSpecialText(msg, roomCode, currentUserName, searchQuery), isSearchMatch)}
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-1 mt-2 text-[10px] text-[#8B9BAB] select-none">
                    <span>{formatTimestamp(msg.timestamp)}</span>
                    {isOwn && (
                      <span className="inline-flex items-center ml-0.5">
                        {msg.isViewed ? (
                          <CheckCheck className="w-3 h-3 text-[#3390EC]" aria-label="Viewed by peer" />
                        ) : (
                          <DeliveryStatus msg={msg} onRetry={onRetry} />
                        )}
                      </span>
                    )}
                  </div>
                </div>
              ) : isStickerImg && attachment ? (
                /* Sticker: big image, no bubble background (Telegram style). */
                <div className="w-fit max-w-full" id={`chat-sticker-${msg.id}`}>
                  <img
                    src={attachment.streamUrl || attachment.dataUrl}
                    alt={attachment.name || 'sticker'}
                    className="w-44 h-44 sm:w-52 sm:h-52 object-contain select-none cursor-pointer"
                    draggable={false}
                    title="Sticker — tap for favorite / save to pack, long-press for reply and reactions"
                    onClick={() => setStickerMenuId((prev) => (prev === msg.id ? null : msg.id))}
                  />
                  {stickerMenuId === msg.id && (
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[12px]" role="menu" aria-label="Sticker options">
                      <button type="button" role="menuitem" className="min-h-11 px-3.5 py-2 rounded-full bg-[#182533] border border-[#242F3D] text-[#6AB3F3] hover:underline cursor-pointer"
                        onClick={() => void saveReceivedSticker(msg, 'favorite')}>☆ Add to favorites</button>
                      <button type="button" role="menuitem" className="min-h-11 px-3.5 py-2 rounded-full bg-[#182533] border border-[#242F3D] text-[#6AB3F3] hover:underline cursor-pointer"
                        onClick={() => void saveReceivedSticker(msg, 'pack')}>Save to pack</button>
                    </div>
                  )}
                  {stickerNote && stickerMenuId === null && (
                    <div role="status" className="mt-1 text-[11px] text-[#6AB3F3]">{stickerNote}</div>
                  )}
                  <div className="mt-0.5 rounded-full bg-[#17212B]/80 px-2 py-0.5 text-white/85 w-fit ml-auto flex items-center gap-1 text-xs select-none">
                    <span>{formatTimestamp(msg.timestamp)}</span>
                    {isOwn && <DeliveryStatus msg={msg} onRetry={onRetry} />}
                  </div>
                </div>
              ) : msg.pendingAttachment && !attachment ? (
                /* Stored attachment still downloading / failed: name+size
                   stay visible, failure offers Retry (never empty bubble). */
                <div className="rounded-2xl text-sm w-full p-3 sm:p-3.5 bg-[#182533] border border-[#242F3D] text-[#FFFFFF]" role="alert" aria-live={msg.attachmentLoadFailed ? 'assertive' : 'polite'}>
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-[#242F3D] flex items-center justify-center shrink-0">
                      {getFileIcon(msg.pendingAttachment.name, msg.pendingAttachment.type)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs sm:text-sm font-semibold [overflow-wrap:anywhere]" title={msg.pendingAttachment.name}>{msg.pendingAttachment.name}</div>
                      <div className="text-[11px] text-[#8B9BAB]">{formatFileSize(msg.pendingAttachment.size)}</div>
                    </div>
                  </div>
                  {msg.attachmentLoadFailed ? (
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="text-xs text-red-400">Failed to load attachment.</span>
                      <button type="button" onClick={() => onRetryAttachment && onRetryAttachment(msg.id)} className="min-h-11 px-3.5 py-2 rounded-full bg-[#242F3D] border border-[#3390EC]/30 text-sm text-[#3390EC] cursor-pointer shrink-0">Retry</button>
                    </div>
                  ) : (
                    <div className="mt-2 text-xs text-[#8B9BAB]" aria-live="polite">Loading attachment…</div>
                  )}
                  {msg.text && <div className="mt-2.5 pt-2 border-t border-[#242F3D] text-xs sm:text-sm whitespace-pre-wrap">{collapsible(msg, renderSpecialText(msg, roomCode, currentUserName, searchQuery), isSearchMatch)}</div>}
                  <div className="flex items-center justify-end gap-1 mt-2 text-[10px] text-[#8B9BAB] select-none">
                    <span>{formatTimestamp(msg.timestamp)}</span>
                    {isOwn && <span className="inline-flex items-center ml-0.5"><DeliveryStatus msg={msg} onRetry={onRetry} /></span>}
                  </div>
                </div>
              ) : isFile && attachment ? (
                /* Encrypted File Attachment Card */
                <div
                  id={`chat-attachment-${msg.id}`}
                  className={`rounded-2xl text-sm leading-relaxed w-full max-w-[320px] sm:max-w-[400px] transition-all p-3 sm:p-3.5 ${
                    isOwn
                      ? 'bg-[#182533] border border-[#3390EC]/40 text-[#FFFFFF] shadow-sm ring-1 ring-[#3390EC]/10'
                      : 'bg-[#182533] border border-[#242F3D] hover:border-[#3390EC]/40 text-[#FFFFFF] shadow-sm'
                  }`}
                >
                  {/* File Header */}
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-[#242F3D] border border-[#242F3D] flex items-center justify-center shrink-0">
                      {getFileIcon(attachment.name, attachment.type)}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="text-xs sm:text-sm font-semibold text-[#FFFFFF] truncate" title={attachment.name}>
                        {attachment.name}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 text-[11px] text-[#8B9BAB]">
                        <span>{formatFileSize(attachment.size)}</span>
                        {attachment.durationSec ? <><span>·</span><span>{formatCallDuration(attachment.durationSec)}</span></> : null}
                        <span>·</span>
                        <span className="uppercase text-[9px] px-1 py-0.2 rounded bg-[#242F3D] text-[#3390EC] border border-[#242F3D]">
                          {ext}
                        </span>
                      </div>
                    </div>

                    {/* Download Button */}
                    <a
                      id={`download-attachment-${msg.id}`}
                      href={attachment.streamUrl ? `${attachment.streamUrl}${attachment.streamUrl.includes('?') ? '&' : '?'}download=1` : attachment.dataUrl}
                      download={attachment.name.replace(/[\\/]/g, '_')}
                      className="min-w-11 min-h-11 px-3 py-2 rounded-full bg-[#242F3D] hover:bg-[#2B3A4D] border border-[#3390EC]/30 hover:border-[#3390EC]/60 text-sm text-[#3390EC] flex items-center justify-center gap-1.5 transition-colors shrink-0 cursor-pointer shadow-xs"
                      title="Download"
                      aria-label={`Download ${attachment.name}`}
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span className="hidden md:inline">Download</span>
                    </a>
                  </div>

                  {/* In-chat preview: image/video/audio, safe Markdown,
                      plain-text/code, PDF open; office/archive files
                      say plainly that they download to open. */}
                  <AttachmentPreview attachment={attachment} />

                  {/* Bundle: remaining files, same message + caption */}
                  {(msg.attachments?.length ?? 0) > 1 && msg.attachments!.slice(1).map((extra, extraIdx) => (
                    <div key={`${extra.name}-${extraIdx}`} className="mt-3 pt-3 border-t border-[#242F3D]">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-lg bg-[#242F3D] border border-[#242F3D] flex items-center justify-center shrink-0">
                          {getFileIcon(extra.name, extra.type)}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs sm:text-sm font-semibold text-[#FFFFFF] truncate" title={extra.name}>{extra.name}</div>
                          <div className="mt-0.5 text-[11px] text-[#8B9BAB]">
                            {formatFileSize(extra.size)}{extra.durationSec ? ` \u00b7 ${formatCallDuration(extra.durationSec)}` : ''}
                          </div>
                        </div>
                        <a href={extra.streamUrl ? `${extra.streamUrl}${extra.streamUrl.includes('?') ? '&' : '?'}download=1` : extra.dataUrl}
                          download={extra.name.replace(/[\\/]/g, '_')}
                          className="min-w-11 min-h-11 px-3 py-2 rounded-full bg-[#242F3D] hover:bg-[#2B3A4D] border border-[#3390EC]/30 text-sm text-[#3390EC] flex items-center justify-center gap-1.5 shrink-0 cursor-pointer"
                          title="Download" aria-label={`Download ${extra.name}`}>
                          <Download className="w-3.5 h-3.5" />
                          <span className="hidden md:inline">Download</span>
                        </a>
                      </div>
                      <AttachmentPreview attachment={extra} />
                    </div>
                  ))}

                  {msg.uploadProgress && msg.status !== 'sent' && msg.status !== 'delivered' && msg.status !== 'read' && (
                    <div className="mt-2.5" aria-live="polite">
                      <div className="h-1.5 rounded-full bg-[#242F3D] overflow-hidden" role="progressbar"
                        aria-valuemin={0} aria-valuemax={100}
                        aria-valuenow={msg.uploadProgress.totalBytes ? Math.round((msg.uploadProgress.sentBytes / msg.uploadProgress.totalBytes) * 100) : 0}
                        aria-label={`Uploading ${attachment.name}`}>
                        <div className="h-full bg-[#3390EC] transition-all"
                          style={{ width: `${msg.uploadProgress.totalBytes ? Math.min(100, (msg.uploadProgress.sentBytes / msg.uploadProgress.totalBytes) * 100) : 0}%` }} />
                      </div>
                      <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[#8B9BAB]">
                        <span>
                          {msg.uploadProgress.state === 'paused' ? 'Paused'
                            : msg.uploadProgress.state === 'failed' ? 'Upload failed \u2014 Retry resumes it'
                            : 'Uploading'} {formatFileSize(msg.uploadProgress.sentBytes)} / {formatFileSize(msg.uploadProgress.totalBytes)}
                          {msg.uploadProgress.totalBytes ? ` (${Math.round((msg.uploadProgress.sentBytes / msg.uploadProgress.totalBytes) * 100)}%)` : ''}
                        </span>
                        {onControlUpload && msg.uploadProgress.state === 'uploading' && (
                          <button type="button" onClick={() => onControlUpload(msg.id, 'pause')}
                            className="text-[#6AB3F3] hover:underline cursor-pointer">Pause</button>
                        )}
                        {onControlUpload && msg.uploadProgress.state === 'paused' && (
                          <button type="button" onClick={() => onControlUpload(msg.id, 'resume')}
                            className="text-[#6AB3F3] hover:underline cursor-pointer">Resume</button>
                        )}
                        {onControlUpload && (
                          <button type="button" onClick={() => onControlUpload(msg.id, 'cancel')}
                            className="text-rose-400 hover:underline cursor-pointer">Cancel</button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Caption */}
                  {msg.text && (
                    <div className="mt-2.5 pt-2 border-t border-[#242F3D] text-xs sm:text-sm text-[#FFFFFF] [overflow-wrap:anywhere] [word-break:normal] whitespace-pre-wrap selection:bg-[#3390EC]/30">
                      {collapsible(msg, renderSpecialText(msg, roomCode, currentUserName, searchQuery), isSearchMatch)}
                    </div>
                  )}

                  {/* Footer Pill */}
                  <div className="mt-2.5 pt-1.5 border-t border-[#242F3D]/60 flex items-center justify-between text-[10px] text-[#8B9BAB]">
                    <span className="flex items-center gap-1">
                      {isEncrypted ? (
                        <><Lock className="w-3 h-3 text-[#3390EC]" /><span>{`Encrypted ${fileKindLabel.toLowerCase()}`}</span></>
                      ) : (
                        <span>{(msg.attachments?.length ?? 0) > 1 ? `${msg.attachments!.length} files` : fileKindLabel}</span>
                      )}
                    </span>
                    <div className="flex items-center gap-1">
                      <span>{formatTimestamp(msg.timestamp)}</span>
                      {isOwn && (
                        <span className="inline-flex items-center ml-0.5">
                          <DeliveryStatus msg={msg} onRetry={onRetry} />
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                /* Standard Text Message Bubble */
                <div
                  id={`chat-text-${msg.id}`}
                  onClick={() => setActiveActionMenuId((prev) => (prev === msg.id ? null : msg.id))}
                  className={`message-bubble-target w-fit max-w-full transition-all cursor-pointer sm:cursor-default ${
                    emojiOnly
                      ? 'px-1 py-0.5 bg-transparent shadow-none'
                      : `px-3 py-1.5 sm:px-3.5 sm:py-2 shadow-sm text-white ${isOwn ? 'bg-[#2B5278]' : 'bg-[#182533]'} rounded-2xl ${
                          isOwn
                            ? `${isConsecutive ? 'rounded-tr-md' : ''} ${nextSameSender ? 'rounded-br-md' : 'rounded-br-[4px]'}`
                            : `${isConsecutive ? 'rounded-tl-md' : ''} ${nextSameSender ? 'rounded-bl-md' : 'rounded-bl-[4px]'}`
                        }`
                  }`}
                >
                  {!isConsecutive && !emojiOnly && (isChannel || !isOwn) && (
                    <div className="tc-sender-name text-[13px] font-medium leading-4 mb-0.5 truncate max-w-full" title={msg.senderName} style={{ '--sender': isChannel ? '#6AB3F3' : senderColor(msg.senderName) } as React.CSSProperties}>{isChannel ? (chatTitle || msg.senderName) : msg.senderName}</div>
                  )}
                  {/* Message Text: word-break:normal prevents breaking short words character-by-character; overflow-wrap:anywhere safely wraps long URLs */}
                  <div className={`[overflow-wrap:anywhere] [word-break:normal] whitespace-pre-wrap selection:bg-[#3390EC]/30 font-sans ${emojiOnly ? 'text-[44px] leading-[1.15]' : ''}`}>
                    {collapsible(msg, renderSpecialText(msg, roomCode, currentUserName, searchQuery), isSearchMatch)}
                  </div>
                  {(() => { const url = firstVisibleUrl(msg.text || '', msg.forwardedFrom); if (!url) return null;
                    return <LinkPreviewCard url={url} />; })()}

                  {/* Bubble Footer: Timestamp & Delivery Status */}
                  <div className={`flex items-center justify-end gap-1 text-xs select-none ${emojiOnly ? 'mt-0.5 rounded-full bg-[#17212B]/80 px-2 py-0.5 text-white/85 w-fit ml-auto' : 'mt-0.5 -mb-0.5 text-white/55'}`}>
                    {msg.isEdited && <span className="italic mr-0.5">(edited)</span>}
                    {msg.isPinned && (
                      <span className="flex items-center gap-0.5 text-[#3390EC] font-semibold mr-0.5">
                        <Pin className="w-2.5 h-2.5 fill-[#3390EC]/20" />
                      </span>
                    )}
                                        <span>{formatTimestamp(msg.timestamp)}</span>

                    {/* Delivery receipts */}
                    {isOwn && (
                      <span className="inline-flex items-center ml-0.5" id={`msg-status-${msg.id}`}>
                        <DeliveryStatus msg={msg} onRetry={onRetry} />
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* Desktop hover keeps the compact toolbar. Any explicit
                  open (long-press, right-click, tap, keyboard) gets the
                  labelled sheet, fixed inside the viewport so the last
                  message can never hide it under the composer. */}
              {(hoveredId === msg.id || activeActionMenuId === msg.id) && (
              <div
                className={`message-action-wrapper z-30 transition-all duration-150 ${
                  activeActionMenuId === msg.id
                    ? ''
                    : `hidden md:block md:absolute ${index === 0 ? 'md:top-1' : 'md:-top-5'} ${isOwn ? 'md:right-0' : 'md:left-0'} opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto`
                }`}
              >
                <MessageActionMenu
                  messageId={msg.id}
                  senderId={msg.senderId}
                  senderName={msg.senderName}
                  text={msg.text}
                  isFile={isFile}
                  fileName={attachment?.name}
                  isViewOnce={msg.isViewOnce}
                  isPinned={msg.isPinned}
                  isOwn={canManageOwn}
                  isDeleted={msg.isDeleted}
                  userReactions={userReactions}
                  sentAt={msg.timestamp}
                  infoRows={canManageOwn ? receiptInfoRows(msg.receiptOthers || [], msg.receipts).map((row) => ({
                    user: participantNames[row.user] || row.user,
                    deliveredAt: row.deliveredAt,
                    readAt: row.readAt,
                  })) : undefined}
                  onEngage={() => setActiveActionMenuId(msg.id)}
                  presentation={activeActionMenuId === msg.id ? 'sheet' : 'toolbar'}
                  onClose={() => setActiveActionMenuId(null)}
                  extraActions={isStickerImg ? [
                    { label: 'Add sticker to favorites', onClick: () => void saveReceivedSticker(msg, 'favorite') },
                    { label: 'Save sticker to pack', onClick: () => void saveReceivedSticker(msg, 'pack') },
                  ] : undefined}
                  onReply={() => {
                    setActiveActionMenuId(null);
                    onReply(msg);
                  }}
                  onReact={(emoji) => {
                    setActiveActionMenuId(null);
                    onReact(msg.id, emoji);
                  }}
                  onEdit={canManageOwn && !isFile && !msg.isViewOnce ? () => {
                    setActiveActionMenuId(null);
                    onEdit(msg);
                  } : undefined}
                  onPin={() => {
                    setActiveActionMenuId(null);
                    onPin(msg.id, !msg.isPinned);
                  }}
                  onForward={onForward ? () => { setActiveActionMenuId(null); onForward(msg); } : undefined}
                  onDeleteForMe={() => {
                    setActiveActionMenuId(null);
                    onDeleteForMe(msg.id);
                  }}
                  onDeleteForEveryone={canManageOwn ? () => {
                    setActiveActionMenuId(null);
                    onDeleteForEveryone(msg.id);
                  } : undefined}
                  onBlockSender={onBlockSender ? () => {
                    setActiveActionMenuId(null);
                    onBlockSender(msg.senderId);
                  } : undefined}
                  onReportSender={onReportSender ? () => {
                    setActiveActionMenuId(null);
                    onReportSender(msg.senderName, msg.id);
                  } : undefined}
                />
              </div>
              )}
            </div>

            {/* Keyboard-accessible "..." fallback trigger: sr-only unless keyboard-focused
                so it never duplicates MessageActionMenu's visible "..." button or steals taps. */}
            {!msg.isDeleted && (
              <button type="button" aria-label="Message actions" title="Message actions"
                aria-haspopup="menu" aria-expanded={activeActionMenuId === msg.id}
                data-msg-actions={msg.id}
                onClick={() => setActiveActionMenuId((cur) => (cur === msg.id ? null : msg.id))}
                onKeyDown={(e) => {
                  if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                    e.preventDefault();
                    setActiveActionMenuId(msg.id);
                  }
                }}
                className={`message-actions-trigger sr-only focus:not-sr-only focus:absolute focus:bottom-9 ${isOwn ? 'focus:-left-9' : 'focus:-right-9'} focus:z-30 w-8 h-8 rounded-full bg-[#17212B] text-[#8B9BAB] hover:text-white hover:bg-[#202B36] flex items-center justify-center cursor-pointer`}>
                <MoreHorizontal className="w-4 h-4" />
              </button>
            )}
            {onForward && !msg.isDeleted && (
              <button type="button" aria-label="Forward" title="Forward"
                onClick={() => onForward(msg)}
                className={`hidden md:flex absolute bottom-0 ${isOwn ? '-left-9' : '-right-9'} w-8 h-8 rounded-full bg-[#17212B] text-[#8B9BAB] hover:text-white hover:bg-[#202B36] items-center justify-center cursor-pointer opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus:opacity-100 focus-visible:opacity-100 focus:pointer-events-auto transition-opacity`}>
                <Forward className="w-4 h-4" />
              </button>
            )}
            {/* Reaction Pills Below Bubble */}
            {msg.reactions && Object.keys(msg.reactions).length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 mt-1 relative z-10 px-1">
                {Object.entries(msg.reactions).map(([emoji, userIds]) => {
                  const hasReacted = userIds.includes(currentUserId)
                    || (currentUserName ? userIds.includes(currentUserName.toLowerCase()) : false);
                  return (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => onReact(msg.id, emoji)}
                      aria-pressed={hasReacted}
                      aria-label={`${emoji}, ${userIds.length} reaction${userIds.length > 1 ? 's' : ''}${hasReacted ? ', including yours' : ''}`}
                      className={`inline-flex min-h-11 items-center gap-1.5 px-3 py-2 rounded-full text-sm transition-colors cursor-pointer ${
                        hasReacted
                          ? 'bg-[#2B5278] border border-[#3390EC]/70 text-white'
                          : 'bg-[#17212B] border border-black/40 text-white/85 hover:bg-[#202B36]'
                      }`}
                      title={`${userIds.length} reaction${userIds.length > 1 ? 's' : ''}`}
                    >
                      <span>{emoji}</span>
                      <span className="text-xs font-semibold">{userIds.length}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          </React.Fragment>
        );
      })}

      {/* Typing Indicator */}
      {peerTyping && (
        <div className="max-w-3xl mx-auto w-full flex items-center gap-2 text-[13px] text-[#8B9BAB] px-1 py-1 mt-2 tc-fade-up" role="status" aria-live="polite">
          <div className="flex items-center gap-1 bg-[#182533] px-3 py-2 rounded-2xl rounded-bl-[4px] shadow-sm">
            <span className="tc-typing-dot w-1.5 h-1.5 rounded-full bg-[#8B9BAB]"></span>
            <span className="tc-typing-dot w-1.5 h-1.5 rounded-full bg-[#8B9BAB]" style={{ animationDelay: '200ms' }}></span>
            <span className="tc-typing-dot w-1.5 h-1.5 rounded-full bg-[#8B9BAB]" style={{ animationDelay: '400ms' }}></span>
            <span className="text-white/85 font-medium ml-1.5">{peerTyping}</span>
            <span>is typing…</span>
          </div>
        </div>
      )}

      <div ref={bottomRef} />
      {showScrollDown && (
        <div className="sticky bottom-3 z-20 flex justify-end max-w-3xl mx-auto w-full pointer-events-none">
          <button type="button" aria-label="Scroll to latest messages"
            onClick={() => { pinToBottomRef.current = true; nearBottomRef.current = true; setShowScrollDown(false); bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }}
            className="pointer-events-auto w-11 h-11 rounded-full bg-[#17212B] border border-black/50 shadow-xl flex items-center justify-center text-white hover:bg-[#202B36] cursor-pointer tc-fade-up">
            <ChevronDown className="w-5 h-5" />
          </button>
        </div>
      )}
    </div>
  );
};
