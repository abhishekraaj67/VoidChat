import React, { useEffect, useState } from 'react';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { normalizeRoomCode, isValidRoomCode } from '../../utils/room-code.ts';
import { ensureRoom, getRoomInfo } from '../../services/api.ts';
import { safeGet } from '../../utils/storage.ts';

interface Props {
  onBack: () => void;
  onJoinRoom: (code: string, displayName: string) => void;
  initialRoomCode?: string;
}

export const JoinRoomPage: React.FC<Props> = ({ onBack, onJoinRoom, initialRoomCode }) => {
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const code = normalizeRoomCode(initialRoomCode || '');
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!isValidRoomCode(code)) { setError('This invite link is not valid.'); return; }
      try {
        await ensureRoom(code);
        const info = await getRoomInfo(code);
        if (cancelled) return;
        const max = info.maxParticipants ?? 10;
        if (info.isFull || info.participantCount >= max) { setError('This group is full.'); return; }
        onJoinRoom(code, safeGet('local', 'voidchat-user') || 'Guest');
      } catch {
        if (!cancelled) setError('Could not open this chat. Please check your connection.');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, attempt]);
  return (
    <div className="min-h-[var(--app-height,100dvh)] max-h-[var(--app-height,100dvh)] overflow-y-auto overscroll-contain flex flex-col bg-[#0E1621] text-white px-4 py-6 tc-safe-top tc-safe-bottom">
      <button type="button" onClick={onBack} className="min-h-11 flex items-center gap-1.5 px-2 text-sm text-[#8B9BAB] hover:text-white cursor-pointer self-start">
        <ArrowLeft className="w-4 h-4" /> Back
      </button>
      <main className="m-auto text-center space-y-3">
        {error ? (
          <>
            <p className="text-[16px] font-medium">{error}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button type="button" onClick={() => { setError(null); setAttempt((a) => a + 1); }} className="min-h-11 bg-[#3390EC] rounded-full px-5 py-2.5 text-sm font-medium cursor-pointer">Retry</button>
              <button type="button" onClick={onBack} className="min-h-11 rounded-full px-5 py-2.5 text-sm font-medium cursor-pointer text-[#8B9BAB] hover:text-white">Go to chats</button>
            </div>
          </>
        ) : (
          <>
            <Loader2 className="w-8 h-8 animate-spin text-[#3390EC] mx-auto" />
            <p className="text-sm text-[#8B9BAB]">Opening chat…</p>
          </>
        )}
      </main>
    </div>
  );
};
