
import React, { useState, useRef, useEffect } from 'react';
import {
  Reply,
  Pin,
  PinOff,
  Copy,
  Edit2,
  Trash2,
  MoreHorizontal,
  X,
  UserX,
  Flag,
  Forward,
  Info,
  Check,
  CheckCheck,
} from 'lucide-react';
import { copyToClipboard } from '../../utils/format.ts';
import { useToast } from './Toast.tsx';

export const QUICK_EMOJIS = ['❤️', '👍', '😂', '😮', '😢', '🔥'] as const;

export interface MessageActionMenuProps {
  messageId: string;
  senderId: string;
  senderName: string;
  text?: string;
  isFile?: boolean;
  fileName?: string;
  isViewOnce?: boolean;
  isPinned?: boolean;
  isOwn: boolean;
  isDeleted?: boolean;
  userReactions?: string[];
  onReply: () => void;
  onReact: (emoji: string) => void;
  onEdit?: () => void;
  onPin: () => void;
  onDeleteForMe: () => void;
  onDeleteForEveryone?: () => void;
  onBlockSender?: () => void;
  onReportSender?: () => void;
  onForward?: () => void;
  onEngage?: () => void;
  /** Own messages: per-member delivered/read times (v1.2.60). */
  sentAt?: number;
  infoRows?: Array<{ user: string; deliveredAt?: number; readAt?: number }>;
}

