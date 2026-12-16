import React, { useEffect, useRef, useState } from 'react';
import { listPolls, votePoll, ChatPoll } from '../../services/api.ts';

/** Phase 3 poll card: vote + live % results. */
export const PollCard: React.FC<{ roomCode: string; pollId: string; username: string }> = React.memo(({ roomCode, pollId, username }) => {
  const [poll, setPoll] = useState<ChatPoll | null>(null);
  const [loadError, setLoadError] = useState(false);
  const fetchedRef = useRef('');
  useEffect(() => {
    let live = true;
    const fetchKey = `${roomCode}:${pollId}`;
    if (fetchedRef.current !== fetchKey) {
      fetchedRef.current = fetchKey;
      listPolls(roomCode)
        .then((ps) => { if (live) { const found = ps.find((p) => p.id === pollId) || null; setPoll(found); setLoadError(!found); } })
        .catch(() => { if (live) setLoadError(true); });
    }
    const onUpdate = (e: Event) => {
      const d = (e as CustomEvent).detail as { pollId: string; votes: number[] };
      if (d.pollId === pollId) setPoll((p) => (p ? { ...p, votes: d.votes } : p));
    };
    window.addEventListener('voidchat-poll-update', onUpdate);
    return () => { live = false; window.removeEventListener('voidchat-poll-update', onUpdate); };
  }, [roomCode, pollId]);
  if (!poll) return <div className="text-xs opacity-70" role="status">{loadError ? '📊 Poll unavailable' : '📊 Poll loading…'}</div>;
  const total = poll.votes.reduce((a, v) => a + v, 0);
  const mine = poll.voters?.[username];
  return (
    <div className="min-w-[220px]" onClick={(e) => e.stopPropagation()}>
      <div className="font-semibold mb-1">📊 {poll.question}</div>
      {poll.options.map((opt, i) => {
        const pct = total ? Math.round((poll.votes[i] / total) * 100) : 0;
        return (
          <button key={i} type="button" className="block w-full text-left my-1 cursor-pointer"
            onClick={() => votePoll(roomCode, pollId, i, username).then(setPoll).catch(() => setLoadError(true))}>
            <div className="flex justify-between text-xs"><span>{mine === i ? '✓ ' : ''}{opt}</span><span>{pct}%</span></div>
            <div className="h-1.5 rounded bg-white/15 overflow-hidden"><div className="h-full bg-[#3390EC]" style={{ width: `${pct}%` }} /></div>
          </button>
        );
      })}
      <div className="text-[11px] opacity-70 mt-1">{total} votes</div>
    </div>
  );
});
