
import React, { useState, useRef, useEffect } from 'react';
import { secureGetResult, secureSet } from '../../utils/secure-storage.ts';
import { SchedItem, normalizeQueue, isClaimedByOther, retryDelayMs, newSchedId } from '../../utils/scheduled-queue.ts';
import { safeGet } from '../../utils/storage.ts';
import {
  Send,
  Lock,
  Paperclip,
  X,
  AlertCircle,
  Reply,
  Edit2,
  Eye,
  Check,
  Mic,
  Flame,
  Trash2,
  Smile,
  BarChart3,
  BellOff,
  Clock3,
} from 'lucide-react';
import { useAutoResizeTextarea } from '../../hooks/useAutoResizeTextarea.ts';
import { EncryptedFileAttachment, ReplyReference } from '../../types/protocol.ts';
import { validateFileType } from '../../utils/file-types.ts';
import { formatFileSize, formatCallDuration } from '../../utils/format.ts';
import { truncateToBoundary } from '../../utils/message-text.ts';
import { scheduleServerMessage, listServerScheduled, cancelServerScheduled, ServerScheduled } from '../../services/api.ts';

const MAX_CHAR_COUNT = 2000;
const SILENT_PREFIX_LEN = 10; // [[SILENT]] counts toward the 2000 cap
const MAX_FILE_SIZE_BYTES = 3 * 1024 * 1024; // 3 MB encrypted peer payload limit


interface MessageInputProps {
  onSendMessage: (
    text: string,
    file?: EncryptedFileAttachment,
    replyTo?: ReplyReference,
    isViewOnce?: boolean,
    isVoiceNote?: boolean,
    voiceDurationSec?: number,
    opts?: { messageId?: string }
  ) => Promise<boolean> | void;
  onTyping: (isTyping: boolean) => void;
  disabled: boolean;
  disabledReason?: string;
  replyingTo?: ReplyReference | null;
  onCancelReply?: () => void;
  editingMessage?: { id: string; text: string } | null;
  onCancelEdit?: () => void;
  onSaveEdit?: (messageId: string, newText: string) => void;
  onCreatePoll?: (question: string, options: string[]) => Promise<boolean> | void;
  onCreateApproval?: (title: string, detail: string, link: string) => Promise<boolean> | void;
  roomCode?: string;
  /** Chat-list entry key: draft mirrors here so personal/Saved rows
   *  (no roomCode in the list) can show their Draft preview. */
  entryKey?: string;
  chatKind?: 'chat' | 'channel' | 'saved';
  /** View-once only exists in encrypted ad-hoc rooms. Stored (cloud)
   * chats keep media in history, so the toggle must not be offered
   * there — it used to silently send a normal permanent photo. */
  allowViewOnce?: boolean;
  /** Stored (cloud) chat: scheduled messages go to the server and
   *  send at their time even with the app closed (v1.2.37). Encrypted
   *  ad-hoc rooms keep the on-device queue. */
  serverScheduled?: boolean;
}