export const MessageActionMenu: React.FC<MessageActionMenuProps> = ({
  messageId,
  senderId,
  senderName,
  text,
  isFile,
  fileName,
  isViewOnce,
  isPinned,
  isOwn,
  isDeleted,
  userReactions = [],
  onReply,
  onReact,
  onEdit,
  onPin,
  onDeleteForMe,
  onDeleteForEveryone,
  onBlockSender,
  onReportSender,
  onForward,
  onEngage,
  sentAt,
  infoRows,
}) => {
  const { showToast } = useToast();
  void messageId; void senderId; void senderName; void isFile; void fileName; void isPinned;
  const [showMore, setShowMore] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const computeOpenUp = () => {
    const rect = menuRef.current?.getBoundingClientRect();
    if (!rect || typeof window === 'undefined') return false;
    return window.innerHeight - rect.bottom < 250 && rect.top > 250;
  };

  // Close menus on outside click or Escape key
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setShowMore(false);
        setShowDeleteConfirm(false);
        setShowInfo(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowMore(false);
        setShowDeleteConfirm(false);
        setShowInfo(false);
      }
    };
    if (showMore || showDeleteConfirm || showInfo) {
      document.addEventListener('mousedown', handleOutsideClick);
      document.addEventListener('keydown', handleKeyDown);
      return () => {
        document.removeEventListener('mousedown', handleOutsideClick);
        document.removeEventListener('keydown', handleKeyDown);
      };
    }
  }, [showMore, showDeleteConfirm, showInfo]);

  if (isDeleted) {
    return null;
  }

  const handleCopy = async () => {
    if (text) {
      const ok = await copyToClipboard(text);
      showToast(ok ? 'Copied message text' : 'Copy failed', ok ? 'success' : 'warning');
    }
    setShowMore(false);
  };

  return (
    <div
      ref={menuRef}
      className="relative flex items-center gap-0.5 bg-[#0E1621]/95 border border-[#242F3D] rounded-lg p-0.5 shadow-lg backdrop-blur-md text-[#8B9BAB]"
    >
      {/* Quick Reaction Emojis (Desktop & Mobile compact) */}
      <div className="flex items-center">
        {QUICK_EMOJIS.slice(0, 4).map((emoji) => {
          const hasReacted = userReactions.includes(emoji);
          return (
            <button
              key={emoji}
              type="button"
              onClick={() => onReact(emoji)}
              className={`px-1.5 py-0.5 text-xs rounded hover:scale-125 transition-transform cursor-pointer ${
                hasReacted ? 'bg-[#3390EC]/20 ring-1 ring-[#3390EC]/50' : 'hover:bg-[#242F3D]'
              }`}
              title={`React ${emoji}`}
              aria-label={`React with ${emoji}`}
            >
              {emoji}
            </button>
          );
        })}
      </div>

      <div className="w-[1px] h-3.5 bg-[#242F3D] mx-0.5" />

      {/* Reply Action */}
      <button
        type="button"
        onClick={onReply}
        className="p-1 rounded hover:bg-[#242F3D] hover:text-[#FFFFFF] transition-colors cursor-pointer"
        title="Reply to message"
        aria-label="Reply to message"
      >
        <Reply className="w-3.5 h-3.5" />
      </button>

      {/* Pin / Unpin Action */}
      <button
        type="button"
        onClick={onPin}
        className={`p-1 rounded hover:bg-[#242F3D] transition-colors cursor-pointer ${
          isPinned ? 'text-[#3390EC]' : 'hover:text-[#FFFFFF]'
        }`}
        title={isPinned ? 'Unpin message' : 'Pin message'}
        aria-label={isPinned ? 'Unpin message' : 'Pin message'}
      >
        {isPinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
      </button>

      {/* More Actions Dropdown Trigger */}
      <button
        type="button"
        onClick={() => {
          setOpenUp(computeOpenUp());
          onEngage?.();
          setShowMore((prev) => !prev);
        }}
        className="p-1 rounded hover:bg-[#242F3D] hover:text-[#FFFFFF] transition-colors cursor-pointer"
        title="More actions"
        aria-label="More message actions"
        aria-haspopup="menu"
        aria-expanded={showMore}
      >
        <MoreHorizontal className="w-3.5 h-3.5" />
      </button>

      {/* More Actions Flyout Menu */}
      {showMore && (
        <div
          className={`absolute z-40 ${openUp ? 'bottom-full mb-1' : 'top-full mt-1'} ${
            isOwn ? 'right-0' : 'left-0'
          } min-w-[170px] bg-[#0E1621] border border-[#242F3D] rounded-xl shadow-2xl p-1 text-xs text-[#FFFFFF] animate-in fade-in zoom-in-95 duration-100`}
        >
          {/* Remaining Reaction Emojis */}
          <div className="flex items-center justify-around py-1 px-1 border-b border-[#242F3D] mb-1">
            {QUICK_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => {
                  onReact(emoji);
                  setShowMore(false);
                }}
                className={`p-1 text-sm rounded hover:scale-125 transition-transform cursor-pointer ${
                  userReactions.includes(emoji) ? 'bg-[#3390EC]/20' : 'hover:bg-[#242F3D]'
                }`}
              >
                {emoji}
              </button>
            ))}
          </div>

          {/* Copy Text */}
          {text && (
            <button
              type="button"
              onClick={handleCopy}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-[#242F3D] text-left transition-colors cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5 text-[#8B9BAB]" />
              <span>Copy text</span>
            </button>
          )}

          {onForward && !isViewOnce && (
            <button type="button" onClick={() => { setShowMore(false); onForward(); }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-[#242F3D] text-left transition-colors cursor-pointer">
              <Forward className="w-3.5 h-3.5 text-[#8B9BAB]" /><span>Forward</span>
            </button>
          )}
          {/* Edit (Own message & text only) */}
          {isOwn && text && onEdit && !isViewOnce && (
            <button
              type="button"
              onClick={() => {
                setShowMore(false);
                onEdit();
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-[#242F3D] text-left transition-colors cursor-pointer"
            >
              <Edit2 className="w-3.5 h-3.5 text-[#3390EC]" />
              <span>Edit message</span>
            </button>
          )}

          {/* Block Participant (for incoming peer messages) */}
          {!isOwn && onReportSender && (
            <button
              type="button"
              onClick={() => {
                setShowMore(false);
                onReportSender();
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-rose-950/40 text-rose-400 hover:text-rose-300 text-left transition-colors cursor-pointer"
            >
              <Flag className="w-3.5 h-3.5" />
              <span>Report</span>
            </button>
          )}
          {!isOwn && onBlockSender && (
            <button
              type="button"
              onClick={() => {
                setShowMore(false);
                onBlockSender();
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-amber-950/40 text-amber-400 hover:text-amber-300 text-left transition-colors cursor-pointer"
            >
              <UserX className="w-3.5 h-3.5" />
              <span>Block participant</span>
            </button>
          )}

          {infoRows && (
            <button
              type="button"
              onClick={() => {
                setOpenUp(computeOpenUp());
                setShowMore(false);
                setShowInfo(true);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-[#242F3D] text-left transition-colors cursor-pointer"
            >
              <Info className="w-3.5 h-3.5 text-[#8B9BAB]" />
              <span>Message info</span>
            </button>
          )}

          {/* Delete Submenu */}
          <button
            type="button"
            onClick={() => {
              setOpenUp(computeOpenUp());
              setShowMore(false);
              setShowDeleteConfirm(true);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg hover:bg-rose-950/40 text-rose-400 hover:text-rose-300 text-left transition-colors cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete...</span>
          </button>
        </div>
      )}

      {/* Delete Confirmation Modal / Popover */}
      {showDeleteConfirm && (
        <div
          className={`absolute z-50 ${openUp ? 'bottom-full mb-1' : 'top-full mt-1'} ${
            isOwn ? 'right-0' : 'left-0'
          } w-56 bg-[#0E1621] border border-[#242F3D] rounded-xl shadow-2xl p-2 text-xs text-[#FFFFFF] animate-in fade-in duration-100`}
        >
          <div className="flex items-center justify-between px-1 pb-1.5 border-b border-[#242F3D] mb-1.5 text-[11px] text-[#8B9BAB]">
            <span>DELETE MESSAGE</span>
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(false)}
              className="hover:text-[#FFFFFF]"
            >
              <X className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setShowDeleteConfirm(false);
              onDeleteForMe();
            }}
            className="w-full text-left px-2 py-1.5 rounded hover:bg-[#242F3D] text-[#FFFFFF] transition-colors cursor-pointer mb-1"
          >
            Delete for me
          </button>

          {isOwn && onDeleteForEveryone && (
            <button
              type="button"
              onClick={() => {
                setShowDeleteConfirm(false);
                onDeleteForEveryone();
              }}
              className="w-full text-left px-2 py-1.5 rounded hover:bg-rose-950/50 text-rose-400 hover:text-rose-300 transition-colors cursor-pointer"
            >
              Delete for everyone
            </button>
          )}
        </div>
      )}

      {/* Message info: delivered/read times per member (v1.2.60) */}
      {showInfo && infoRows && (
        <div
          className={`absolute z-50 ${openUp ? 'bottom-full mb-1' : 'top-full mt-1'} ${
            isOwn ? 'right-0' : 'left-0'
          } w-64 max-h-72 overflow-y-auto bg-[#0E1621] border border-[#242F3D] rounded-xl shadow-2xl p-2 text-xs text-[#FFFFFF] animate-in fade-in duration-100`}
          role="dialog" aria-label="Message info"
        >
          <div className="flex items-center justify-between px-1 pb-1.5 border-b border-[#242F3D] mb-1.5 text-[11px] text-[#8B9BAB]">
            <span>MESSAGE INFO</span>
            <button type="button" onClick={() => setShowInfo(false)} className="hover:text-[#FFFFFF]" aria-label="Close message info">
              <X className="w-3 h-3" />
            </button>
          </div>
          {sentAt ? (
            <div className="flex items-center gap-2 px-1 py-1 text-[#8B9BAB]">
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>Sent {new Date(sentAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
            </div>
          ) : null}
          {infoRows.length === 0 && (
            <p className="px-1 py-1 text-[#8B9BAB]">No other members yet — a single tick means it is stored on the server.</p>
          )}
          {infoRows.slice(0, 100).map((row) => (
            <div key={row.user} className="px-1 py-1 border-t border-[#242F3D]/60 first:border-t-0">
              <div className="font-medium truncate">{row.user}</div>
              {row.readAt ? (
                <div className="flex items-center gap-1.5 text-[#3390EC]">
                  <CheckCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>Read {new Date(row.readAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                </div>
              ) : row.deliveredAt ? (
                <div className="flex items-center gap-1.5 text-[#A9BCCB]">
                  <CheckCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>Delivered {new Date(row.deliveredAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                </div>
              ) : (
                <div className="text-[#8B9BAB]">Not delivered yet</div>
              )}
            </div>
          ))}
          {infoRows.length > 100 && (
            <p className="px-1 py-1 text-[#8B9BAB]">+{infoRows.length - 100} more members</p>
          )}
        </div>
      )}
    </div>
  );
};
