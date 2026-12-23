import React, { useEffect, useMemo, useRef, useState } from 'react';
import { clearChatHistory, listGroups, listUsers, manageGroup, ChatGroup } from '../../services/api.ts';
import { TimelineItem } from '../../types/protocol.ts';
import { VoiceNotePlayer } from './VoiceNotePlayer.tsx';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { copyToClipboard } from '../../utils/format.ts';

type InfoTab = 'info' | 'media' | 'files' | 'links' | 'voice';

interface GroupInfoPanelProps {
  roomCode: string;
  username: string;
  chatTitle?: string;
  chatKind?: 'chat' | 'channel' | 'saved';
  /** Cloud chat: history is stored on the server, not end-to-end encrypted. */
  storedChat?: boolean;
  messages?: TimelineItem[];
  /** Live-session peers with safety numbers (ephemeral keys). */
  peers?: Array<{ id: string; name: string; fingerprint?: string; verified: boolean }>;
  onSetVerified?: (peerId: string, verified: boolean) => void;
  /** Shared tabs only see the loaded timeline; older pages may hold more. */
  hasMoreHistory?: boolean;
  loadingOlderHistory?: boolean;
  onLoadOlder?: () => void;
  onClose: () => void;
  /** After leaving the group / clearing history from this panel. */
  onLeftGroup?: () => void;
  onHistoryCleared?: () => void;
}

