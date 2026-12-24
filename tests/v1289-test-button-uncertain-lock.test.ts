import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { sendBotTestMessage, ApiError } from '../src/services/api.ts';

// v1.2.89: follow-up to the v1.2.88 lost-response fix. When even
// the same-key replay cannot confirm, the dialog said "dobara
// button mat dabao" — but the button stayed enabled, and a fresh
// click mints a NEW idempotency key, so it could post a second
// test message. The uncertain outcome now carries code
// 'test_send_uncertain' and the dialog disables the button for
// that reveal. Definite refusals (several/no approved chats)
// carry their server code too and stay retryable. A ref guard
// also stops two same-tick clicks from double-sending.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
afterEach(() => vi.restoreAllMocks());

const json = (body: unknown, status = 201) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

describe('v1.2.89 test button uncertain lock', () => {
  it('unconfirmed send rejects with code test_send_uncertain (dialog can lock)', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
    const err = await sendBotTestMessage('vcbot_test').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('test_send_uncertain');
    expect((err as ApiError).status).toBeUndefined();
    expect((err as ApiError).message).toMatch(/gaya ho sakta hai/);
  });

  it('definite refusals keep their server code and are not uncertain', async () => {
    vi.stubGlobal('fetch', async () => json({
      error: { code: 'multiple_approved_conversations', message: 'pick one' },
      conversations: [{ id: 'A', name: '@one' }, { id: 'B', name: '@two' }],
    }, 409));
    const err = await sendBotTestMessage('vcbot_test').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('multiple_approved_conversations');
    expect((err as ApiError).status).toBe(409);

    vi.stubGlobal('fetch', async () => json({
      error: { code: 'no_approved_conversation', message: 'none' },
    }, 409));
    const err2 = await sendBotTestMessage('vcbot_test').catch((e: unknown) => e);
    expect((err2 as ApiError).code).toBe('no_approved_conversation');
  });

  it('dialog disables the test button on uncertain and guards double-click', () => {
    const ui = read('src/client/components/BotsSection.tsx');
    expect(ui).toContain("err.code === 'test_send_uncertain'");
    expect(ui).toContain('setTestUncertain(true)');
    expect(ui).toContain('disabled={testBusy || !!testResult || testUncertain}');
    expect(ui).toContain('if (testBusyRef.current || testResult || testUncertain) return;');
    expect(ui).toContain('Message gaya ho sakta hai — chat me dekho');
    // A new reveal (new token dialog) resets the lock.
    expect(ui).toContain('setTestUncertain(false)');
  });

  it('version is 1.2.90 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
    expect(read('docs/API.md')).toContain('Version 1.2.90');
  });
});
