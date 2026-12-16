import React, { useEffect, useState } from 'react';
import { listGroups, manageGroup, ChatGroup } from '../../services/api.ts';

/** Phase 5: members, admins, permissions, topics, invite link. */
export const GroupInfoPanel: React.FC<{ roomCode: string; username: string; onClose: () => void }> = ({ roomCode, username, onClose }) => {
  const [group, setGroup] = useState<ChatGroup | null>(null);
  const [addName, setAddName] = useState('');
  const [topic, setTopic] = useState('');
  const [note, setNote] = useState('');
  const load = () => listGroups().then((gs) => setGroup(gs.find((g) => g.roomCode === roomCode) || null)).catch(() => undefined);
  useEffect(() => { void load(); }, [roomCode]);
  const act = (action: string, target?: string, value?: boolean) => {
    if (!group) return;
    manageGroup(group.id, action, target, value).then(setGroup).catch((e) => setNote(e instanceof Error ? e.message : 'Failed'));
  };
  const isAdmin = Boolean(group && (group.createdBy === username || (group.admins || []).includes(username)));
  const invite = group?.inviteCode ? `${window.location.origin}/?invite=${group.inviteCode}` : '';
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-[#17212B] text-white rounded-2xl w-full max-w-md max-h-[88vh] overflow-auto p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center"><h2 className="font-semibold text-lg">{group ? group.name : 'Group info'}</h2>
          <button type="button" onClick={onClose} className="ml-auto cursor-pointer">✕</button></div>
        {!group ? <p className="text-sm text-[#8B9BAB]">Group details not found (TEAM12 / personal chat).</p> : (<>
          <div>
            <h3 className="font-medium mb-1">Members ({group.members.length})</h3>
            {group.members.map((m) => (
              <div key={m} className="flex items-center gap-2 py-1 text-sm">
                <span className="w-8 h-8 rounded-full bg-[#3390EC] flex items-center justify-center text-xs font-bold">{m.slice(0, 2).toUpperCase()}</span>
                <span>{m}</span>
                {(group.admins || []).includes(m) && <span className="text-[11px] text-[#3390EC]">admin</span>}
                {group.createdBy === m && <span className="text-[11px] text-amber-400">owner</span>}
                {isAdmin && m !== username && (
                  <span className="ml-auto flex gap-2 text-xs">
                    {(group.admins || []).includes(m)
                      ? <button type="button" className="text-[#8B9BAB] cursor-pointer" onClick={() => act('demote', m)}>Demote</button>
                      : <button type="button" className="text-[#3390EC] cursor-pointer" onClick={() => act('promote', m)}>Make admin</button>}
                    <button type="button" className="text-red-400 cursor-pointer" onClick={() => act('remove', m)}>Remove</button>
                  </span>)}
              </div>))}
            <div className="flex gap-2 mt-2">
              <input value={addName} onChange={(e) => setAddName(e.target.value)} placeholder="Add member username" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
              <button type="button" className="bg-[#3390EC] rounded-xl px-3 cursor-pointer" onClick={() => { if (addName.trim()) { act('add', addName.trim()); setAddName(''); } }}>Add</button>
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={Boolean(group.onlyAdminsPost)} disabled={!isAdmin}
              onChange={(e) => act('permission', undefined, e.target.checked)} />
            Only admins can post {!isAdmin && <span className="text-[#8B9BAB]">(admin only setting)</span>}
          </label>
          <div>
            <h3 className="font-medium mb-1">Topics</h3>
            <div className="flex flex-wrap gap-1.5">
              {(group.topics || []).map((t) => <span key={t} className="bg-[#242F3D] rounded-full px-3 py-1 text-sm"># {t}</span>)}
              {(group.topics || []).length === 0 && <span className="text-sm text-[#8B9BAB]">No topics yet</span>}
            </div>
            <div className="flex gap-2 mt-2">
              <input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="New topic" className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-sm outline-none" />
              <button type="button" className="bg-[#242F3D] rounded-xl px-3 cursor-pointer" onClick={() => { if (topic.trim()) { act('topic', topic.trim()); setTopic(''); } }}>Create topic</button>
            </div>
          </div>
          {invite && <div>
            <h3 className="font-medium mb-1">Invite link</h3>
            <div className="flex gap-2">
              <input readOnly value={invite} className="flex-1 bg-[#242F3D] rounded-xl px-3 py-2 text-xs outline-none" />
              <button type="button" className="bg-[#3390EC] rounded-xl px-3 text-sm cursor-pointer"
                onClick={() => { void navigator.clipboard?.writeText(invite); setNote('Invite link copied ✓'); }}>Copy</button>
            </div>
          </div>}
          {note && <p className="text-sm text-[#8B9BAB]">{note}</p>}
        </>)}
      </div>
    </div>
  );
};
