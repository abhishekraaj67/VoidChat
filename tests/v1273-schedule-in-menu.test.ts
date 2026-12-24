import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { SCHEDULE_OPTIONS, SCHEDULE_MESSAGE_EVENT, TOGGLE_SILENT_EVENT, SILENT_STATE_EVENT } from '../src/utils/send-options.ts';

// v1.2.74 (Abhishek, 23 Dec 2026): "Chat bar se timer hata de 3 dot
// m transfer kar de" — no clock in the composer pill; Schedule
// message + Send silently live in the chat's 3-dot (More) menu.
const read = (f: string) => readFileSync(f, 'utf8');

describe('schedule/silent moved to the 3-dot menu', () => {
  it('composer bar has no timer/clock button or send-options panel', () => {
    const s = read('src/client/components/MessageInput.tsx');
    expect(s).not.toContain('Clock3');
    expect(s).not.toContain('sendOptionsOpen');
    expect(s).not.toContain('Schedule or send silently');
    // Bar stays: emoji, Message, attach pin, outside mic/send.
    expect(s).toContain('tc-composer-pill');
    expect(s).toContain('id="attach-file-btn"');
    expect(s).toContain('id="record-voice-btn"');
  });

  it('Header 3-dot menu offers Schedule message with delays and Send silently', () => {
    const s = read('src/client/components/Header.tsx');
    expect(s).toContain('Schedule message');
    expect(s).toContain('SCHEDULE_OPTIONS.map');
    expect(s).toContain('Send silently');
    expect(s).toContain('SCHEDULE_MESSAGE_EVENT');
    expect(s).toContain('TOGGLE_SILENT_EVENT');
    expect(SCHEDULE_OPTIONS.map((o) => o.minutes)).toEqual([1, 5, 15, 60]);
  });

  it('composer schedules typed text right away, hints when empty', () => {
    const s = read('src/client/components/MessageInput.tsx');
    expect(s).toContain('SCHEDULE_MESSAGE_EVENT');
    expect(s).toContain('handleSendRef.current(minutes)');
    expect(s).toContain('Type your message first, then pick Schedule message from the 3-dot menu.');
    // Guards stay honest: attach/edit/reply/long-text cannot schedule.
    expect(s).toContain('Attachments cannot be scheduled — remove the file to schedule this text.');
    expect(s).toContain('Edits cannot be scheduled — save or cancel the edit first.');
    expect(s).toContain('effectiveScheduleMin');
  });

  it('silent toggle from the menu reports back and syncs the check mark', () => {
    const s = read('src/client/components/MessageInput.tsx');
    expect(s).toContain('TOGGLE_SILENT_EVENT');
    expect(s).toContain('Silent on — the next message will not notify.');
    expect(s).toContain('SILENT_STATE_EVENT');
    expect(read('src/client/components/Header.tsx')).toContain('SILENT_STATE_EVENT');
    expect(SCHEDULE_MESSAGE_EVENT).not.toBe(TOGGLE_SILENT_EVENT);
    expect(SILENT_STATE_EVENT).not.toBe(TOGGLE_SILENT_EVENT);
  });

  it('version is 1.2.85 everywhere it is asserted', () => {
    expect(read('src/version.ts')).toContain("APP_VERSION = '1.2.85'");
    expect(read('package.json')).toContain('"version": "1.2.85"');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.85'");
  });
});