export const MessageInput: React.FC<MessageInputProps> = ({
  onSendMessage,
  onTyping,
  disabled,
  disabledReason,
  replyingTo,
  onCancelReply,
  editingMessage,
  onCancelEdit,
  onSaveEdit,
  onCreatePoll,
  onCreateApproval,
  roomCode = '',
  entryKey = '',
  chatKind = 'chat',
  allowViewOnce = false,
  serverScheduled = false,
}) => {
  const [text, setText] = useState('');
  const [stagedFile, setStagedFile] = useState<EncryptedFileAttachment | null>(null);
  const [isViewOnce, setIsViewOnce] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  // Phase 3 composer extras
  const [panel, setPanel] = useState<null | 'emoji' | 'sticker' | 'gif' | 'poll' | 'approval'>(null);
  const [silent, setSilent] = useState(false);
  const [scheduleMin, setScheduleMin] = useState(0);
  const [sendOptionsOpen, setSendOptionsOpen] = useState(false);
  const [pollQ, setPollQ] = useState('');
  const [pollOpts, setPollOpts] = useState('');
  const [pollError, setPollError] = useState('');
  const [approvalTitle, setApprovalTitle] = useState('');
  const [approvalDetail, setApprovalDetail] = useState('');
  const [approvalLink, setApprovalLink] = useState('');
  const [approvalError, setApprovalError] = useState('');
  const [scheduledNote, setScheduledNote] = useState('');
  const [serverSched, setServerSched] = useState<ServerScheduled[]>([]);
  // Schedule honesty (v1.2.45): attachments and edits cannot be
  // scheduled. Staging a file or starting an edit while a schedule
  // is armed used to send immediately AND leave the schedule armed
  // for the next plain message. Disarm loudly instead.
  useEffect(() => {
    if (stagedFile && scheduleMin > 0) {
      setScheduleMin(0);
      setScheduledNote('Attachments cannot be scheduled — schedule off, this will send now.');
    }
  }, [stagedFile, scheduleMin]);
  useEffect(() => {
    if (editingMessage && scheduleMin > 0) {
      setScheduleMin(0);
      setScheduledNote('Edits cannot be scheduled — schedule off.');
    }
  }, [editingMessage, scheduleMin]);
  // Same dead end via reply (v1.2.49): arming a schedule first and
  // then tapping Reply left scheduleMin armed while the select was
  // disabled, so Send only showed the guard note and there was no
  // way to un-arm except cancelling the reply. Disarm loudly, like
  // attach/edit; the reply quote is kept and sends now.
  useEffect(() => {
    if (replyingTo && scheduleMin > 0) {
      setScheduleMin(0);
      setScheduledNote('Replies cannot be scheduled yet — schedule off, this reply will send now.');
    }
  }, [replyingTo, scheduleMin]);
  // Same trap via instant sends (v1.2.51): sticker/GIF/poll/voice send
  // immediately and cannot be scheduled, so an armed schedule must be
  // disarmed loudly or it silently captures the NEXT typed message.
  // Ref-backed: the voice onstop closure may predate the latest render.
  const scheduleMinRef = useRef(0); scheduleMinRef.current = scheduleMin;
  const disarmScheduleFor = (kind: string): boolean => {
    if (scheduleMinRef.current > 0) {
      scheduleMinRef.current = 0;
      setScheduleMin(0);
      setScheduledNote(`${kind} cannot be scheduled — schedule off, this will send now.`);
      return true;
    }
    return false;
  };
  // Silent twin of the schedule trap (v1.2.52): instant sends ignored
  // an armed Silent (peer notified normally) AND left it armed, so the
  // NEXT typed message went silent unasked. Sticker/GIF can carry the
  // [[SILENT]] prefix on the wire (renderer strips it, shows the bell),
  // so they honour it and consume it; poll/voice/edit cannot, so they
  // disarm loudly. Ref-backed for the voice onstop closure.
  const silentRef = useRef(false); silentRef.current = silent;
  const consumeSilentPrefix = (): string => {
    if (!silentRef.current) return '';
    silentRef.current = false;
    setSilent(false);
    return '[[SILENT]]';
  };
  const disarmSilentFor = (kind: string, scheduleWasArmed = false) => {
    if (!silentRef.current) return;
    silentRef.current = false;
    setSilent(false);
    setScheduledNote(scheduleWasArmed
      ? `${kind} cannot be scheduled or sent silently — schedule and silent off, this will send now.`
      : `${kind} cannot be sent silently — silent off, this will send normally.`);
  };
  const sendRef = useRef(onSendMessage); sendRef.current = onSendMessage;
  const schedBusyRef = useRef(false);
  const disabledRef = useRef(disabled); disabledRef.current = disabled;
  // Scheduled queue hardening: stable id (server dedupes retries),
  // owner binding (never sends as the next account), claim state
  // (only one tab sends), serialized read-modify-write under a Web
  // Lock (in-tab chain fallback), delete only after a confirmed send,
  // failed sends stay queued with backoff, and a storage/decrypt
  // error never wipes the rest of the queue.
  const schedTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const schedChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const withQueueLock = <T,>(room: string, fn: () => Promise<T>): Promise<T> => {
    const run = async (): Promise<T> => {
      const locks = (navigator as Navigator & { locks?: { request: (name: string, cb: () => Promise<T>) => Promise<T> } }).locks;
      if (locks?.request) return locks.request(`voidchat-scheduled:${room}`, fn);
      return fn();
    };
    const next = schedChainRef.current.then(run, run);
    schedChainRef.current = next.catch(() => undefined);
    return next;
  };
  const owner = () => safeGet('local', 'voidchat-user') || '';
  const readQueue = async (room: string): Promise<SchedItem[] | null> => {
    const r = await secureGetResult<unknown>(`voidchat-scheduled:${room}`);
    if (!r.ok) return null; // unreadable: caller must not write back
    const { queue, changed } = normalizeQueue(r.value, owner());
    if (changed) { try { await secureSet(`voidchat-scheduled:${room}`, queue); } catch { /* keep in-memory copy */ } }
    return queue;
  };
  const armScheduled = (room: string, item: SchedItem) => {
    if (schedTimersRef.current.has(item.id)) return;
    const timer = setTimeout(() => {
      schedTimersRef.current.delete(item.id);
      void fireScheduled(room, item.id);
    }, Math.max(0, item.at - Date.now()));
    schedTimersRef.current.set(item.id, timer);
  };
  const fireScheduled = async (room: string, id: string) => {
    if (disabledRef.current) {
      // Offline/reconnecting: defer instead of firing into a dead socket.
      const t = setTimeout(() => { schedTimersRef.current.delete(id); void fireScheduled(room, id); }, 15_000);
      schedTimersRef.current.set(id, t);
      return;
    }
    const claimed = await withQueueLock(room, async (): Promise<SchedItem | null> => {
      const queue = await readQueue(room);
      if (!queue) return null;
      const item = queue.find((q) => q.id === id);
      if (!item || isClaimedByOther(item, Date.now())) return null;
      item.state = 'sending';
      item.claimedAt = Date.now();
      item.attempts += 1;
      try { await secureSet(`voidchat-scheduled:${room}`, queue); } catch { return null; }
      return item;
    }).catch(() => null);
    if (!claimed) return;
    let sent = false;
    try { sent = (await sendRef.current(claimed.text, undefined, undefined, false, false, undefined, { messageId: claimed.id })) === true; }
    catch { sent = false; }
    const remaining = await withQueueLock(room, async (): Promise<SchedItem[]> => {
      const queue = await readQueue(room);
      if (!queue) return [];
      if (sent) {
        const rest = queue.filter((q) => q.id !== id);
        try { await secureSet(`voidchat-scheduled:${room}`, rest); } catch { /* stable id dedupes a refire */ }
        return rest;
      }
      const item = queue.find((q) => q.id === id);
      if (item) {
        item.state = 'pending';
        item.claimedAt = undefined;
        item.at = Date.now() + retryDelayMs(item.attempts);
        try { await secureSet(`voidchat-scheduled:${room}`, queue); } catch { /* retry timer below still armed */ }
        armScheduled(room, item);
      }
      return queue;
    }).catch(() => [] as SchedItem[]);
    if (!sent) setScheduledNote('Scheduled message could not send — will retry while this chat is open.');
    else setScheduledNote(remaining.length ? `${remaining.length} scheduled message(s) pending — sends while this chat is open` : '');
  };
  // Restore scheduled messages for this room. Stored chats: the
  // server holds them (list + cancel here). Encrypted rooms: the
  // on-device queue with its client-side timer, as before.
  useEffect(() => {
    if (!roomCode) return;
    let cancelled = false;
    if (serverScheduled) {
      void listServerScheduled(roomCode)
        .then((items) => { if (!cancelled) setServerSched(items); })
        .catch(() => { if (!cancelled) setServerSched([]); });
    }
    void (async () => {
      const queue = await readQueue(roomCode).catch(() => null);
      if (cancelled || !queue?.length) return;
      queue.forEach((item) => armScheduled(roomCode, item));
      setScheduledNote(`${queue.length} scheduled message(s) pending — sends while this chat is open`);
    })();
    return () => {
      cancelled = true;
      for (const [id, timer] of schedTimersRef.current) { clearTimeout(timer); schedTimersRef.current.delete(id); }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode]);

  useEffect(() => {
    if (!panel && !sendOptionsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (panel) setPanel(null);
        if (sendOptionsOpen) setSendOptionsOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel, sendOptionsOpen]);

  // Voice note recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordDuration, setRecordDuration] = useState(0);
  const [isVoiceViewOnce, setIsVoiceViewOnce] = useState(false);
  useEffect(() => {
    if (!allowViewOnce) { setIsViewOnce(false); setIsVoiceViewOnce(false); }
  }, [allowViewOnce]);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<NodeJS.Timeout | null>(null);
  const recordStartRef = useRef(0);
  const recordingGenerationRef = useRef(0);
  const fileGenerationRef = useRef(0);
  const draftBeforeEditRef = useRef<string | null>(null);
  const textRef = useRef('');
  textRef.current = text;

  const textareaRef = useAutoResizeTextarea(text, 160);
  const typingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Draft preserved per chat for this tab session only (sessionStorage).
  useEffect(() => {
    if (!roomCode || editingMessage) return;
    try { setText(sessionStorage.getItem(`voidchat-draft:${roomCode}`) || ''); } catch { /* private mode */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode]);
  useEffect(() => {
    // Parent-side edit cancel flips editingMessage to null while the
    // composer still holds the edit text; the restore effect below
    // puts the draft back, so never persist the edit text as draft.
    if (!roomCode || editingMessage || draftBeforeEditRef.current !== null) return;
    try {
      if (text) sessionStorage.setItem(`voidchat-draft:${roomCode}`, text);
      else sessionStorage.removeItem(`voidchat-draft:${roomCode}`);
      if (entryKey) {
        if (text) sessionStorage.setItem(`voidchat-draft:key:${entryKey}`, text);
        else sessionStorage.removeItem(`voidchat-draft:key:${entryKey}`);
      }
      // Same-tab sessionStorage writes fire no 'storage' event, so the
      // desktop sidebar would keep showing the last message instead of
      // the live Draft preview until an unrelated re-render.
      window.dispatchEvent(new Event('voidchat-draft-change'));
    } catch { /* private mode */ }
  }, [text, roomCode, entryKey, editingMessage]);

  // Sync editing message to text state
  useEffect(() => {
    if (editingMessage) {
      if (draftBeforeEditRef.current === null) draftBeforeEditRef.current = textRef.current;
      setText(editingMessage.text);
      textareaRef.current?.focus();
    }
  }, [editingMessage, textareaRef]);

  const restoreDraft = () => {
    setText(draftBeforeEditRef.current ?? '');
    draftBeforeEditRef.current = null;
  };

  // Edit exit is single-owner here: the parent also cancels editing
  // directly (Reply tap, page Escape, history clear/delete) without
  // restoring, which destroyed the pre-edit draft and left the edit
  // text in the composer to be sent as a new message. Any transition
  // to no-edit restores the draft; save/banner/Esc already restored
  // (ref null), so this is a no-op for them.
  const prevEditingRef = useRef(editingMessage);
  useEffect(() => {
    const was = prevEditingRef.current;
    prevEditingRef.current = editingMessage;
    if (was && !editingMessage && draftBeforeEditRef.current !== null) restoreDraft();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingMessage]);

  // Focus textarea when replying
  useEffect(() => {
    if (replyingTo) {
      textareaRef.current?.focus();
    }
  }, [replyingTo, textareaRef]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return; // IME composition Enter selects a candidate, never sends
    if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
      e.preventDefault();
      handleSend();
    } else if (e.key === 'Escape') {
      if (editingMessage && onCancelEdit) {
        onCancelEdit();
        restoreDraft();
      } else if (replyingTo && onCancelReply) {
        onCancelReply();
      }
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    // Truncate over-long pastes instead of rejecting the whole input.
    const val = truncateToBoundary(e.target.value, MAX_CHAR_COUNT);
    setText(val);
    onTyping(true);
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => {
      onTyping(false);
    }, 2000);
  };

  const processFile = async (file: File) => {
    if (file.size > MAX_FILE_SIZE_BYTES) {
      setFileError(`"${file.name}" is ${formatFileSize(file.size)} \u2014 over the 3 MB limit. Compress it or send a smaller file.`);
      return;
    }
    if (file.size === 0) {
      setFileError(`"${file.name}" is empty (0 bytes), so there is nothing to send.`);
      return;
    }
    let head: Uint8Array;
    try {
      head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    } catch {
      setFileError('Failed to read file locally.');
      return;
    }
    const verdict = validateFileType(file.name, file.type, head);
    if (!verdict.ok) {
      setFileError(verdict.error);
      return;
    }
    setFileError(null);
    const generation = ++fileGenerationRef.current;
    const reader = new FileReader();
    reader.onload = () => {
      if (fileGenerationRef.current !== generation) return;
      if (typeof reader.result === 'string') {
        const dataUrl = reader.result.replace(/^data:[^;,]*/, `data:${verdict.mime}`);
        setStagedFile({ name: file.name, size: file.size, type: verdict.mime, dataUrl });
        setIsViewOnce(false);
      }
    };
    reader.onerror = () => {
      if (fileGenerationRef.current === generation) setFileError('Failed to read file locally.');
    };
    reader.readAsDataURL(file);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processFile(file);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!disabled) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (disabled) return;

    const file = e.dataTransfer.files?.[0];
    if (file) {
      processFile(file);
    }
  };

  const handleSend = () => {
    const trimmed = text.trim();
    if (disabled) return;

    // Belt-and-braces (v1.2.45): an armed schedule must never fall
    // through to an immediate send or silently drop its reply.
    if (scheduleMin > 0 && (stagedFile || editingMessage)) {
      setScheduleMin(0);
      setScheduledNote(stagedFile
        ? 'Attachments cannot be scheduled — schedule off. Tap send again to send now.'
        : 'Edits cannot be scheduled — schedule off. Tap again to save the edit.');
      return;
    }
    if (scheduleMin > 0 && replyingTo) {
      setScheduledNote('Scheduled messages cannot include a reply yet — send now, or cancel the reply to schedule.');
      return;
    }

    // Handle Edit saving
    if (editingMessage && onSaveEdit) {
      if (!trimmed) return;
      disarmSilentFor('Edits');
      onSaveEdit(editingMessage.id, trimmed);
      restoreDraft();
      if (onCancelEdit) onCancelEdit();
      return;
    }

    // Normal message send
    if (!trimmed && !stagedFile) return;

    if (silent && trimmed.length > MAX_CHAR_COUNT - SILENT_PREFIX_LEN) {
      setScheduledNote(`Remove ${trimmed.length - (MAX_CHAR_COUNT - SILENT_PREFIX_LEN)} characters to send silently — the end will not be cut off quietly.`);
      return;
    }
    const outgoing = silent ? `[[SILENT]]${trimmed}` : trimmed;
    if (scheduleMin > 0 && !stagedFile) {
      // In-flight guard: persist is async and the composer clears only
      // after it, so a double Enter/tap queued the same text twice
      // under different ids (server dedupe cannot catch that).
      if (schedBusyRef.current) return;
      schedBusyRef.current = true;
      const item: SchedItem = {
        id: newSchedId(), text: outgoing, at: Date.now() + scheduleMin * 60_000,
        owner: owner(), attempts: 0, state: 'pending',
      };
      const mins = scheduleMin;
      if (serverScheduled) {
        // Server holds it and posts at the time, app open or not.
        // Composer clears only after the server confirms.
        void scheduleServerMessage(roomCode, item.id, item.text, item.at).then(() => {
          setServerSched((prev) => [...prev, { id: item.id, text: item.text, at: item.at }].sort((a, b) => a.at - b.at));
          setScheduledNote(`Scheduled in ${mins} min — sends even if you close the app`);
          setScheduleMin(0);
          setSilent(false);
          setText('');
          if (onCancelReply) onCancelReply();
          onTyping(false);
        }).catch(() => setScheduledNote('Could not schedule on the server — your text is still here.'))
          .finally(() => { schedBusyRef.current = false; });
        return;
      }
      // Persist BEFORE clearing the composer: if storage fails the
      // text stays put and the note says so (was: false "Scheduled").
      void withQueueLock(roomCode, async () => {
        const queue = await readQueue(roomCode);
        if (!queue) throw new Error('queue unreadable');
        await secureSet(`voidchat-scheduled:${roomCode}`, [...queue, item]);
      }).then(() => {
        armScheduled(roomCode, item);
        setScheduledNote(`Scheduled in ${mins} min — sends while this chat is open`);
        setScheduleMin(0);
        setSilent(false);
        setText('');
        if (onCancelReply) onCancelReply();
        onTyping(false);
      }).catch(() => setScheduledNote('Could not save the scheduled message — your text is still here.'))
        .finally(() => { schedBusyRef.current = false; });
      return;
    } else {
      onSendMessage(outgoing, stagedFile || undefined, replyingTo || undefined, allowViewOnce && isViewOnce);
    }
    setSilent(false);

    setText('');
    setStagedFile(null);
    setIsViewOnce(false);
    setFileError(null);
    if (onCancelReply) onCancelReply();
    onTyping(false);
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
  };

  const startRecording = async () => {
    if (disabled || isRecording) return;
    const generation = ++recordingGenerationRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (recordingGenerationRef.current !== generation) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      audioChunksRef.current = [];
      const mimeType = (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('audio/webm;codecs=opus'))
        ? 'audio/webm;codecs=opus'
        : ((typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('audio/mp4')) ? 'audio/mp4' : 'audio/webm');

      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      recorder.start(100);
      setIsRecording(true);
      setRecordDuration(0);
      recordStartRef.current = Date.now();

      recordTimerRef.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - recordStartRef.current) / 1000);
        setRecordDuration(elapsed);
        if (elapsed >= 120) {
          stopAndSendRecording();
        }
      }, 500);
    } catch (err) {
      console.warn('Microphone error', err);
      setFileError('Microphone permission denied or microphone unavailable.');
    }
  };

  const cancelRecording = () => {
    recordingGenerationRef.current += 1;
    if (recordTimerRef.current) clearInterval(recordTimerRef.current);
    const recorder = mediaRecorderRef.current;
    if (recorder) {
      recorder.onstop = null;
      recorder.ondataavailable = null;
      if (recorder.state !== 'inactive') {
        try { recorder.stop(); } catch {}
      }
      if (recorder.stream) {
        recorder.stream.getTracks().forEach((t) => t.stop());
      }
    }
    mediaRecorderRef.current = null;
    audioChunksRef.current = [];
    setIsRecording(false);
    setRecordDuration(0);
    setIsVoiceViewOnce(false);
  };

  const stopAndSendRecording = () => {
    if (recordTimerRef.current) clearInterval(recordTimerRef.current);
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;

    const generation = recordingGenerationRef.current;
    const finalDuration = Math.min(
      120,
      Math.max(1, Math.round((Date.now() - recordStartRef.current) / 1000))
    );
    recorder.onstop = () => {
      if (recordingGenerationRef.current !== generation) return;
      const rawType = (recorder.mimeType || 'audio/webm').split(';')[0].toLowerCase();
      const blob = new Blob(audioChunksRef.current, { type: rawType });
      if (recorder.stream) {
        recorder.stream.getTracks().forEach((t) => t.stop());
      }

      if (blob.size > MAX_FILE_SIZE_BYTES) {
        setFileError(`Voice note exceeds 3 MB limit (${formatFileSize(blob.size)}). Record a shorter note.`);
      } else if (blob.size > 0) {
        const ext = rawType.includes('mp4') || rawType.includes('m4a')
          ? 'm4a'
          : rawType.includes('ogg')
            ? 'ogg'
            : rawType.includes('mpeg')
              ? 'mp3'
              : 'webm';
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result !== 'string') return;
          disarmSilentFor('Voice notes', disarmScheduleFor('Voice notes'));
          onSendMessage(
            '',
            {
              name: `voice-note-${Date.now()}.${ext}`,
              size: blob.size,
              type: rawType,
              dataUrl: reader.result,
            },
            replyingTo || undefined,
            allowViewOnce && isVoiceViewOnce,
            true,
            finalDuration
          );
          if (onCancelReply) onCancelReply();
        };
        reader.readAsDataURL(blob);
      }

      mediaRecorderRef.current = null;
      audioChunksRef.current = [];
      setIsRecording(false);
      setRecordDuration(0);
      setIsVoiceViewOnce(false);
    };

    recorder.stop();
  };

  useEffect(() => {
    return () => {
      recordingGenerationRef.current += 1;
      fileGenerationRef.current += 1;
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      if (recordTimerRef.current) clearInterval(recordTimerRef.current);
      const recorder = mediaRecorderRef.current;
      if (recorder) {
        recorder.onstop = null;
        recorder.ondataavailable = null;
        if (recorder.state !== 'inactive') {
          try { recorder.stop(); } catch { /* ignore */ }
        }
        recorder.stream?.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const canSend = Boolean(text.trim() || stagedFile) && !disabled;
  const isStagedFileImage = stagedFile?.type.startsWith('image/');

  return (
    <div
      id="message-input-container"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`bg-[#17212B] border-t border-black/40 shrink-0 transition-colors ${
        isDragging ? 'bg-[#3390EC]/10 border-[#3390EC]/60' : ''
      }`}
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <div className="w-full px-2 sm:px-3 py-1.5">
        {/* Hidden File Input */}
        <input
          id="chat-file-input"
          ref={fileInputRef}
          type="file"
          accept=".jpg,.jpeg,.png,.webp,.gif,.svg,.heic,.mp3,.wav,.ogg,.m4a,.aac,.flac,.mp4,.webm,.mov,.mkv,.avi,.pdf,.txt,.md,.docx,.xlsx,.pptx,.csv,.rtf,.odt,.json,.xml,.yaml,.yml,.html,.css,.js,.ts,.py,.sql,.log,.zip,.rar,.7z,.tar,.gz" title="Attach a file, max 3 MB: images, audio, video (MP4/WEBM), PDF, MD, DOCX, XLSX, PPTX, CSV, JSON, code, ZIP and more"
          onChange={handleFileChange}
          disabled={disabled}
          className="hidden"
          aria-label="Select file attachment"
        />

        {disabled && (
          <div className="mb-2 flex items-center justify-center gap-1.5 text-xs text-amber-400/90">
            <Lock className="w-3.5 h-3.5" />
            <span>{disabledReason || 'Messaging is unavailable right now.'}</span>
          </div>
        )}

        {/* Editing Message Banner */}
        {editingMessage && (
          <div
            id="editing-message-banner"
            className="mb-2 p-2 px-3 rounded-lg bg-[#17212B] border border-[#3390EC]/50 flex items-center justify-between text-xs text-[#FFFFFF] shadow-sm animate-in fade-in slide-in-from-bottom-1 duration-150"
          >
            <div className="flex items-center gap-2 truncate min-w-0 pr-2">
              <Edit2 className="w-3.5 h-3.5 text-[#3390EC] shrink-0" />
              <span className="text-[#3390EC] font-semibold shrink-0">Editing message:</span>
              <span className="text-[#8B9BAB] truncate">{editingMessage.text}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                if (onCancelEdit) onCancelEdit();
                restoreDraft();
              }}
              className="p-1 text-[#8B9BAB] hover:text-[#FFFFFF] transition-colors cursor-pointer shrink-0"
              title="Cancel edit (Esc)" aria-label="Cancel edit"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Replying Context Chip */}
        {replyingTo && !editingMessage && (
          <div
            id="reply-preview-banner"
            className="mb-2 p-2 px-3 rounded-lg bg-[#182533] border-l-2 border-l-[#3390EC] border border-[#242F3D] flex items-center justify-between text-xs text-[#FFFFFF] shadow-sm animate-in fade-in slide-in-from-bottom-1 duration-150"
          >
            <div className="flex items-center gap-2 truncate min-w-0 pr-2">
              <Reply className="w-3.5 h-3.5 text-[#3390EC] shrink-0" />
              <div className="flex flex-col min-w-0">
                <span className="text-[#3390EC] font-semibold text-[11px]">
                  Replying to {replyingTo.senderName}
                </span>
                <span className="text-[#8B9BAB] truncate text-[11px]">
                  {replyingTo.snippet || (replyingTo.fileName ? `[File] ${replyingTo.fileName}` : '[Message]')}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={onCancelReply}
              className="p-1 text-[#8B9BAB] hover:text-[#FFFFFF] transition-colors cursor-pointer shrink-0"
              title="Cancel reply (Esc)" aria-label="Cancel reply"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* File Error Notification */}
        {fileError && (
          <div className="mb-2 p-2 rounded-lg bg-rose-950/40 border border-rose-800/50 flex items-center justify-between text-xs text-rose-300">
            <div className="flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
              <span>{fileError}</span>
            </div>
            <button
              type="button"
              onClick={() => setFileError(null)}
              className="p-1 hover:text-rose-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Staged File Preview Chip with 1× Toggle */}
        {stagedFile && (
          <div
            id="staged-file-preview"
            className="mb-2.5 p-2 px-3 rounded-lg bg-[#182533] border border-[#3390EC]/40 flex items-center justify-between text-xs text-[#FFFFFF] shadow-sm"
          >
            <div className="flex items-center gap-2 truncate min-w-0 pr-2">
              <Paperclip className="w-3.5 h-3.5 text-[#3390EC] shrink-0" />
              <span className="font-medium truncate">{stagedFile.name}</span>
              <span className="text-[#8B9BAB] shrink-0">({formatFileSize(stagedFile.size)})</span>

              {isStagedFileImage && allowViewOnce && (
                <button type="button" onClick={() => setIsViewOnce((v) => !v)} aria-pressed={isViewOnce}
                  title={isViewOnce ? 'View once on — photo can be opened one time' : 'Send as view once'}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold cursor-pointer shrink-0 ${isViewOnce ? 'bg-[#3390EC] text-white' : 'bg-[#242F3D] text-[#8B9BAB] hover:text-white'}`}>
                  <Eye className="w-3.5 h-3.5" /> 1×
                </button>
              )}
              {isStagedFileImage && !allowViewOnce && (
                <span className="text-[11px] text-[#8B9BAB] shrink-0" title="View once is only available in encrypted rooms; photos in this chat stay in history">
                  Stays in history
                </span>
              )}
            </div>

            <button
              id="remove-staged-file-btn"
              type="button"
              onClick={() => {
                fileGenerationRef.current += 1;
                setStagedFile(null);
                setIsViewOnce(false);
              }}
              className="p-1 text-[#8B9BAB] hover:text-rose-400 transition-colors cursor-pointer shrink-0"
              title="Remove attachment" aria-label="Remove attachment"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {sendOptionsOpen && (
          <div className="mb-1.5 flex items-center gap-3 bg-[#17212B] rounded-2xl px-3 py-2 text-sm text-[#8B9BAB] border border-black/40">
            <label className={`flex items-center gap-1.5 ${scheduleMin > 0 ? 'text-[#3390EC]' : ''}`} title="Schedule send">
              <Clock3 className="w-[18px] h-[18px]" /> Schedule
              <select value={scheduleMin} disabled={disabled || Boolean(stagedFile) || Boolean(editingMessage) || Boolean(replyingTo)}
                onChange={(e) => setScheduleMin(Number(e.target.value))} aria-label="Schedule send"
                className="bg-[#242F3D] rounded-full px-2 py-1 text-xs text-white outline-none cursor-pointer disabled:opacity-40 [&>option]:bg-[#17212B]">
                <option value={0}>Now</option>
                <option value={1}>in 1 min</option>
                <option value={5}>in 5 min</option>
                <option value={15}>in 15 min</option>
                <option value={60}>in 1 hour</option>
              </select>
            </label>
            <button type="button" onClick={() => setSilent((v) => !v)} disabled={disabled} aria-label={silent ? 'Silent on' : 'Send silently'} aria-pressed={silent}
              className={`flex items-center gap-1.5 cursor-pointer ${silent ? 'text-[#3390EC]' : 'hover:text-white'}`}><BellOff className="w-[18px] h-[18px]" /> Silent</button>
            <button type="button" onClick={() => setSendOptionsOpen(false)} aria-label="Close send options" className="ml-auto hover:text-white cursor-pointer px-1"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
          </div>
        )}
        {scheduledNote && <div className="mb-1 text-[11px] text-[#8B9BAB]">🕐 {scheduledNote}</div>}
        {serverSched.length > 0 && (
          <div className="mb-1.5 rounded-xl bg-[#17212B] border border-black/40 px-3 py-2 text-[12px] text-[#8B9BAB]">
            <div className="mb-1 text-[#6AB3F3]">🕐 Scheduled ({serverSched.length}) — sends even if you close the app</div>
            {serverSched.map((i) => (
              <div key={i.id} className="flex items-center gap-2 py-0.5">
                <span className="shrink-0">{new Date(i.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
                <span className="truncate text-white/80">{i.text.replace(/^\[\[SILENT\]\]/, '')}</span>
                <button type="button" aria-label="Cancel scheduled message"
                  className="ml-auto shrink-0 text-[#6AB3F3] hover:underline cursor-pointer"
                  onClick={() => {
                    void cancelServerScheduled(roomCode, i.id)
                      .then(() => setServerSched((prev) => prev.filter((x) => x.id !== i.id)))
                      .catch(() => setScheduledNote('Could not cancel that scheduled message — try again.'));
                  }}>Cancel</button>
              </div>
            ))}
          </div>
        )}
        {panel && (
          <div className="mb-2 bg-[#17212B] rounded-2xl p-3 text-white border border-black/40 shadow-xl">
            <div className="flex items-center gap-2 mb-2 text-xs" role="tablist" aria-label="Composer pickers">
              {([
                ['emoji', 'Emoji'],
                ['sticker', 'Stickers'],
                ['gif', 'GIF'],
                ['poll', 'Poll'],
                ['approval', 'Approval'],
              ] as const).map(([t, label]) => (
                <button key={t} type="button" role="tab" aria-selected={panel === t} onClick={() => setPanel(t)}
                  className={`px-2.5 py-1 rounded-full cursor-pointer ${panel === t ? 'bg-[#3390EC] text-white' : 'bg-white/10 text-[#8B9BAB] hover:text-white'}`}>
                  {label}
                </button>
              ))}
              <button type="button" onClick={() => setPanel(null)} aria-label="Close panel" className="ml-auto text-[#8B9BAB] hover:text-white cursor-pointer px-2"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
            </div>
            {panel === 'emoji' && <div className="grid grid-cols-8 gap-1 text-2xl">
              {['😀','😂','❤️','👍','🔥','🎉','😮','😢','🙏','👏','💯','🚀','⭐','🍕','⚽','🎵','😎','🤔','👀','✅','❌','🙌','💪','🌙'].map((e) => (
                <button key={e} type="button" className="cursor-pointer hover:scale-125 transition-transform" onClick={() => setText((t) => truncateToBoundary(t + e, MAX_CHAR_COUNT))}>{e}</button>))}
            </div>}
            {panel === 'sticker' && <div className="grid grid-cols-6 gap-2 text-5xl">
              {['😀','😂','❤️','🔥','🎉','👍','😎','🙏','💯','🚀','⭐','👏'].map((e) => (
                <button key={e} type="button" disabled={disabled} className="cursor-pointer hover:scale-110 transition-transform disabled:opacity-40 disabled:cursor-not-allowed" title="Send sticker"
                  onClick={() => { if (!disabled) { disarmScheduleFor('Stickers'); onSendMessage(`${consumeSilentPrefix()}[[STICKER]]${e}`, undefined, replyingTo || undefined); if (onCancelReply) onCancelReply(); setPanel(null); } }}>{e}</button>))}
            </div>}
            {panel === 'gif' && <div>
              <div className="grid grid-cols-6 gap-2 text-5xl">
              {['🎉','🔥','👏','😂','🚀','❤️','⭐','🎵','⚽','🌈','💃','🕺'].map((e) => (
                <button key={e} type="button" disabled={disabled} className="cursor-pointer animate-bounce disabled:opacity-40 disabled:cursor-not-allowed" title="Send GIF"
                  onClick={() => { if (!disabled) { disarmScheduleFor('GIFs'); onSendMessage(`${consumeSilentPrefix()}[[GIF]]${e}`, undefined, replyingTo || undefined); if (onCancelReply) onCancelReply(); setPanel(null); } }}>{e}</button>))}
              </div>
              <div className="text-[11px] text-[#8B9BAB] mt-1">Built-in animated GIF set (free, no external pack)</div>
            </div>}
            {panel === 'poll' && <div className="space-y-2">
              <input value={pollQ} onChange={(e) => { setPollQ(e.target.value); setPollError(''); }} placeholder="Poll question" aria-label="Poll question" maxLength={200} className="w-full bg-[#0E1621] rounded-lg px-3 py-2 text-sm outline-none" />
              <textarea value={pollOpts} onChange={(e) => { setPollOpts(e.target.value); setPollError(''); }} placeholder={'Options, one per line (2-10)'} aria-label="Poll options, one per line" rows={3} className="w-full bg-[#0E1621] rounded-lg px-3 py-2 text-sm outline-none" />
              {pollError && <p role="alert" className="text-xs text-rose-300">{pollError}</p>}
              <button type="button" disabled={disabled} className="bg-[#3390EC] rounded-full px-4 py-1.5 text-sm cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                onClick={() => { const opts = pollOpts.split('\n').map((o) => o.trim()).filter(Boolean); if (disabled) return; if (!pollQ.trim()) { setPollError('Add a question first.'); return; } if (opts.length < 2) { setPollError('Add at least 2 options, one per line.'); return; } if (opts.length > 10) { setPollError('A poll can have at most 10 options.'); return; } if (opts.some((o) => o.length > 80)) { setPollError('Each poll option can be at most 80 characters.'); return; } if (!onCreatePoll) { setPollError('Polls are not available in this chat.'); return; } void Promise.resolve(onCreatePoll(pollQ.trim(), opts)).then((ok) => { if (ok === false) { setPollError('Poll could not be created — your question and options are still here, try again.'); } else { disarmSilentFor('Polls', disarmScheduleFor('Polls')); if (replyingTo && onCancelReply) { onCancelReply(); setScheduledNote('Polls cannot include a reply — reply cleared.'); } setPollQ(''); setPollOpts(''); setPollError(''); setPanel(null); } }); }}>Create poll</button>
            </div>}
            {panel === 'approval' && <div className="space-y-2">
              <input value={approvalTitle} onChange={(e) => { setApprovalTitle(e.target.value); setApprovalError(''); }} placeholder="Approval title — what needs a decision?" aria-label="Approval title" maxLength={160} className="w-full bg-[#0E1621] rounded-lg px-3 py-2 text-sm outline-none" />
              <textarea value={approvalDetail} onChange={(e) => { setApprovalDetail(e.target.value); setApprovalError(''); }} placeholder="Detail (optional)" aria-label="Approval detail" rows={2} maxLength={1000} className="w-full bg-[#0E1621] rounded-lg px-3 py-2 text-sm outline-none" />
              <input value={approvalLink} onChange={(e) => { setApprovalLink(e.target.value); setApprovalError(''); }} placeholder="Link (optional, https://…)" aria-label="Approval link" maxLength={500} className="w-full bg-[#0E1621] rounded-lg px-3 py-2 text-sm outline-none" />
              {approvalError && <p role="alert" className="text-xs text-rose-300">{approvalError}</p>}
              <button type="button" disabled={disabled} className="bg-amber-400 text-black font-semibold rounded-full px-4 py-1.5 text-sm cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                onClick={() => { if (disabled) return; if (!approvalTitle.trim()) { setApprovalError('Add a title first.'); return; } if (approvalLink.trim() && !/^https?:\/\/\S+$/.test(approvalLink.trim())) { setApprovalError('Link must start with http:// or https://'); return; } if (!onCreateApproval) { setApprovalError('Approval cards are not available in this chat.'); return; } void Promise.resolve(onCreateApproval(approvalTitle.trim(), approvalDetail.trim(), approvalLink.trim())).then((ok) => { if (ok === false) { setApprovalError('Approval card could not be created — your text is still here, try again.'); } else { disarmSilentFor('Approval cards', disarmScheduleFor('Approval cards')); if (replyingTo && onCancelReply) { onCancelReply(); setScheduledNote('Approval cards cannot include a reply — reply cleared.'); } setApprovalTitle(''); setApprovalDetail(''); setApprovalLink(''); setApprovalError(''); setPanel(null); } }); }}>Send approval card</button>
            </div>}
          </div>
        )}
        {isRecording ? (
          <div className="flex items-center justify-between gap-3 bg-[#0E1621] border border-rose-500/50 rounded-xl p-2.5 shadow-lg">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-ping shrink-0" />
              <span className="text-xs font-semibold text-rose-300">
                Recording: {formatCallDuration(recordDuration)} / 2:00
              </span>
            </div>

            <div className="flex items-center gap-2">

              {/* Cancel / Trash */}
              <button
                type="button"
                onClick={cancelRecording}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-950/60 text-slate-400 hover:text-rose-400 border border-slate-700 transition-colors cursor-pointer"
                title="Cancel voice note"
              >
                <Trash2 className="w-4 h-4" />
              </button>

              {/* Send Voice Note */}
              <button
                type="button"
                onClick={stopAndSendRecording}
                className="p-1.5 px-3 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-black font-semibold text-xs transition-colors flex items-center gap-1 cursor-pointer"
                title="Send voice note"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Send</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="relative flex items-end gap-1.5 bg-[#17212B] rounded-[26px] px-1 py-0.5">
            <button
              id="attach-file-btn"
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled || Boolean(editingMessage)}
              className="w-10 h-10 flex items-center justify-center rounded-full text-[#8B9BAB] hover:text-[#3390EC] hover:bg-[#202B36] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
              title="Attach file (max 3 MB: images, audio, MP4/WEBM video, PDF, MD, DOCX, XLSX, PPTX, CSV, JSON, code, ZIP)" aria-label="Attach file, maximum 3 MB"
            >
              <Paperclip className="w-[22px] h-[22px]" />
            </button>

            {/* Textarea */}
            <textarea
              id="chat-message-textarea"
              ref={textareaRef}
              rows={1}
              value={text}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              disabled={disabled}
              placeholder={
                disabled
                  ? 'Message'
                  : editingMessage
                  ? 'Edit message... (Esc to cancel)'
                  : stagedFile
                  ? isViewOnce
                    ? 'Add a caption...'
                    : 'Add file caption...'
                  : chatKind === 'channel' ? 'Write a broadcast message...' : 'Message'
              }
              className="flex-1 min-w-0 bg-transparent text-white text-base leading-[21px] placeholder-[#8B9BAB] focus:outline-none resize-none px-1 py-2 min-h-[40px] max-h-[160px] self-center disabled:opacity-40 disabled:cursor-not-allowed" aria-label="Message"
            />

            <button type="button" onClick={() => setSendOptionsOpen((v) => !v)} disabled={disabled}
              aria-label="Schedule or send silently" aria-expanded={sendOptionsOpen} title="Schedule / silent send"
              className={`w-10 h-10 flex items-center justify-center rounded-full hover:bg-[#202B36] cursor-pointer shrink-0 ${scheduleMin > 0 || silent ? 'text-[#3390EC]' : 'text-[#8B9BAB]'}`}><Clock3 className="w-[22px] h-[22px]" /></button>
<button type="button" onClick={() => setPanel(panel ? null : 'emoji')} disabled={disabled} aria-label="Emoji, sticker, GIF and poll panel" aria-expanded={Boolean(panel)}
              className="w-10 h-10 flex items-center justify-center rounded-full text-[#8B9BAB] hover:text-[#3390EC] hover:bg-[#202B36] cursor-pointer shrink-0" title="Emoji / sticker / GIF / poll"><Smile className="w-[22px] h-[22px]" /></button>
            <div className="flex items-center gap-1.5 pb-0.5">
              {text.length > 500 && (
                <span className="text-[10px] text-[#8B9BAB] pr-1">
                  {text.length}/{silent ? MAX_CHAR_COUNT - SILENT_PREFIX_LEN : MAX_CHAR_COUNT}
                </span>
              )}

              {/* Mic / Voice Note Button (when not editing and input is empty) */}
              {!editingMessage && !text.trim() && !stagedFile && (
                <button
                  id="record-voice-btn"
                  type="button"
                  onClick={startRecording}
                  disabled={disabled}
                  className="w-10 h-10 flex items-center justify-center rounded-full text-[#8B9BAB] hover:text-[#3390EC] hover:bg-[#202B36] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                  title="Voice message"
                  aria-label="Record voice note"
                >
                  <Mic className="w-[22px] h-[22px]" />
                </button>
              )}

              {/* Send / Save Button (when there is text or staged file or editing) */}
              {(canSend || editingMessage) && (
                <button
                  id="send-message-btn"
                  type="button"
                  onClick={handleSend}
                  disabled={!canSend}
                  aria-label={editingMessage ? 'Save edit' : 'Send message'}
                  className="w-10 h-10 flex items-center justify-center rounded-full bg-[#3390EC] hover:brightness-95 text-white transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-md shrink-0 tc-fade-up"
                  title={editingMessage ? 'Save edit' : 'Send message (Enter)'}
                >
                  {editingMessage ? <Check className="w-5 h-5" /> : <Send className="w-5 h-5 -ml-0.5" />}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
