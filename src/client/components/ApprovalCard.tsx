import React, { useCallback, useEffect, useRef, useState } from 'react';
import { listApprovals, decideApproval, ChatApproval, ApprovalAction } from '../../services/api.ts';

/**
 * Approval card (v1.2.59): Muse-style Approve / Reject / Request
 * changes, minimal charcoal + amber. The server owns the truth:
 * only someone other than the creator can decide, first decision is
 * final. Live via 'voidchat-approval-update', refetch on reconnect,
 * stale frames dropped by version (same pattern as PollCard).
 */
const DECISION_LABEL: Record<ApprovalAction, string> = {
  approve: '✅ Approved',
  reject: '❌ Rejected',
  changes: '✏️ Changes requested',
};

export const ApprovalCard: React.FC<{ roomCode: string; approvalId: string; username: string }> = React.memo(({ roomCode, approvalId, username }) => {
  const [card, setCard] = useState<ChatApproval | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [decideError, setDecideError] = useState('');
  const [pending, setPending] = useState<ApprovalAction | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  // Compact by default (v1.2.70): label/title/asked-by/buttons only;
  // detail, link and decision note open on demand.
  const [expanded, setExpanded] = useState(false);
  const [note, setNote] = useState('');
  const versionRef = useRef(-1);
  const liveRef = useRef(true);

  const applyCard = useCallback((next: ChatApproval) => {
    if (next.version < versionRef.current) return;
    versionRef.current = next.version;
    setCard(next);
    setLoadError(false);
  }, []);

  const load = useCallback((force = false) => {
    listApprovals(roomCode, force)
      .then((list) => {
        if (!liveRef.current) return;
        const found = list.find((a) => a.id === approvalId) || null;
        if (found) applyCard(found);
        else setLoadError(true);
      })
      .catch(() => { if (liveRef.current) setLoadError(true); });
  }, [roomCode, approvalId, applyCard]);

  useEffect(() => {
    liveRef.current = true;
    load();
    const onUpdate = (e: Event) => {
      const d = (e as CustomEvent).detail as { approvalId: string; decision: ChatApproval['decision']; version?: number };
      if (d.approvalId !== approvalId) return;
      if (typeof d.version === 'number' && d.version < versionRef.current) return;
      if (typeof d.version === 'number') versionRef.current = d.version;
      setCard((c) => (c ? { ...c, decision: d.decision, version: d.version ?? c.version } : c));
      load(true);
    };
    const onRefetch = () => load(true);
    window.addEventListener('voidchat-approval-update', onUpdate);
    window.addEventListener('voidchat-approval-refetch', onRefetch);
    return () => {
      liveRef.current = false;
      window.removeEventListener('voidchat-approval-update', onUpdate);
      window.removeEventListener('voidchat-approval-refetch', onRefetch);
    };
  }, [roomCode, approvalId, load]);

  if (!card) {
    return (
      <div className="text-xs opacity-80" role="status">
        {loadError ? (
          <span>✅ Approval card unavailable{' '}
            <button type="button" className="min-h-11 px-2 underline cursor-pointer" onClick={() => { setLoadError(false); load(true); }}>Retry</button>
          </span>
        ) : '✅ Approval card loading…'}
      </div>
    );
  }

  const mine = card.createdBy.toLowerCase() === username.toLowerCase();
  const decide = (action: ApprovalAction, withNote = '') => {
    if (pending !== null) return;
    setPending(action);
    setDecideError('');
    decideApproval(roomCode, approvalId, action, withNote)
      .then((next) => { if (liveRef.current) { applyCard(next); setNoteOpen(false); setNote(''); } })
      .catch((err: unknown) => {
        if (!liveRef.current) return;
        // Already decided (409) or own card (403): refetch the truth
        // instead of leaving stale buttons on screen.
        load(true);
        setDecideError(err instanceof Error && err.message ? err.message : 'Decision failed — please try again.');
      })
      .finally(() => { if (liveRef.current) setPending(null); });
  };

  return (
    <div className="w-full min-w-[min(240px,100%)] rounded-xl border border-amber-400/40 bg-black/25 px-3 py-2" onClick={(e) => e.stopPropagation()}>
      <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-300">Approval</div>
      <div className="font-semibold mt-0.5 [overflow-wrap:anywhere]">{card.title}</div>
      <div className="text-[11px] opacity-70 mt-0.5">Asked by {card.createdBy}</div>
      {(card.detail || card.link || card.decision?.note) && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((o) => !o)}
          className="mt-1 min-h-11 px-2 text-sm text-amber-300 underline cursor-pointer">
          {expanded ? 'Hide details' : 'Show details'}
        </button>
      )}
      {expanded && card.detail && <div className="text-sm opacity-90 mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{card.detail}</div>}
      {expanded && card.link && (
        <a href={card.link} target="_blank" rel="noopener noreferrer" className="flex min-h-11 items-center text-sm text-amber-300 underline mt-1 break-all">
          {card.link}
        </a>
      )}
      {card.decision ? (
        <div className="mt-2 text-sm">
          <span className="font-semibold">{DECISION_LABEL[card.decision.action]}</span>
          <span className="opacity-80"> by {card.decision.by} · {new Date(card.decision.at).toLocaleString()}</span>
          {expanded && card.decision.note && <div className="mt-1 text-sm opacity-90 whitespace-pre-wrap [overflow-wrap:anywhere]">“{card.decision.note}”</div>}
        </div>
      ) : mine ? (
        <div className="mt-2 text-xs opacity-80" role="status">⏳ Waiting for a decision — you cannot approve your own card.</div>
      ) : (
        <div className="mt-2.5">
          <div className="flex flex-wrap gap-1.5">
            <button type="button" disabled={pending !== null} onClick={() => decide('approve')}
              className="min-h-11 rounded-full bg-amber-400 text-black font-semibold text-sm px-4 py-2.5 cursor-pointer disabled:opacity-50 disabled:cursor-wait">
              {pending === 'approve' ? 'Approving…' : 'Approve'}
            </button>
            <button type="button" disabled={pending !== null} onClick={() => decide('reject')}
              className="min-h-11 rounded-full bg-white/10 text-sm px-4 py-2.5 cursor-pointer disabled:opacity-50 disabled:cursor-wait">
              {pending === 'reject' ? 'Rejecting…' : 'Reject'}
            </button>
            <button type="button" disabled={pending !== null} aria-expanded={noteOpen}
              onClick={() => setNoteOpen((o) => !o)}
              className="min-h-11 rounded-full bg-white/10 text-sm px-4 py-2.5 cursor-pointer disabled:opacity-50 disabled:cursor-wait">
              Request changes
            </button>
          </div>
          {noteOpen && (
            <div className="mt-2 space-y-1.5">
              <textarea value={note} onChange={(e) => { setNote(e.target.value); setDecideError(''); }}
                placeholder="What should change?" aria-label="What should change" rows={2} maxLength={500}
                className="w-full bg-[#0E1621] rounded-lg px-3 py-2 text-sm outline-none" />
              <button type="button" disabled={pending !== null || !note.trim()}
                onClick={() => decide('changes', note.trim())}
                className="min-h-11 rounded-full bg-amber-400 text-black font-semibold text-sm px-4 py-2.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">
                {pending === 'changes' ? 'Sending…' : 'Send request'}
              </button>
            </div>
          )}
        </div>
      )}
      {decideError && <div role="alert" className="text-[11px] text-rose-300 mt-1.5">{decideError}</div>}
    </div>
  );
});