/** Telegram Info & Shared Media panel: members, admins, permissions, topics, invite link, Media/Files/Links/Voice tabs. */
export const GroupInfoPanel: React.FC<GroupInfoPanelProps> = ({
  roomCode,
  username,
  chatTitle,
  chatKind = 'chat',
  storedChat = false,
  messages = [],
  peers = [],
  onSetVerified,
  hasMoreHistory = false,
  loadingOlderHistory = false,
  onLoadOlder,
  onClose,
  onLeftGroup,
  onHistoryCleared,
}) => {
  const trapRef = useFocusTrap<HTMLDivElement>();
  const [group, setGroup] = useState<ChatGroup | null>(null);
  const [tab, setTab] = useState<InfoTab>('info');
  const [addName, setAddName] = useState('');
  const [addResults, setAddResults] = useState<string[]>([]);
  const [addSearchError, setAddSearchError] = useState(false);
  const [addSearching, setAddSearching] = useState(false);
  const [topic, setTopic] = useState('');
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState<{ title: string; description: string; confirmLabel: string; run: () => void } | null>(null);

  const load = () => listGroups().then((gs) => setGroup(gs.find((g) => g.roomCode === roomCode) || null)).catch(() => setNote('Could not load group info.'));
  useEffect(() => { void load(); }, [roomCode]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Serialized: parallel actions used to apply whole-object responses
  // out of order, resurrecting stale member/admin/visibility state.
  const [actBusy, setActBusy] = useState(false);
  const actBusyRef = useRef(false);
  const act = (action: string, target?: string, value?: boolean, doneNote?: string): Promise<boolean> => {
    if (!group || actBusyRef.current) return Promise.resolve(false);
    actBusyRef.current = true; setActBusy(true);
    return manageGroup(group.id, action, target, value)
      .then((g) => { setGroup(g); if (doneNote) setNote(doneNote); return true; })
      .catch((e) => { setNote(e instanceof Error ? e.message : 'Failed'); return false; })
      .finally(() => { actBusyRef.current = false; setActBusy(false); });
  };

  const shared = useMemo(() => {
    const msgs = messages.filter((m): m is Extract<TimelineItem, { kind: 'message' }> => m.kind === 'message' && !m.isDeleted);
    // Media = photos AND videos (a video counted as a generic file
    // made the Media tab look empty); bundle attachments count too.
    const attsOf = (m: (typeof msgs)[number]) => m.attachments?.length ? m.attachments : (m.attachment ? [m.attachment] : []);
    const media = msgs.flatMap((m) => m.isViewOnce ? [] : attsOf(m)
      .filter((a) => a.type?.startsWith('image/') || a.type?.startsWith('video/'))
      .map((a) => ({ id: `${m.id}-${a.name}`, attachment: a })));
    const files = msgs.filter((m) => m.attachment && !m.attachment.type?.startsWith('image/')
      && !m.attachment.type?.startsWith('video/') && !m.isVoiceNote);
    const voice = msgs.filter((m) => m.isVoiceNote && !m.isViewOnce);
    const links: Array<{ id: string; url: string; sender: string; ts: number }> = [];
    const urlRe = /https?:\/\/[^\s<>]+/gi;
    for (const m of msgs) {
      const found = m.text?.match(urlRe);
      if (found) {
        for (const u of found) links.push({ id: `${m.id}-${u}`, url: u, sender: m.senderName, ts: m.timestamp });
      }
    }
    return { media, files, links, voice };
  }, [messages]);

  const isAdmin = Boolean(group && (group.createdBy === username || (group.admins || []).includes(username)));
  // Add-member autocomplete: same username search as New Chat. Members,
  // banned users, yourself and bots never appear; a failed search says so
  // instead of looking like "no such user".
  useEffect(() => {
    let alive = true;
    const q = addName.trim();
    if (!isAdmin || !group || !q) { setAddResults([]); setAddSearchError(false); setAddSearching(false); return; }
    setAddSearching(true);
    const t = setTimeout(() => {
      listUsers(q)
        .then((u) => {
          if (!alive) return;
          const taken = new Set([...group.members, ...(group.banned || []), username].map((x) => x.toLowerCase()));
          setAddResults(u.filter((x) => !taken.has(x.toLowerCase()) && !x.endsWith('_bot')));
          setAddSearchError(false);
        })
        .catch(() => { if (alive) { setAddResults([]); setAddSearchError(true); } })
        .finally(() => { if (alive) setAddSearching(false); });
    }, 200);
    return () => { alive = false; clearTimeout(t); };
  }, [addName, isAdmin, group, username]);
  const invite = group?.inviteCode ? `${window.location.origin}/?invite=${group.inviteCode}` : '';
  const heading = group ? group.name : chatTitle || (chatKind === 'channel' ? 'Channel info' : chatKind === 'saved' ? 'Saved Messages' : 'Chat info');

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center tc-modal-backdrop" onClick={onClose}>
      <div ref={trapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={heading} className="tc-modal-panel bg-[#17212B] text-white rounded-2xl w-full max-w-md flex flex-col overflow-hidden shadow-2xl border border-black/40" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center px-5 pt-4 pb-3 border-b border-black/30">
          <h2 className="font-semibold text-lg truncate">{heading}</h2>
          <button type="button" aria-label="Close group info" onClick={onClose} className="ml-auto w-11 h-11 shrink-0 grid place-items-center rounded-full text-[#8B9BAB] hover:text-white hover:bg-[#202B36] cursor-pointer"><svg width="18" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>

        {/* Telegram Shared Content Tabs */}
        <div className="flex border-b border-black/30 px-2 text-[13px] font-medium bg-[#17212B] overflow-x-auto no-scrollbar" role="tablist" aria-label="Shared content">
          {([
            ['info', 'Info'],
            ['media', `Media (${shared.media.length})`],
            ['files', `Files (${shared.files.length})`],
            ['links', `Links (${shared.links.length})`],
            ['voice', `Voice (${shared.voice.length})`],
          ] as Array<[InfoTab, string]>).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`min-h-11 px-3 py-2.5 border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                tab === id ? 'border-[#3390EC] text-[#6AB3F3]' : 'border-transparent text-[#8B9BAB] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab !== 'info' && hasMoreHistory && (
          <div className="flex items-center gap-2 px-5 py-2 bg-[#182533] border-b border-black/30 text-xs text-[#8B9BAB]">
            <span className="flex-1">Showing loaded messages only — older shared content may exist.</span>
            {onLoadOlder && (
              <button type="button" disabled={loadingOlderHistory} onClick={onLoadOlder}
                className="min-h-11 px-2 text-[#6AB3F3] hover:underline cursor-pointer disabled:opacity-50 shrink-0">
                {loadingOlderHistory ? 'Loading…' : 'Load older'}
              </button>
            )}
          </div>
        )}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5 pb-6 space-y-4">
          {tab === 'info' && (
            <>
            {chatKind !== 'saved' && (
              <div className="border border-black/30 rounded-xl p-3 space-y-2">
                <h3 className="font-medium text-sm">Encryption — safety numbers</h3>
                {storedChat ? (
                  <p className="text-xs text-[#8B9BAB]">This is a cloud chat: messages and files are stored on the server so they reach the other person when they come online — this chat is not end-to-end encrypted. Safety numbers below cover only the live session (calls), not stored history.</p>
                ) : (
                  <p className="text-xs text-[#8B9BAB]">Safety numbers apply to this session only — they change on reconnect or in a new session, so compare again. Compare over another channel (call or in person) and mark verified only if they match.</p>
                )}
                {peers.length === 0 && <p className="text-xs text-[#8B9BAB]">No peers online right now — safety numbers are generated after live key exchange.</p>}
                {peers.map((peer) => (
                  <div key={peer.id} className="bg-[#242F3D] rounded-xl p-2.5 space-y-1.5">
                    <div className="flex items-center gap-2 text-sm">
                      <span className="font-medium truncate">{peer.name}</span>
                      <span className={peer.verified ? 'text-[11px] text-emerald-400' : 'text-[11px] text-amber-400'}>
                        {peer.fingerprint ? (peer.verified ? '✓ verified (this session)' : 'not verified') : 'key exchange pending'}
                      </span>
                    </div>
                    {peer.fingerprint && (
                      <>
                        <div className="font-mono text-[13px] tracking-wide break-all">{peer.fingerprint}</div>
                        <div className="flex gap-3 text-xs">
                          <button type="button" className="text-[#6AB3F3] cursor-pointer" onClick={() => { void copyToClipboard(peer.fingerprint || '').then((ok) => setNote(ok ? 'Safety number copied.' : 'Copy failed — copy it manually.')); }}>Copy</button>
                          {onSetVerified && (
                            <button type="button" className="text-[#6AB3F3] cursor-pointer" onClick={() => onSetVerified(peer.id, !peer.verified)}>
                              {peer.verified ? 'Unmark verified' : 'Mark verified'}
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
            {!group ? (
              <div className="space-y-2 text-sm text-[#8B9BAB]">
                <p className="text-white font-medium">{heading}</p>
                <p>Room Code: <span className="text-[#6AB3F3] font-mono">{roomCode}</span></p>
                <p>{storedChat
                  ? 'Cloud chat — messages are stored on the server and delivered when the other person comes online. Switch tabs above to browse shared Media, Files, Links, and Voice messages.'
                  : 'End-to-end encrypted in-browser session. Switch tabs above to browse shared Media, Files, Links, and Voice messages.'}</p>
              </div>
            ) : (
              <>
                <div>
                  <h3 className="font-medium mb-1">Members ({group.members.length})</h3>
                  {group.members.map((m) => (
                    <div key={m} className="flex items-center gap-2 py-1 text-sm">
                      <span className="tc-avatar w-8 h-8 rounded-full bg-[#3390EC] flex items-center justify-center text-xs font-bold">{m.slice(0, 2).toUpperCase()}</span>
                      <span>{m}</span>
                      {(group.admins || []).includes(m) && <span className="text-[11px] text-[#3390EC]">admin</span>}
                      {group.createdBy === m && <span className="text-[11px] text-amber-400">owner</span>}
                      {isAdmin && m !== username && (
                        <span className="ml-auto flex gap-2 text-xs">
                          {(group.admins || []).includes(m)
                            ? <button type="button" disabled={actBusy} className="text-[#8B9BAB] cursor-pointer disabled:opacity-50" onClick={() => act('demote', m)}>Demote</button>
                            : <button type="button" disabled={actBusy} className="text-[#3390EC] cursor-pointer disabled:opacity-50" onClick={() => act('promote', m)}>Make admin</button>}
                          <button type="button" disabled={actBusy} className="text-red-400 cursor-pointer disabled:opacity-50" onClick={() => act('remove', m)}>Remove</button>
                          {group.createdBy !== m && (
                            <button type="button" disabled={actBusy} className="text-red-400 font-semibold cursor-pointer disabled:opacity-50"
                              onClick={() => setConfirm({ title: `Ban ${m}?`, description: 'They will be removed from the group and cannot rejoin even with the invite link. Only an admin can unban them.', confirmLabel: 'Ban', run: () => { void act('ban', m, undefined, `${m} banned ✓`); } })}>Ban</button>
                          )}
                        </span>
                      )}
                    </div>
                  ))}
                  <h4 className="font-medium text-sm mt-3 mb-1">Add member</h4>
                  {isAdmin ? (
                    <div>
                      <div className="flex gap-2">
                        <input value={addName} onChange={(e) => setAddName(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); const name = addName.trim(); if (name) void act('add', name).then((ok) => { if (ok) setAddName(''); }); } }}
                          placeholder="Search username to add" aria-label="Add member username" className="flex-1 min-w-0 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
                        <button type="button" disabled={actBusy || !addName.trim()} className="bg-[#3390EC] rounded-xl px-3 cursor-pointer disabled:opacity-50" onClick={() => { const name = addName.trim(); if (name) void act('add', name).then((ok) => { if (ok) setAddName(''); }); }}>Add</button>
                      </div>
                      {addSearchError && <p role="alert" className="text-xs text-red-400 mt-1.5">Search failed — check your connection and try again.</p>}
                      {!addSearchError && addName.trim() && !addSearching && addResults.length === 0 && (
                        <p className="text-xs text-[#8B9BAB] mt-1.5">No matching user to add.</p>
                      )}
                      {addResults.length > 0 && (
                        <div className="mt-1.5 max-h-40 overflow-y-auto rounded-xl bg-[#0E1621]/60 p-1">
                          {addResults.map((u) => (
                            <button key={u} type="button" disabled={actBusy} aria-label={`Add ${u} to group`}
                              onClick={() => void act('add', u, undefined, `${u} added ✓`).then((ok) => { if (ok) setAddName(''); })}
                              className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-[#202B36] cursor-pointer text-left disabled:opacity-50">
                              <span className="tc-avatar w-8 h-8 rounded-full shrink-0 bg-[#3390EC] flex items-center justify-center text-xs font-bold">{u.slice(0, 2).toUpperCase()}</span>
                              <span className="flex-1 truncate text-sm">{u}</span>
                              <span className="text-xs text-[#6AB3F3] shrink-0">Add</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-[#8B9BAB]">Only admins can add members and view the invite link. Ask an admin to add someone.</p>
                  )}
                  {isAdmin && (group.banned || []).length > 0 && (
                    <div className="mt-3">
                      <h4 className="font-medium text-sm mb-1">Banned ({(group.banned || []).length})</h4>
                      {(group.banned || []).map((u) => (
                        <div key={u} className="flex items-center gap-2 py-1 text-sm">
                          <span className="w-8 h-8 rounded-full bg-[#242F3D] flex items-center justify-center text-xs font-bold text-red-400">{u.slice(0, 2).toUpperCase()}</span>
                          <span>{u}</span>
                          <button type="button" disabled={actBusy} className="ml-auto text-xs text-[#3390EC] cursor-pointer disabled:opacity-50"
                            onClick={() => void act('unban', u, undefined, `${u} unbanned ✓`)}>Unban</button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={Boolean(group.onlyAdminsPost)} disabled={!isAdmin || actBusy}
                    onChange={(e) => act('permission', undefined, e.target.checked)} />
                  Only admins can post {!isAdmin && <span className="text-[#8B9BAB]">(admin only setting)</span>}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={group.visibility === 'private'} disabled={!isAdmin || actBusy}
                    onChange={(e) => act('visibility', undefined, e.target.checked)} />
                  Private group (invite link only) {!isAdmin && <span className="text-[#8B9BAB]">(admin only setting)</span>}
                </label>
                <div>
                  <h3 className="font-medium mb-1">Topics</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {(group.topics || []).map((t) => <span key={t} className="bg-[#242F3D] rounded-full px-3 py-1 text-sm"># {t}</span>)}
                    {(group.topics || []).length === 0 && <span className="text-sm text-[#8B9BAB]">No topics yet</span>}
                  </div>
                  {isAdmin ? (
                    <div className="flex gap-2 mt-2">
                      <input value={topic} maxLength={60} onChange={(e) => setTopic(e.target.value)} placeholder="New topic (60 characters max)" aria-label="New topic" className="flex-1 min-w-0 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
                      <button type="button" disabled={actBusy} className="bg-[#242F3D] rounded-xl px-3 cursor-pointer disabled:opacity-50 shrink-0 whitespace-nowrap" onClick={() => { const t = topic.trim(); if (t) void act('topic', t).then((ok) => { if (ok) setTopic(''); }); }}>Create topic</button>
                    </div>
                  ) : (
                    <p className="text-xs text-[#8B9BAB] mt-1">Only admins can create topics.</p>
                  )}
                </div>
                {(invite || isAdmin) && (
                  <div>
                    <h3 className="font-medium mb-1">Invite link</h3>
                    {invite ? (
                      <div className="flex gap-2">
                        <input readOnly value={invite} aria-label="Invite link" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-xs outline-none" />
                        <button type="button" className="bg-[#3390EC] rounded-xl px-3 text-sm cursor-pointer"
                          onClick={() => { void copyToClipboard(invite).then((ok) => setNote(ok ? 'Invite link copied ✓' : 'Copy failed — select the link and copy manually.')); }}>Copy</button>
                        {isAdmin && (
                          <button type="button" disabled={actBusy} className="bg-[#242F3D] rounded-xl px-3 text-sm cursor-pointer disabled:opacity-50"
                            onClick={() => setConfirm({ title: 'Reset invite link?', description: 'The old link will stop working immediately. Anyone who has it will no longer be able to join.', confirmLabel: 'Reset link', run: () => { void act('rotate-invite', undefined, undefined, 'Invite link reset ✓ — old link no longer works'); } })}>Reset link</button>
                        )}
                      </div>
                    ) : (
                      <button type="button" disabled={actBusy} className="bg-[#242F3D] rounded-xl px-3 py-2 text-sm cursor-pointer disabled:opacity-50"
                        onClick={() => { void act('rotate-invite', undefined, undefined, 'Invite link created ✓'); }}>Create invite link</button>
                    )}
                    {group?.visibility !== 'private' && <p className="text-xs text-[#8B9BAB] mt-1">This group is public — anyone (except banned users) can join from the group list. Only admins can see the invite link. Make it private to require the link; the old link will reset automatically.</p>}
                  </div>
                )}
                <div className="border-t border-black/30 pt-3 space-y-2">
                  {isAdmin && (
                    <button type="button" disabled={actBusy} className="block w-full text-left text-[15px] text-rose-400 cursor-pointer disabled:opacity-50"
                      onClick={() => setConfirm({ title: 'Clear history?', description: 'All messages and files in this group will be deleted for everyone. This cannot be undone.', confirmLabel: 'Clear history', run: () => { void clearChatHistory(roomCode).then(() => { setNote('History cleared ✓'); onHistoryCleared?.(); }).catch((e) => setNote(e instanceof Error ? e.message : 'Failed')); } })}>
                      Clear history
                    </button>
                  )}
                  <button type="button" disabled={actBusy} className="block w-full text-left text-[15px] text-rose-400 cursor-pointer disabled:opacity-50"
                    onClick={() => setConfirm({ title: 'Leave group?', description: group.createdBy === username ? 'You are the owner — ownership will pass to the next admin or member. You will stop receiving messages from this group.' : 'You will stop receiving messages from this group. An admin can add you back.', confirmLabel: 'Leave group', run: () => { void act('leave').then((ok) => { if (ok) { onClose(); onLeftGroup?.(); } }); } })}>
                    Leave group
                  </button>
                </div>
              </>
            )}
            </>
          )}
          {note && <p role="status" className="text-sm text-[#8B9BAB]">{note}</p>}

          {tab === 'media' && (
            shared.media.length === 0 ? <p className="text-sm text-[#8B9BAB]">{hasMoreHistory ? 'No shared photos or videos in loaded messages yet.' : 'No shared photos or videos yet.'}</p> : (
              <div className="grid grid-cols-3 gap-1.5">
                {shared.media.map((m) => (
                  <a key={m.id} href={m.attachment.streamUrl || m.attachment.dataUrl} target="_blank" rel="noopener noreferrer"
                    aria-label={m.attachment.type?.startsWith('video/') ? `Video ${m.attachment.name}` : `Photo ${m.attachment.name}`}
                    className="relative aspect-square rounded-lg overflow-hidden bg-[#242F3D]">
                    {m.attachment.type?.startsWith('video/') ? (
                      m.attachment.posterDataUrl
                        ? <img src={m.attachment.posterDataUrl} alt="" loading="lazy" className="w-full h-full object-cover" />
                        : <span className="flex w-full h-full items-center justify-center text-xs text-[#8B9BAB] px-1 text-center break-all">{m.attachment.name}</span>
                    ) : (
                      <img src={m.attachment.streamUrl || m.attachment.dataUrl} alt={m.attachment.name} loading="lazy" className="w-full h-full object-cover" />
                    )}
                    {m.attachment.type?.startsWith('video/') && (
                      <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/60 text-[10px] text-white">Video</span>
                    )}
                  </a>
                ))}
              </div>
            )
          )}

          {tab === 'files' && (
            shared.files.length === 0 ? <p className="text-sm text-[#8B9BAB]">{hasMoreHistory ? 'No shared files in loaded messages yet.' : 'No shared files yet.'}</p> : (
              <div className="space-y-2">
                {shared.files.map((m) => (
                  <a key={m.id} href={m.attachment!.streamUrl ? `${m.attachment!.streamUrl}&download=1` : m.attachment!.dataUrl} download={m.attachment!.name} className="flex items-center justify-between p-2.5 rounded-xl bg-[#242F3D] hover:bg-[#2B5278]/50 text-sm">
                    <span className="truncate pr-2">{m.attachment!.name}</span>
                    <span className="text-xs text-[#6AB3F3] shrink-0">Download</span>
                  </a>
                ))}
              </div>
            )
          )}

          {tab === 'links' && (
            shared.links.length === 0 ? <p className="text-sm text-[#8B9BAB]">{hasMoreHistory ? 'No shared links in loaded messages yet.' : 'No shared links yet.'}</p> : (
              <div className="space-y-2">
                {shared.links.map((l) => (
                  <a key={l.id} href={l.url} target="_blank" rel="noopener noreferrer" className="block p-2.5 rounded-xl bg-[#242F3D] hover:bg-[#2B5278]/50 text-xs">
                    <div className="text-[#6AB3F3] truncate">{l.url}</div>
                    <div className="text-[#8B9BAB] mt-0.5">{l.sender}</div>
                  </a>
                ))}
              </div>
            )
          )}

          {tab === 'voice' && (
            shared.voice.length === 0 ? <p className="text-sm text-[#8B9BAB]">{hasMoreHistory ? 'No voice messages in loaded messages yet.' : 'No voice messages yet.'}</p> : (
              <div className="space-y-2">
                {shared.voice.map((m) => (
                  <div key={m.id} className="p-2.5 rounded-xl bg-[#242F3D]">
                    <div className="text-xs text-[#8B9BAB] mb-1">{m.senderName}</div>
                    {m.attachment?.dataUrl ? (
                      <VoiceNotePlayer dataUrl={m.attachment.dataUrl} durationSec={m.voiceDurationSec} isOwn={m.senderName === username} />
                    ) : (
                      <span className="text-xs text-[#8B9BAB]">Voice note — open the chat to play</span>
                    )}
                  </div>
                ))}
              </div>
            )
          )}
        </div>
      </div>
      <ConfirmationModal
        isOpen={!!confirm}
        title={confirm?.title || ''}
        description={confirm?.description || ''}
        confirmLabel={confirm?.confirmLabel || 'Confirm'}
        onConfirm={() => confirm?.run()}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
};
