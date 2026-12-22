import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AuthDurableObject } from '../worker/auth-do.ts';
import worker from '../worker/index.ts';

const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf-8');

function fakeState() {
  const map = new Map<string, unknown>();
  return {
    state: {
      id: { toString: () => 'test' },
      storage: {
        get: async (k: string) => map.get(k),
        put: async (k: string, v: unknown) => { map.set(k, v); },
        delete: async (k: string) => map.delete(k),
        deleteAll: async () => { map.clear(); },
        list: async (o?: { prefix?: string }) =>
          new Map([...map.entries()].filter(([k]) => !o?.prefix || k.startsWith(o.prefix))),
        setAlarm: async () => undefined,
        getAlarm: async () => null,
        deleteAlarm: async () => undefined,
      },
      blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    },
  };
}

function env() {
  const auth = new AuthDurableObject(fakeState().state as never);
  return {
    ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) },
    ROOMS: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response('{}') }) },
  };
}

/** Chunked body with no Content-Length, like a raw attacker client. */
function streamed(pathname: string, text: string, headers: Record<string, string> = {}) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 4096) controller.enqueue(bytes.slice(i, i + 4096));
      controller.close();
    },
  });
  return new Request(`https://voidchat.test${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
    // Node fetch requires duplex for stream bodies.
    duplex: 'half',
  } as RequestInit);
}

describe('v1.2.16 streaming byte body cap', () => {
  it('multi-byte body over the byte cap is 413 even under the char count', async () => {
    // 6000 euro signs: 6000 UTF-16 units (< 16K old check) but 18000 bytes.
    const res = await worker.fetch(streamed('/api/auth/login', JSON.stringify({ username: '€'.repeat(6000), password: 'x' })), env() as never);
    expect(res.status).toBe(413);
  });

  it('chunked ASCII body over cap is 413; small Hindi body still reaches auth', async () => {
    const big = await worker.fetch(streamed('/api/auth/login', 'a'.repeat(16 * 1024 + 1)), env() as never);
    expect(big.status).toBe(413);
    const small = await worker.fetch(
      streamed('/api/auth/login', JSON.stringify({ username: 'कोईनहीं', password: 'galat-password' })), env() as never);
    expect(small.status).not.toBe(413);
  });

  it('previously uncapped routes now cap: /api/personal oversized body is 413 after auth', async () => {
    const e = env();
    const signup = await worker.fetch(new Request('https://voidchat.test/api/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'capuser', password: 'long-enough' }),
    }), e as never);
    const { token } = (await signup.json()) as { token: string };
    const res = await worker.fetch(
      streamed('/api/personal', JSON.stringify({ other: 'x'.repeat(100 * 1024) }), { Authorization: `Bearer ${token}` }),
      e as never);
    expect(res.status).toBe(413);
  });
});

describe('v1.2.16 fold overflow + poll/story/sender fixes', () => {
  it('channel bubble and poll card min-widths cannot exceed their container', () => {
    expect(read('src/client/components/ChatArea.tsx')).toContain('min-w-[min(240px,92%)]');
    expect(read('src/client/components/PollCard.tsx')).toContain('min-w-[min(220px,100%)]');
  });
  it('sender name uses the theme-flipping class, not inline color', () => {
    const chat = read('src/client/components/ChatArea.tsx');
    expect(chat).toContain('tc-sender-name');
    expect(chat).toContain("'--sender'");
  });
  it('poll panel keeps typed text on failure; story error renders in the modal', () => {
    expect(read('src/client/components/MessageInput.tsx')).toContain('your question and options are still here');
    expect(read('src/client/pages/ChatRoomPage.tsx')).toContain('return false');
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('setStoryError');
    expect(landing).toContain('{storyError && <p role="alert"');
  });
  it('version is 1.2.55 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.55'");
    expect(read('package.json')).toContain('"version": "1.2.55"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.55');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.55'");
  });
});
