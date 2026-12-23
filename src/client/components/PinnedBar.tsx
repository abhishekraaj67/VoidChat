
import React, { useState } from 'react';
import { Pin, X, ChevronRight, ChevronLeft } from 'lucide-react';
import { ChatMessage } from '../../types/protocol.ts';
import { replySnippet } from '../../utils/message-text.ts';

interface PinnedBarProps {
  pinnedMessages: ChatMessage[];
  onJumpToMessage: (messageId: string) => void;
  onUnpin: (messageId: string) => void;
  /** Pins are discovered from the loaded timeline only. */
  hasMoreHistory?: boolean;
}

export const PinnedBar: React.FC<PinnedBarProps> = ({
  pinnedMessages,
  onJumpToMessage,
  onUnpin,
  hasMoreHistory = false,
}) => {
  const [currentIndex, setCurrentIndex] = useState(0);

  if (pinnedMessages.length === 0) return null;

  const validIndex = Math.min(currentIndex, pinnedMessages.length - 1);
  const currentMsg = pinnedMessages[validIndex];
  if (!currentMsg) return null;

  const handleNext = (e: React.MouseEvent) => {
    e.stopPropagation();
    setCurrentIndex((prev) => (prev + 1) % pinnedMessages.length);
  };

  const handlePrev = (e: React.MouseEvent) => {
    e.stopPropagation();
    setCurrentIndex((prev) => (prev - 1 + pinnedMessages.length) % pinnedMessages.length);
  };

  return (
    <div
      id="pinned-bar"
      className="bg-[#17212B] border-b border-black/40 px-3 sm:px-4 py-1.5 flex items-center justify-between gap-2 sm:gap-3 text-[13px] hover:bg-[#1B2836] transition-colors select-none z-20 overflow-hidden w-full"
    >
      {/* The jump target is a real button; prev/next/unpin are siblings,
          never nested inside another interactive element. */}
      <button type="button" aria-label="Jump to pinned message" title={hasMoreHistory ? 'Older pinned messages may exist — scroll up to load more history' : 'Click to jump to pinned message'}
        onClick={() => onJumpToMessage(currentMsg.id)}
        className="min-h-11 flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer">
        <span className="w-[3px] self-stretch rounded bg-[#3390EC] shrink-0" />
        <span className="min-w-0">
          <span className="block text-[#6AB3F3] font-medium leading-4">Pinned Message{pinnedMessages.length > 1 ? ` ${validIndex + 1}/${pinnedMessages.length}${hasMoreHistory ? '+' : ''}` : hasMoreHistory ? ' (loaded)' : ''}</span>
          <span className="block text-white/90 truncate leading-4">
          {replySnippet(currentMsg.text || '', currentMsg.forwardedFrom) || (currentMsg.attachment ? currentMsg.attachment.name : 'Message')}
          </span>
        </span>
      </button>

      <div className="flex items-center gap-1 shrink-0">
        {pinnedMessages.length > 1 && (
          <div className="flex items-center gap-0.5 mr-1">
            <button
              type="button"
              onClick={handlePrev}
              className="w-11 h-11 grid place-items-center rounded-full hover:bg-[#242F3D] text-[#8B9BAB] hover:text-[#FFFFFF]"
              title="Previous pinned message" aria-label="Previous pinned message"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleNext}
              className="w-11 h-11 grid place-items-center rounded-full hover:bg-[#242F3D] text-[#8B9BAB] hover:text-[#FFFFFF]"
              title="Next pinned message" aria-label="Next pinned message"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onUnpin(currentMsg.id);
          }}
          className="w-11 h-11 grid place-items-center rounded-full hover:bg-[#242F3D] text-[#8B9BAB] hover:text-rose-400 transition-colors"
          title="Unpin message" aria-label="Unpin message"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
