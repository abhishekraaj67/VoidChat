import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bell, BellOff, Bookmark, Check, ChevronDown, Clock3, Eraser, Info, LogOut, MoreVertical, Phone, Search, Trash2 } from 'lucide-react';
import { getChatInitials } from '../../utils/format.ts';
import { MUTE_CHANGED_EVENT, foldLegacyMute, isEntryMuted, setEntryMuted } from '../../utils/mute.ts';
import { SCHEDULE_MESSAGE_EVENT, SCHEDULE_OPTIONS, SILENT_STATE_EVENT, TOGGLE_SILENT_EVENT } from '../../utils/send-options.ts';

interface HeaderProps {
  roomCode: string;
  chatTitle?: string;
  chatSubtitle?: string;
  chatKind?: 'chat' | 'channel' | 'saved';
  isGroup?: boolean;
  participantCount: number;
  onToggleSearch: () => void;
  onStartCall?: () => void;
  canCall?: boolean;
  onLeave: () => void;
  onBack?: () => void;
  onOpenInfo?: () => void;
  onClearHistory?: () => void;
  onDeleteChat?: () => void;
  embedded?: boolean;
  username?: string;
  entryKey?: string;
  // Legacy props accepted so callers do not break; never rendered.
  [key: string]: unknown;
}

