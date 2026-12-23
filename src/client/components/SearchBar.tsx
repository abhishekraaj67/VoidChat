
import React, { useEffect, useRef } from 'react';
import { Search, ChevronUp, ChevronDown, X, Shield } from 'lucide-react';

interface SearchBarProps {
  isOpen: boolean;
  onClose: () => void;
  searchQuery: string;
  onQueryChange: (q: string) => void;
  currentMatchIndex: number;
  totalMatches: number;
  onNextMatch: () => void;
  onPrevMatch: () => void;
  /** Search only covers loaded messages; older pages may exist. */
  hasMoreHistory?: boolean;
  loadingOlderHistory?: boolean;
  /** History still loading: match count is not final yet. */
  historyLoading?: boolean;
  /** Cloud chat: server searches full history. Encrypted: local only. */
  serverSearch?: boolean;
  onLoadOlder?: () => void;
}

export const SearchBar: React.FC<SearchBarProps> = ({
  isOpen,
  onClose,
  searchQuery,
  onQueryChange,
  currentMatchIndex,
  totalMatches,
  onNextMatch,
  onPrevMatch,
  hasMoreHistory = false,
  loadingOlderHistory = false,
  historyLoading = false,
  serverSearch = false,
  onLoadOlder,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      inputRef.current?.focus();
    }
  }, [isOpen]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      onClose();
    } else if (e.key === 'Enter') {
      if (e.shiftKey) {
        onPrevMatch();
      } else {
        onNextMatch();
      }
    }
  };

  if (!isOpen) return null;

  return (
    <div
      id="message-search-bar"
      className="bg-[#0E1621] border-b border-[#242F3D] px-2.5 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2 sm:gap-3 text-xs select-none animate-in slide-in-from-top-2 duration-150 w-full max-w-4xl mx-auto"
    >
      <div className="flex items-center gap-1.5 sm:gap-2 flex-1 min-w-[170px] max-w-md">
        <Search className="w-3.5 h-3.5 text-[#3390EC] shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={searchQuery}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search in chat..." aria-label="Search messages in this chat"
          className="w-full min-w-0 bg-[#17212B] border border-[#242F3D] focus:border-[#3390EC]/60 rounded-lg px-2.5 sm:px-3 py-1.5 text-[#FFFFFF] placeholder-[#8B9BAB] focus:outline-none"
        />
        <span
          className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#17212B] border border-[#242F3D] text-[10px] text-emerald-400 shrink-0 select-none"
          title={serverSearch ? 'Searches the full stored history and file names on the server. Spoiler content never matches or shows in previews.' : 'Search runs strictly inside your local browser memory. No search terms or indexes ever leave this device.'}
        >
          <Shield className="w-2.5 h-2.5" />
          <span>{serverSearch ? 'FULL HISTORY' : 'LOCAL ONLY'}</span>
        </span>
      </div>

      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
        {/* Match Count Indicator */}
        {searchQuery && (
        <span className="text-[11px] text-[#8B9BAB] whitespace-nowrap text-center">
          {historyLoading && totalMatches === 0
            ? 'Searching…'
            : totalMatches > 0
            ? `${currentMatchIndex + 1} of ${totalMatches}`
            : hasMoreHistory ? <><span className="sm:hidden">0</span><span className="hidden sm:inline">0 in loaded</span></> : '0 matches'}
        </span>
        )}
        {searchQuery && hasMoreHistory && onLoadOlder && (
          <span className="flex items-center gap-1.5 text-[11px] text-[#8B9BAB]">
            <span className="hidden md:inline">Loaded messages only</span>
            <button type="button" disabled={loadingOlderHistory} onClick={onLoadOlder}
              className="min-h-11 px-3 py-2 rounded-full bg-[#242F3D] hover:bg-[#2B5278]/60 text-[#6AB3F3] whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
              {loadingOlderHistory ? 'Loading…' : <><span className="sm:hidden">Load older</span><span className="hidden sm:inline">Load older &amp; search</span></>}
            </button>
          </span>
        )}

        {/* Navigation Buttons */}
        <div className="flex items-center gap-1 border-l border-[#242F3D] pl-2">
          <button
            type="button"
            onClick={onPrevMatch}
            disabled={totalMatches === 0}
            className="w-11 h-11 grid place-items-center rounded-full hover:bg-[#242F3D] text-[#8B9BAB] hover:text-[#FFFFFF] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-not-allowed"
            title="Previous match (Shift+Enter)" aria-label="Previous match"
          >
            <ChevronUp className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onNextMatch}
            disabled={totalMatches === 0}
            className="w-11 h-11 grid place-items-center rounded-full hover:bg-[#242F3D] text-[#8B9BAB] hover:text-[#FFFFFF] disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-not-allowed"
            title="Next match (Enter)" aria-label="Next match"
          >
            <ChevronDown className="w-4 h-4" />
          </button>
        </div>

        {/* Close Button */}
        <button
          type="button"
          onClick={onClose}
          className="w-11 h-11 grid place-items-center rounded-full hover:bg-[#242F3D] text-[#8B9BAB] hover:text-rose-400 transition-colors cursor-pointer"
          title="Close search (Esc)" aria-label="Close search"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
