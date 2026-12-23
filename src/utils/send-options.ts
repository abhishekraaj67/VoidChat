// Send options live in the chat's 3-dot (More) menu, not in the
// composer bar (Abhishek, 23 Dec 2026: "Chat bar se timer hata de
// 3 dot m transfer kar de"). The Header menu and the composer are
// separate components, so they talk through these window events:
// Header dispatches, MessageInput (which owns the text, the silent
// flag and the scheduled queue) acts and reports back in its note.
export const SCHEDULE_MESSAGE_EVENT = 'voidchat-schedule-message';
export const TOGGLE_SILENT_EVENT = 'voidchat-toggle-silent';
export const SILENT_STATE_EVENT = 'voidchat-silent-state';

export const SCHEDULE_OPTIONS: { minutes: number; label: string }[] = [
  { minutes: 1, label: 'in 1 min' },
  { minutes: 5, label: 'in 5 min' },
  { minutes: 15, label: 'in 15 min' },
  { minutes: 60, label: 'in 1 hour' },
];