export const Header: React.FC<HeaderProps> = ({
  roomCode, chatTitle, chatSubtitle, chatKind = 'chat', isGroup,
  participantCount, onToggleSearch, onStartCall, canCall = false,
  onLeave, onBack, onOpenInfo, onClearHistory, onDeleteChat, embedded = false, username = '', entryKey = '',
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [silentOn, setSilentOn] = useState(false);
  // Silent state is owned by the composer; it broadcasts changes so
  // the menu can show the check mark honestly.
  useEffect(() => {
    const onSilent = (e: Event) => setSilentOn(Boolean((e as CustomEvent).detail?.silent));
    window.addEventListener(SILENT_STATE_EVENT, onSilent);
    return () => window.removeEventListener(SILENT_STATE_EVENT, onSilent);
  }, []);
  const readMuted = () => entryKey && username ? foldLegacyMute(username, entryKey, roomCode)
    : (() => { try { return localStorage.getItem(`voidchat-muted-${roomCode}`) === '1'; } catch { return false; } })();
  const [muted, setMuted] = useState<boolean>(readMuted);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setMuted(readMuted());
    const sync = () => setMuted(entryKey && username ? isEntryMuted(username, entryKey) : readMuted());
    window.addEventListener(MUTE_CHANGED_EVENT, sync);
    window.addEventListener('storage', sync);
    window.addEventListener('focus', sync);
    return () => { window.removeEventListener(MUTE_CHANGED_EVENT, sync); window.removeEventListener('storage', sync); window.removeEventListener('focus', sync); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode, entryKey, username]);
  const title = chatTitle || 'VoidChat';
  const subtitle = chatSubtitle || (participantCount > 1 ? `${participantCount} online` : '');
  const leaveLabel = 'Close chat'; // server has no self-leave; don't promise it
  const infoLabel = chatKind === 'channel' ? 'Channel info' : chatKind === 'saved' ? 'Saved info' : isGroup ? 'Group info' : 'Chat info';

  useEffect(() => {
    if (!menuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onClick); document.removeEventListener('keydown', onKey); };
  }, [menuOpen]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (entryKey && username) setEntryMuted(username, entryKey, next);
    try { localStorage.setItem(`voidchat-muted-${roomCode}`, next ? '1' : '0'); } catch { /* ignore */ }
    setMenuOpen(false);
  };

  return (
    <header className="bg-[#17212B] z-30 shrink-0 select-none relative" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingLeft: 'max(8px, env(safe-area-inset-left, 0px))', paddingRight: 'max(8px, env(safe-area-inset-right, 0px))' }}>
      <div className="h-14 flex items-center gap-1">
        <button type="button" onClick={onBack || onLeave} aria-label="Back"
          className={`${embedded ? 'lg:hidden ' : ''}w-11 h-11 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white transition-colors cursor-pointer shrink-0`}>
          <ArrowLeft className="w-5 h-5" />
        </button>
        <button type="button" onClick={onOpenInfo} className="flex items-center gap-3 min-w-0 flex-1 text-left rounded-lg px-1 py-1 cursor-pointer">
          <span className="tc-avatar w-10 h-10 rounded-full bg-[#3390EC] text-white flex items-center justify-center text-sm font-semibold shrink-0">
            {chatKind === 'saved' ? <Bookmark className="w-5 h-5" /> : getChatInitials(title)}
          </span>
          <span className="min-w-0 leading-tight">
            <span className="flex items-center gap-1.5">
              <span className="block truncate text-[16px] font-semibold text-white">{title}</span>
              {muted && <BellOff className="w-3.5 h-3.5 text-[#8B9BAB] shrink-0" aria-label="Muted" />}
            </span>
            <span className="block truncate text-[13px] text-[#8B9BAB]">{subtitle}</span>
          </span>
        </button>
        {onStartCall && canCall && (
          <button type="button" onClick={onStartCall} aria-label="Voice call"
            className="w-11 h-11 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white transition-colors cursor-pointer shrink-0">
            <Phone className="w-5 h-5" />
          </button>
        )}
        <button type="button" onClick={onToggleSearch} aria-label="Search"
          className="w-11 h-11 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white transition-colors cursor-pointer shrink-0">
          <Search className="w-5 h-5" />
        </button>
        <div className="relative shrink-0" ref={menuRef}>
          <button type="button" onClick={() => { setMenuOpen((v) => !v); setScheduleOpen(false); }} aria-label="More options" aria-expanded={menuOpen}
            className="w-11 h-11 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white transition-colors cursor-pointer">
            <MoreVertical className="w-5 h-5" />
          </button>
          {menuOpen && (
            <div className="absolute right-0 top-full mt-1 w-64 max-w-[calc(100vw-16px)] max-h-[calc(var(--app-height,100dvh)-76px)] overflow-y-auto overscroll-contain bg-[#17212B] border border-[#242F3D] rounded-xl shadow-2xl z-50 py-1.5" role="menu">
              {onOpenInfo && (
                <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenInfo(); }}
                  className="w-full min-h-12 flex items-center gap-3 px-4 py-3 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left">
                  <Info className="w-5 h-5 text-[#8B9BAB]" /> {infoLabel}
                </button>
              )}
              <button type="button" role="menuitem" onClick={toggleMute}
                className="w-full min-h-12 flex items-center gap-3 px-4 py-3 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left">
                {muted ? <Bell className="w-5 h-5 text-[#8B9BAB]" /> : <BellOff className="w-5 h-5 text-[#8B9BAB]" />}
                {muted ? 'Unmute' : 'Mute'}
              </button>
              <button type="button" role="menuitem" aria-expanded={scheduleOpen} onClick={() => setScheduleOpen((v) => !v)}
                className="w-full min-h-12 flex items-center gap-3 px-4 py-3 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left">
                <Clock3 className="w-5 h-5 text-[#8B9BAB]" /> Schedule message
                <ChevronDown className={`w-4 h-4 ml-auto text-[#8B9BAB] transition-transform ${scheduleOpen ? 'rotate-180' : ''}`} />
              </button>
              {scheduleOpen && SCHEDULE_OPTIONS.map((o) => (
                <button key={o.minutes} type="button" role="menuitem"
                  onClick={() => { setMenuOpen(false); setScheduleOpen(false); window.dispatchEvent(new CustomEvent(SCHEDULE_MESSAGE_EVENT, { detail: { minutes: o.minutes } })); }}
                  className="w-full min-h-11 flex items-center gap-3 pl-12 pr-4 py-2.5 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left">
                  Send {o.label}
                </button>
              ))}
              <button type="button" role="menuitem" aria-pressed={silentOn}
                onClick={() => { setMenuOpen(false); window.dispatchEvent(new CustomEvent(TOGGLE_SILENT_EVENT)); }}
                className="w-full min-h-12 flex items-center gap-3 px-4 py-3 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left">
                <BellOff className="w-5 h-5 text-[#8B9BAB]" /> Send silently
                {silentOn && <Check className="w-4 h-4 ml-auto text-[#3390EC]" aria-label="Silent on" />}
              </button>
              {(onClearHistory || onDeleteChat) && <div className="my-1.5 border-t border-[#242F3D]" aria-hidden="true" />}
              {onClearHistory && (
                <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onClearHistory(); }}
                  className="w-full min-h-12 flex items-center gap-3 px-4 py-3 text-[15px] text-white hover:bg-[#202B36] cursor-pointer text-left">
                  <Eraser className="w-5 h-5 text-[#8B9BAB]" /> Clear history
                </button>
              )}
              {onDeleteChat && (
                <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onDeleteChat(); }}
                  className="w-full min-h-12 flex items-center gap-3 px-4 py-3 text-[15px] text-rose-400 hover:bg-rose-950/40 cursor-pointer text-left">
                  <Trash2 className="w-5 h-5" /> Delete chat
                </button>
              )}
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onLeave(); }}
                className="w-full min-h-12 flex items-center gap-3 px-4 py-3 text-[15px] text-rose-400 hover:bg-rose-950/40 cursor-pointer text-left">
                <LogOut className="w-5 h-5" /> {leaveLabel}
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
