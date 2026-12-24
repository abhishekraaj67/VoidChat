import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';
import { DATA_EPOCH } from '../worker/data-epoch.ts';

// v1.2.85: OAuth consent hardening. Cross-site approve posts are
// refused (CSRF guard beyond SameSite=Lax), a session older than a
// day must re-prove the password before approve can mint a bot
// token (parity with Settings bot creation), and the unauthenticated
// client registry can no longer be filled permanently.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.85 oauth hardening wiring', () => {
  it('version is 1.2.90 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
    expect(read('docs/API.md')).toContain('Version 1.2.90');
  });
});

let seq = 0;
function harness() {
  seq += 1;
  const suffix = String(seq);
  const rooms = new Map<string, RoomDurableObject>();
  const authState = fakeState();
  const env: Record<string, unknown> = {
    ACCOUNTS: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (r: Request) => auth.fetch(r) }),
    },
    ROOMS: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        fetch: (r: Request) => {
          if (!rooms.has(id)) rooms.set(id, new RoomDurableObject(fakeState().state as never, env));
          return rooms.get(id)!.fetch(r);
        },
      }),
    },
  };
  const auth = new AuthDurableObject(authState.state as never, env as never);
  const call = (path: string, opts: {
    method?: string; body?: unknown; form?: Record<string, string | string[]>;
    token?: string; cookie?: boolean; headers?: Record<string, string>;
  } = {}) => {
    let body: string | undefined;
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (opts.form) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.form)) {
        if (Array.isArray(v)) v.forEach((item) => params.append(k, item));
        else params.set(k, v);
      }
      body = params.toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opts.body) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    if (opts.token && opts.cookie) headers.Cookie = `voidchat_session=${opts.token}`;
    else if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    return worker.fetch(new Request(`https://voidchat.test${path}`, {
      method: opts.method || (body ? 'POST' : 'GET'), headers, body, redirect: 'manual',
    }), env as never);
  };
  const signup = async (name: string) => {
    const username = `${name}${suffix}`;
    const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
    return { username, token: ((await res.json()) as { token: string }).token };
  };
  const ageSession = (username: string) => {
    for (const [key, value] of authState.map.entries()) {
      const rec = value as { username?: string; createdAt?: number };
      if (rec?.username === username && typeof rec.createdAt === 'number') {
        authState.map.set(key, { ...rec, createdAt: Date.now() - 2 * 24 * 3600_000 });
      }
    }
  };
  return { call, signup, ageSession, map: authState.map };
}

const REDIRECT = 'https://agent.meta.ai/connect/oauth/callback';

async function setup() {
  const h = harness();
  const me = await h.signup('agent');
  const other = await h.signup('manager');
  const personal = await h.call('/api/personal', { token: me.token, body: { other: other.username } });
  const roomCode = ((await personal.json()) as { roomCode: string }).roomCode;
  const reg = await h.call('/oauth/register', {
    body: { client_name: 'Muse', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
  });
  const client = (await reg.json()) as { client_id: string };
  const verifier = 'v'.repeat(43) + Math.random().toString(36).slice(2, 10);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const form = {
    client_id: client.client_id, redirect_uri: REDIRECT, state: 'state-123',
    code_challenge: challenge, code_challenge_method: 'S256', response_type: 'code',
    scope: 'voidchat.bot', bot_name: 'Muse bot', conversations: [roomCode],
    decision: 'approve',
  };
  const query = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT,
    state: 'state-123', code_challenge: challenge, code_challenge_method: 'S256',
    scope: 'voidchat.bot',
  }).toString();
  return { h, me, roomCode, client, form, query };
}

describe('v1.2.85 oauth consent hardening', () => {
  it('cross-site approve post is refused, same-origin still works', async () => {
    const s = await setup();
    const evil = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true, form: s.form,
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('Location')).toBeNull();

    const ok = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true, form: s.form,
      headers: { Origin: 'https://voidchat.test', 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(ok.status).toBe(302);
    expect(new URL(ok.headers.get('Location') || '').searchParams.get('code')).toBeTruthy();
  });

  it('old session must re-prove the password to approve', async () => {
    const s = await setup();
    s.h.ageSession(s.me.username);

    // Consent page now asks for the password.
    const page = await s.h.call(`/oauth/authorize?${s.query}`,
      { token: s.me.token, cookie: true });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="password"');

    // Approve without / with a wrong password mints nothing.
    const noPw = await s.h.call('/oauth/authorize',
      { token: s.me.token, cookie: true, form: s.form });
    expect(noPw.status).toBe(401);
    expect(noPw.headers.get('Location')).toBeNull();
    const wrongPw = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true,
      form: { ...s.form, password: 'not-the-password' },
    });
    expect(wrongPw.status).toBe(401);

    // Correct password approves.
    const ok = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true,
      form: { ...s.form, password: 'long-enough-password' },
    });
    expect(ok.status).toBe(302);
    expect(new URL(ok.headers.get('Location') || '').searchParams.get('code')).toBeTruthy();
  });

  it('fresh session approve needs no password field', async () => {
    const s = await setup();
    const page = await s.h.call(`/oauth/authorize?${s.query}`,
      { token: s.me.token, cookie: true });
    expect(await page.text()).not.toContain('name="password"');
  });

  it('a full client registry evicts the oldest instead of dying', async () => {
    const h = harness();
    // Without the epoch marker the first request wipes the fake
    // storage (fresh-start migration) before registering.
    h.map.set('__data_epoch', DATA_EPOCH);
    for (let i = 0; i < 200; i += 1) {
      h.map.set(`oauthclient:vcclient_junk${i}`, {
        clientId: `vcclient_junk${i}`, clientName: 'Junk',
        redirectUris: [REDIRECT], tokenEndpointAuthMethod: 'none',
        secretHash: null, createdAt: 1000 + i,
      });
    }
    const reg = await h.call('/oauth/register', {
      body: { client_name: 'Muse', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
    });
    expect(reg.status).toBe(201);
    expect(h.map.has('oauthclient:vcclient_junk0')).toBe(false);
    expect([...h.map.keys()].filter((k) => k.startsWith('oauthclient:'))).toHaveLength(200);
  });
});
