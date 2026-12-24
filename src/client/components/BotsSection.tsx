import React, { useEffect, useRef, useState } from 'react';
import { Bot, Copy, Check, Plus, RefreshCw, Ban, Webhook, ScrollText, ChevronDown, Send } from 'lucide-react';
import {
  listBots, createBot, updateBot, rotateBotToken, revokeBot, listBotAudit, sendBotTestMessage,
  listBotChatOptions, BotInfo, BotAuditEntry, BotChatOption, ApiError,
} from '../../services/api.ts';

export const BOT_EVENTS = [
  'message.created', 'message.edited', 'message.deleted',
  'message.delivered', 'message.read', 'approval.created', 'approval.decided',
] as const;
export const MAX_ACTIVE_BOTS = 10;

/**
 * Settings → Bots / API (v1.2.82). Minimal Telegram-style management
 * for scoped bot tokens, so an agent owner never needs a browser
 * console: create a bot for chosen chats, copy the token once,
 * rotate / revoke, set or remove the webhook, read the audit log.
 * The plain token and webhook secret exist only in the one-time
 * reveal panel state below — never stored, never shown again; the
 * list carries the token prefix only.
 */
export const BotsSection: React.FC = () => {
  const [bots, setBots] = useState<BotInfo[] | null>(null);
  const [chats, setChats] = useState<BotChatOption[]>([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const busyRef = useRef(false);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [webhook, setWebhook] = useState('');
  const [events, setEvents] = useState<string[]>([...BOT_EVENTS]);
  const [savedConfirm, setSavedConfirm] = useState(false);
  const [reauth, setReauth] = useState<{ retry: (password: string) => Promise<void> } | null>(null);
  const [reauthPw, setReauthPw] = useState('');
  const [editId, setEditId] = useState('');
  const [editName, setEditName] = useState('');
  const [editChats, setEditChats] = useState<string[]>([]);
  const [editEvents, setEditEvents] = useState<string[]>([...BOT_EVENTS]);

  // One-time secrets: shown once after create/rotate/webhook-set,
  // cleared on Done. Never persisted anywhere.
  const [reveal, setReveal] = useState<{ title: string; token?: string; webhookSecret?: string; conversations?: string[] } | null>(null);
  // API test from the token dialog (v1.2.83, bina-ID shortcut
  // v1.2.87): result of sending one real bot-API message with
  // the token still on screen.
  const [testBusy, setTestBusy] = useState(false);
  const testBusyRef = useRef(false);
  const [testResult, setTestResult] = useState<{ messageId: string; state: string; conversationId: string } | null>(null);
  const [testError, setTestError] = useState('');
  // v1.2.89: send outcome unknown (message may already be in the
  // chat). The button then stays disabled for this dialog — a new
  // click would use a new idempotency key and could duplicate.
  const [testUncertain, setTestUncertain] = useState(false);
  const [copied, setCopied] = useState('');
  useEffect(() => {
    setTestResult(null); setTestError(''); setTestBusy(false);
    testBusyRef.current = false; setTestUncertain(false);
  }, [reveal]);

  const [openId, setOpenId] = useState('');
  const [confirmAction, setConfirmAction] = useState('');
  const [webhookDraft, setWebhookDraft] = useState('');
  const [audit, setAudit] = useState<Record<string, BotAuditEntry[]>>({});

  const labelOf = (roomCode: string) =>
    chats.find((c) => c.roomCode === roomCode)?.label || roomCode;

  const load = () => {
    listBots().then(setBots).catch((err) => {
      setBots([]);
      setNote(err instanceof Error && err.message ? err.message : 'Bots could not load — reopen Settings to retry.');
    });
    listBotChatOptions().then(setChats).catch(() => setChats([]));
  };
  useEffect(load, []);

  const act = (key: string, fn: (password?: string) => Promise<void>, failNote: string) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(key); setNote('');
    fn().catch((err) => {
      // Old session: server asks for the password once, then the
      // same action retries with it. Nothing was done yet.
      if (err instanceof ApiError && err.status === 401 && /Re-auth required/.test(err.message)) {
        setReauth({ retry: (password) => fn(password) });
        return;
      }
      setNote(err instanceof Error && err.message ? err.message : failNote);
    }).finally(() => { busyRef.current = false; setBusy(''); });
  };

  const copy = (label: string, value: string) => {
    if (!navigator.clipboard) { setNote('Copy is not available here — select the text and copy it by hand.'); return; }
    navigator.clipboard.writeText(value)
      .then(() => { setCopied(label); window.setTimeout(() => setCopied(''), 2000); })
      .catch(() => setNote('Copy failed — select the text and copy it by hand.'));
  };

  const togglePick = (roomCode: string) =>
    setPicked((prev) => (prev.includes(roomCode) ? prev.filter((c) => c !== roomCode) : [...prev, roomCode]));
  const toggleIn = (list: string[], setList: (v: string[]) => void, value: string) =>
    setList(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
  const activeBots = (bots || []).filter((b) => !b.revokedAt).length;

  const eventPicker = (selected: string[], setSelected: (v: string[]) => void) => (
    <div className="rounded-xl bg-[#17212B] divide-y divide-black/30">
      {BOT_EVENTS.map((ev) => (
        <label key={ev} className="flex items-center gap-3 px-3 min-h-11 py-2 cursor-pointer text-sm">
          <input type="checkbox" checked={selected.includes(ev)}
            onChange={() => toggleIn(selected, setSelected, ev)}
            className="w-5 h-5 accent-[#3390EC] shrink-0 cursor-pointer" />
          <span className="flex-1 min-w-0 truncate">{ev}</span>
        </label>
      ))}
    </div>
  );
  const chatPicker = (selected: string[], onToggle: (code: string) => void) => (
    <div className="max-h-56 overflow-y-auto overscroll-contain rounded-xl bg-[#17212B] divide-y divide-black/30">
      {chats.map((chat) => (
        <label key={chat.roomCode} className="flex items-center gap-3 px-3 min-h-11 py-2 cursor-pointer text-sm">
          <input type="checkbox" checked={selected.includes(chat.roomCode)}
            onChange={() => onToggle(chat.roomCode)}
            className="w-5 h-5 accent-[#3390EC] shrink-0 cursor-pointer" />
          <span className="flex-1 min-w-0 truncate">{chat.label}</span>
          <span className="text-xs text-[#8B9BAB] shrink-0">{chat.kind}</span>
        </label>
      ))}
    </div>
  );

  const secretRow = (label: string, value: string) => (
    <div key={label} className="space-y-1.5">
      <div className="text-xs text-[#8B9BAB]">{label}</div>
      <div className="flex items-stretch gap-2">
        <code className="flex-1 min-w-0 break-all select-all rounded-xl bg-[#17212B] px-3 py-2.5 text-xs leading-5">{value}</code>
        <button type="button" aria-label={`Copy ${label}`} onClick={() => copy(label, value)}
          className="min-w-11 min-h-11 shrink-0 rounded-xl bg-[#3390EC] flex items-center justify-center cursor-pointer">
          {copied === label ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
        </button>
      </div>
    </div>
  );

  const actionBtn = 'min-h-11 px-3 py-2 rounded-xl bg-[#17212B] text-sm flex items-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';

  return (
    <div className="p-5 space-y-4">
      <p className="text-xs text-[#8B9BAB]">
        A bot token lets your agent or script read and send in the chats you approve — as your
        account, only in those chats. Messages go out under your name, so give each agent its own bot.
      </p>
      <div className="rounded-xl bg-[#242F3D] px-3.5 py-3 text-xs leading-5 text-[#8B9BAB] space-y-0.5">
        <div>Bots: {activeBots} of {MAX_ACTIVE_BOTS} active · up to 50 chats per bot</div>
        <div>Rate limit: 120 requests/min, 30 sends/min per bot</div>
        <div>Files via API: video 50 MB / other files 25 MB (chunked upload, cloud chats); 3 MB inline or in encrypted rooms</div>
        <div>Full reference: <a className="text-[#6AB3F3] underline" href="https://github.com/abhishekraaj67/VoidChat/blob/main/docs/API.md" target="_blank" rel="noreferrer">Developer / API docs</a></div>
      </div>

      {reveal && (
        <div className="fixed inset-0 z-[70] bg-black/70 flex items-center justify-center tc-modal-backdrop">
        <div role="alertdialog" aria-modal="true" aria-label={reveal.title} className="tc-modal-panel w-full max-w-[380px] max-h-full overflow-y-auto rounded-2xl bg-[#242F3D] border border-amber-400/40 p-4 space-y-3">
          <p className="text-sm font-medium">{reveal.title}</p>
          <p className="text-xs text-amber-300">
            Copy it now and keep it somewhere safe — it will never be shown again. Lost it? Rotate the token.
          </p>
          {reveal.token && secretRow('Bot token', reveal.token)}
          {reveal.webhookSecret && secretRow('Webhook secret', reveal.webhookSecret)}
          {reveal.token && (
            <div className="space-y-2">
              <button type="button" disabled={testBusy || !!testResult || testUncertain}
                className="w-full min-h-11 py-2.5 rounded-xl bg-[#17212B] text-sm font-medium flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={() => {
                  // Ref guard, not just disabled state: two clicks in
                  // the same tick would each mint a new idempotency
                  // key and post two test messages.
                  if (testBusyRef.current || testResult || testUncertain) return;
                  testBusyRef.current = true;
                  const token = reveal.token!;
                  setTestBusy(true); setTestError('');
                  sendBotTestMessage(token)
                    .then(setTestResult)
                    .catch((err) => {
                      if (err instanceof ApiError && err.code === 'test_send_uncertain') {
                        setTestUncertain(true);
                      }
                      setTestError(err instanceof Error && err.message ? err.message : 'Test message could not be sent.');
                    })
                    .finally(() => { testBusyRef.current = false; setTestBusy(false); });
                }}>
                <Send className="w-4 h-4" />
                {testBusy ? 'Bhej raha hai…'
                  : testResult ? 'API test ho gaya ✓'
                  : testUncertain ? 'Message gaya ho sakta hai — chat me dekho'
                  : 'Personal chat me test bhejo (bina ID)'}
              </button>
              <p className="text-xs text-[#8B9BAB]">
                Sends one real message through the bot API — POST /api/v1/messages, no
                conversation id to find. The API fills in this bot's only approved chat
                {reveal.conversations && reveal.conversations.length === 1
                  ? <> ({labelOf(reveal.conversations[0])})</>
                  : ''}, using only this token, so you can see the API works before
                closing this dialog. Several approved chats? The shortcut refuses and
                says so — it never guesses.
              </p>
              {testResult && (
                <p role="status" className="text-xs leading-5 text-emerald-400 break-all">
                  ✓ API chal raha hai{testResult.conversationId ? ` — ${labelOf(testResult.conversationId)} me gaya` : ''}
                  , message id {testResult.messageId}, tick: {testResult.state}
                </p>
              )}
              {testError && <p role="alert" className="text-xs leading-5 text-rose-400">{testError}</p>}
            </div>
          )}
          <label className="flex items-center gap-3 min-h-11 cursor-pointer text-sm">
            <input type="checkbox" checked={savedConfirm} onChange={(e) => setSavedConfirm(e.target.checked)}
              className="w-5 h-5 accent-[#3390EC] shrink-0 cursor-pointer" />
            <span>Maine token save kar liya (I saved it somewhere safe)</span>
          </label>
          <button type="button" disabled={!savedConfirm} className="w-full min-h-11 py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            onClick={() => { setReveal(null); setSavedConfirm(false); }}>
            Done
          </button>
        </div>
        </div>
      )}

      {reauth && (
        <div className="fixed inset-0 z-[70] bg-black/70 flex items-center justify-center tc-modal-backdrop">
          <div role="alertdialog" aria-modal="true" aria-label="Confirm your password" className="tc-modal-panel w-full max-w-[380px] rounded-2xl bg-[#242F3D] p-4 space-y-3">
            <p className="text-sm font-medium">Confirm your password</p>
            <p className="text-xs text-[#8B9BAB]">Your session is older than a day, so bot token changes need your password once.</p>
            <input type="password" value={reauthPw} onChange={(e) => setReauthPw(e.target.value)}
              placeholder="Your password" autoComplete="current-password" aria-label="Your password"
              className="w-full min-h-11 bg-[#17212B] rounded-xl px-3 py-2.5 text-white text-sm outline-none" />
            <div className="flex gap-2">
              <button type="button" disabled={!reauthPw || !!busy}
                className="flex-1 min-h-11 py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={() => {
                  const retry = reauth.retry; const pw = reauthPw;
                  setReauth(null); setReauthPw('');
                  act('reauth', () => retry(pw), 'Could not complete that — check your password and try again.');
                }}>
                Confirm
              </button>
              <button type="button" className="min-h-11 px-4 py-2.5 rounded-xl bg-[#17212B] text-sm cursor-pointer"
                onClick={() => { setReauth(null); setReauthPw(''); setNote('Cancelled — nothing was changed.'); }}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {bots === null && <p className="text-sm text-[#8B9BAB]">Loading…</p>}
      {bots !== null && bots.length === 0 && !showCreate && (
        <p className="text-sm text-[#8B9BAB]">No bots yet. Create one for your agent below.</p>
      )}

      {(bots || []).map((bot) => (
        <div key={bot.id} className="rounded-xl bg-[#242F3D] p-3.5 space-y-2">
          <button type="button" aria-expanded={openId === bot.id}
            className="w-full min-h-11 flex items-center gap-3 text-left cursor-pointer"
            onClick={() => {
              const next = openId === bot.id ? '' : bot.id;
              setOpenId(next); setConfirmAction(''); setWebhookDraft(bot.webhookUrl || '');
            }}>
            <span className="text-[#8B9BAB] shrink-0"><Bot className="w-5 h-5" /></span>
            <span className="flex-1 min-w-0">
              <span className="block text-[15px] font-medium truncate">
                {bot.name}
                {bot.revokedAt && <span className="ml-2 text-xs text-rose-400">revoked</span>}
              </span>
              <span className="block text-xs text-[#8B9BAB] truncate">
                {bot.tokenPrefix}… · {bot.conversations.length} chat{bot.conversations.length === 1 ? '' : 's'} · webhook {bot.webhookConfigured ? 'on' : 'off'} · {new Date(bot.createdAt).toLocaleDateString()}
              </span>
            </span>
            <ChevronDown className={`w-4 h-4 text-[#8B9BAB] shrink-0 transition-transform ${openId === bot.id ? 'rotate-180' : ''}`} />
          </button>

          {openId === bot.id && (
            <div className="space-y-3 pt-1">
              <div className="text-xs text-[#8B9BAB] space-y-0.5">
                <div>Chats: {bot.conversations.length ? bot.conversations.map(labelOf).join(', ') : 'none'}</div>
                <div>Webhook: {bot.webhookUrl || 'not set'}</div>
                <div>Created {new Date(bot.createdAt).toLocaleString()}</div>
              </div>

              {!bot.revokedAt && (
                <>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={!!busy} className={actionBtn}
                      onClick={() => setConfirmAction(confirmAction === `rotate:${bot.id}` ? '' : `rotate:${bot.id}`)}>
                      <RefreshCw className="w-4 h-4" /> Rotate token
                    </button>
                    <button type="button" disabled={!!busy} className={`${actionBtn} text-rose-400`}
                      onClick={() => setConfirmAction(confirmAction === `revoke:${bot.id}` ? '' : `revoke:${bot.id}`)}>
                      <Ban className="w-4 h-4" /> Revoke
                    </button>
                    <button type="button" disabled={!!busy} className={actionBtn}
                      onClick={() => act(`audit:${bot.id}`, async () => {
                        const rows = await listBotAudit(bot.id);
                        setAudit((prev) => ({ ...prev, [bot.id]: rows }));
                      }, 'Audit log could not load.')}>
                      <ScrollText className="w-4 h-4" /> {busy === `audit:${bot.id}` ? 'Loading…' : 'Audit log'}
                    </button>
                  </div>

                  {confirmAction === `rotate:${bot.id}` && (
                    <div className="rounded-xl bg-[#17212B] p-3 space-y-2.5 text-sm">
                      <p>The old token stops working immediately. The new token is shown once.</p>
                      <div className="flex gap-2">
                        <button type="button" disabled={!!busy} className="flex-1 min-h-11 py-2 rounded-xl bg-[#3390EC] font-medium cursor-pointer disabled:opacity-50"
                          onClick={() => act(`rotate:${bot.id}`, async (password) => {
                            const r = await rotateBotToken(bot.id, password);
                            setConfirmAction('');
                            setReveal({ title: `New token for ${r.bot.name}`, token: r.token, conversations: r.bot.conversations });
                            load();
                          }, 'Could not rotate the token.')}>
                          {busy === `rotate:${bot.id}` ? 'Rotating…' : 'Rotate now'}
                        </button>
                        <button type="button" className="flex-1 min-h-11 py-2 rounded-xl bg-[#242F3D] cursor-pointer" onClick={() => setConfirmAction('')}>Cancel</button>
                      </div>
                    </div>
                  )}
                  {confirmAction === `revoke:${bot.id}` && (
                    <div className="rounded-xl bg-rose-500/10 p-3 space-y-2.5 text-sm">
                      <p>Revoke this bot? Its token stops working immediately and cannot be undone.</p>
                      <div className="flex gap-2">
                        <button type="button" disabled={!!busy} className="flex-1 min-h-11 py-2 rounded-xl bg-rose-500 text-white font-medium cursor-pointer disabled:opacity-50"
                          onClick={() => act(`revoke:${bot.id}`, async (password) => {
                            await revokeBot(bot.id, password);
                            setConfirmAction('');
                            setNote(`Bot "${bot.name}" revoked.`);
                            load();
                          }, 'Could not revoke the bot.')}>
                          {busy === `revoke:${bot.id}` ? 'Revoking…' : 'Revoke bot'}
                        </button>
                        <button type="button" className="flex-1 min-h-11 py-2 rounded-xl bg-[#242F3D] cursor-pointer" onClick={() => setConfirmAction('')}>Cancel</button>
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    <label className="block text-xs text-[#8B9BAB]">Webhook URL (https, optional)
                      <input value={webhookDraft} onChange={(e) => setWebhookDraft(e.target.value)}
                        placeholder="https://your-server.example/voidchat" inputMode="url" autoCapitalize="none" spellCheck={false}
                        aria-label={`Webhook URL for ${bot.name}`}
                        className="mt-1 w-full min-h-11 bg-[#17212B] rounded-xl px-3 py-2.5 text-white text-sm outline-none" />
                    </label>
                    <div className="flex gap-2">
                      <button type="button" disabled={!!busy || !webhookDraft.trim() || webhookDraft.trim() === (bot.webhookUrl || '')}
                        className="flex-1 min-h-11 py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                        onClick={() => act(`webhook:${bot.id}`, async () => {
                          const r = await updateBot(bot.id, { webhookUrl: webhookDraft.trim() });
                          if (r.webhookSecret) setReveal({ title: `Webhook secret for ${r.bot.name}`, webhookSecret: r.webhookSecret });
                          else setNote('Webhook saved ✓');
                          load();
                        }, 'Could not save the webhook.')}>
                        <Webhook className="w-4 h-4" /> {busy === `webhook:${bot.id}` ? 'Saving…' : 'Save webhook'}
                      </button>
                      {bot.webhookUrl && (
                        <button type="button" disabled={!!busy}
                          className="min-h-11 px-3 py-2.5 rounded-xl bg-[#17212B] text-sm text-rose-400 cursor-pointer disabled:opacity-50"
                          onClick={() => act(`webhook-off:${bot.id}`, async () => {
                            await updateBot(bot.id, { webhookUrl: null });
                            setWebhookDraft('');
                            setNote('Webhook removed.');
                            load();
                          }, 'Could not remove the webhook.')}>
                          Remove
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}

              {!bot.revokedAt && (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={!!busy} className={actionBtn}
                      onClick={() => {
                        if (editId === bot.id) { setEditId(''); return; }
                        setEditId(bot.id); setEditName(bot.name);
                        setEditChats([...bot.conversations]);
                        setEditEvents(bot.events ? [...bot.events] : [...BOT_EVENTS]);
                      }}>
                      Edit name / chats / events
                    </button>
                    {bot.webhookUrl && (
                      <button type="button" disabled={!!busy} className={actionBtn}
                        onClick={() => act(`whsecret:${bot.id}`, async () => {
                          const r = await updateBot(bot.id, { rotateWebhookSecret: true });
                          if (r.webhookSecret) setReveal({ title: `New webhook secret for ${r.bot.name}`, webhookSecret: r.webhookSecret });
                          load();
                        }, 'Could not rotate the webhook secret.')}>
                        <RefreshCw className="w-4 h-4" /> Rotate webhook secret
                      </button>
                    )}
                  </div>
                  {editId === bot.id && (
                    <div className="rounded-xl bg-[#17212B] p-3 space-y-3">
                      <label className="block text-xs text-[#8B9BAB]">Bot name
                        <input value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={60}
                          aria-label="Edit bot name"
                          className="mt-1 w-full min-h-11 bg-[#242F3D] rounded-xl px-3 py-2.5 text-white text-sm outline-none" />
                      </label>
                      <div>
                        <div className="text-xs text-[#8B9BAB] mb-1.5">Chats ({editChats.length} selected)</div>
                        {chatPicker(editChats, (code) => toggleIn(editChats, setEditChats, code))}
                      </div>
                      <div>
                        <div className="text-xs text-[#8B9BAB] mb-1.5">Webhook events</div>
                        {eventPicker(editEvents, setEditEvents)}
                      </div>
                      <div className="flex gap-2">
                        <button type="button" disabled={!!busy || !editName.trim() || editChats.length === 0 || editEvents.length === 0}
                          className="flex-1 min-h-11 py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                          onClick={() => act(`edit:${bot.id}`, async () => {
                            await updateBot(bot.id, {
                              name: editName.trim(),
                              conversations: editChats,
                              events: editEvents.length === BOT_EVENTS.length ? null : editEvents,
                            });
                            setEditId('');
                            setNote('Bot updated ✓');
                            load();
                          }, 'Could not update the bot.')}>
                          {busy === `edit:${bot.id}` ? 'Saving…' : 'Save changes'}
                        </button>
                        <button type="button" className="min-h-11 px-4 py-2.5 rounded-xl bg-[#242F3D] text-sm cursor-pointer"
                          onClick={() => setEditId('')}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {audit[bot.id] && (
                <div className="rounded-xl bg-[#17212B] p-3 space-y-1.5 max-h-72 overflow-y-auto overscroll-contain">
                  <div className="text-xs font-medium">Audit log (newest first, up to 200)</div>
                  {audit[bot.id].length === 0 && <p className="text-xs text-[#8B9BAB]">Nothing yet.</p>}
                  {audit[bot.id].map((row, i) => (
                    <div key={`${row.at}-${i}`} className="text-xs text-[#8B9BAB] flex gap-2">
                      <span className="shrink-0">{new Date(row.at).toLocaleString()}</span>
                      <span className="flex-1 min-w-0 break-words text-white">{row.action}</span>
                      <span className={`shrink-0 ${row.status >= 400 ? 'text-rose-400' : 'text-emerald-400'}`}>{row.status}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ))}

      {!showCreate ? (
        <button type="button" disabled={activeBots >= MAX_ACTIVE_BOTS} className="w-full min-h-11 py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          onClick={() => { setShowCreate(true); setNote(''); }}>
          <Plus className="w-4 h-4" /> New bot
        </button>
      ) : (
        <div className="rounded-xl bg-[#242F3D] p-3.5 space-y-3">
          <div className="text-sm font-medium">New bot</div>
          <label className="block text-xs text-[#8B9BAB]">Bot name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60}
              placeholder="e.g. Manager agent" aria-label="Bot name"
              className="mt-1 w-full min-h-11 bg-[#17212B] rounded-xl px-3 py-2.5 text-white text-sm outline-none" />
          </label>
          <div>
            <div className="text-xs text-[#8B9BAB] mb-1.5">Chats this bot can use ({picked.length} selected)</div>
            {chats.length === 0 && <p className="text-xs text-[#8B9BAB]">Your chats are still loading…</p>}
            {chatPicker(picked, togglePick)}
          </div>
          <div>
            <div className="text-xs text-[#8B9BAB] mb-1.5">Webhook events (all on by default)</div>
            {eventPicker(events, setEvents)}
          </div>
          <label className="block text-xs text-[#8B9BAB]">Webhook URL (optional, https)
            <input value={webhook} onChange={(e) => setWebhook(e.target.value)}
              placeholder="Leave empty to poll the API instead" inputMode="url" autoCapitalize="none" spellCheck={false}
              aria-label="Webhook URL (optional)"
              className="mt-1 w-full min-h-11 bg-[#17212B] rounded-xl px-3 py-2.5 text-white text-sm outline-none" />
          </label>
          <div className="flex gap-2">
            <button type="button" disabled={!!busy || !name.trim() || picked.length === 0 || events.length === 0 || activeBots >= MAX_ACTIVE_BOTS}
              className="flex-1 min-h-11 py-2.5 rounded-xl bg-[#3390EC] text-sm font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={() => act('create', async (password) => {
                const r = await createBot({
                  name: name.trim(),
                  conversations: picked,
                  events: events.length === BOT_EVENTS.length ? null : events,
                  ...(webhook.trim() ? { webhookUrl: webhook.trim() } : {}),
                  ...(password ? { password } : {}),
                });
                setShowCreate(false); setName(''); setPicked([]); setWebhook('');
                setReveal({ title: `Bot "${r.bot.name}" created`, token: r.token, webhookSecret: r.webhookSecret, conversations: r.bot.conversations });
                load();
              }, 'Could not create the bot.')}>
              {busy === 'create' ? 'Creating…' : 'Create bot'}
            </button>
            <button type="button" className="min-h-11 px-4 py-2.5 rounded-xl bg-[#17212B] text-sm cursor-pointer"
              onClick={() => setShowCreate(false)}>
              Cancel
            </button>
          </div>
          {picked.length === 0 && <p className="text-xs text-[#8B9BAB]">Pick at least one chat — a bot with no chats can do nothing.</p>}
          {events.length === 0 && <p className="text-xs text-[#8B9BAB]">Pick at least one webhook event.</p>}
          {activeBots >= MAX_ACTIVE_BOTS && <p className="text-xs text-amber-300">You already have {MAX_ACTIVE_BOTS} active bots — revoke one before creating another.</p>}
        </div>
      )}

      {note && <p role="status" className="text-sm text-[#6AB3F3]">{note}</p>}
    </div>
  );
};
