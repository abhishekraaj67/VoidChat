import React, { useCallback, useEffect, useRef, useState } from 'react';
import { listPolls, votePoll, ChatPoll } from '../../services/api.ts';

/**
 * Phase 3 poll card: vote + live % results.
 * Hardened: vote failure is visible (was silently swallowed when the
 * poll was loaded), buttons disable while a vote is in flight (rapid
 * clicks raced and a late response could show the wrong checkmark),
 * stale HTTP/WS state is dropped by server version, load failure has
 * a retry, and WS reconnect refetches updates missed while offline.
 */
export const PollCard: React.FC<{ roomCode: string; pollId: string; username: string }> = React.memo(({ roomCode, pollId, username }) => {
  const [poll, setPoll] = useState<ChatPoll | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [voteError, setVoteError] = useState('');
  const [pendingOption, setPendingOption] = useState<number | null>(null);
  const versionRef = useRef(-1);
  const liveRef = useRef(true);

  const applyPoll = useCallback((next: ChatPoll) => {
    if (next.version < versionRef.current) return;
    versionRef.current = next.version;
    setPoll(next);
    setLoadError(false);
  }, []);

  const load = useCallback((force = false) => {
    listPolls(roomCode, force)
      .then((ps) => {
        if (!liveRef.current) return;
        const found = ps.find((p) => p.id === pollId) || null;
        if (found) applyPoll(found);
        else setLoadError(true);
      })
      .catch(() => { if (liveRef.current) setLoadError(true); });
  }, [roomCode, pollId, applyPoll]);

  useEffect(() => {
    liveRef.current = true;
    load();
    const onUpdate = (e: Event) => {
      const d = (e as CustomEvent).detail as { pollId: string; votes: number[]; version?: number };
      if (d.pollId !== pollId) return;
      if (typeof d.version === 'number' && d.version < versionRef.current) return;
      if (typeof d.version === 'number') versionRef.current = d.version;
      setPoll((p) => (p ? { ...p, votes: d.votes, version: d.version ?? p.version } : p));
      load(true);
    };
    const onRefetch = () => load(true);
    window.addEventListener('voidchat-poll-update', onUpdate);
    window.addEventListener('voidchat-poll-refetch', onRefetch);
    return () => {
      liveRef.current = false;
      window.removeEventListener('voidchat-poll-update', onUpdate);
      window.removeEventListener('voidchat-poll-refetch', onRefetch);
    };
  }, [roomCode, pollId, load]);

  if (!poll) {
    return (
      <div className="text-xs opacity-80" role="status">
        {loadError ? (
          <span>📊 Poll unavailable{' '}
            <button type="button" className="min-h-11 px-2 underline cursor-pointer" onClick={() => { setLoadError(false); load(true); }}>Retry</button>
          </span>
        ) : '📊 Poll loading…'}
      </div>
    );
  }
  const total = poll.votes.reduce((a, v) => a + v, 0);
  const mine = poll.voters?.[username];
  const vote = (i: number) => {
    if (pendingOption !== null) return;
    setPendingOption(i);
    setVoteError('');
    votePoll(roomCode, pollId, i, username)
      .then((next) => { if (liveRef.current) applyPoll(next); })
      .catch(() => { if (liveRef.current) setVoteError('Vote failed — please try again.'); })
      .finally(() => { if (liveRef.current) setPendingOption(null); });
  };
  return (
    <div className="w-full min-w-[min(220px,100%)]" onClick={(e) => e.stopPropagation()}>
      <div className="font-semibold mb-1">📊 {poll.question}</div>
      {poll.options.map((opt, i) => {
        const pct = total ? Math.round(((poll.votes[i] || 0) / total) * 100) : 0;
        return (
          <button key={i} type="button" disabled={pendingOption !== null}
            aria-pressed={mine === i}
            className={`block w-full min-h-11 text-left my-1 rounded-lg px-2 py-2 hover:bg-white/5 ${pendingOption !== null ? 'opacity-60 cursor-wait' : 'cursor-pointer'}`}
            onClick={() => vote(i)}>
            <div className="flex justify-between text-xs"><span className="min-w-0 [overflow-wrap:anywhere]">{mine === i ? '✓ ' : ''}{opt}{pendingOption === i ? ' …' : ''}</span><span>{pct}%</span></div>
            <div className="h-1.5 rounded bg-white/15 overflow-hidden"><div className="h-full bg-[#3390EC]" style={{ width: `${pct}%` }} /></div>
          </button>
        );
      })}
      <div className="text-[11px] opacity-70 mt-1">{total} votes</div>
      {voteError && <div role="alert" className="text-[11px] text-rose-300 mt-1">{voteError}</div>}
    </div>
  );
});
