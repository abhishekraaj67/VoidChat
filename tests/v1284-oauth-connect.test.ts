import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';

// v1.2.84: "Connect to Muse" OAuth 2.0 provider. Dynamic client
// registration, consent page (login required, owner picks chats),
// one-time 5-minute code, PKCE S256 mandatory, token exchange
// returns the ordinary scoped vcbot_ token — so the token lands in
// the client's secure vault with no copy-paste by the user.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.84 oauth wiring', () => {
  it('worker routes oauth + discovery, docs carry the connect section', () => {
    const index = read('worker/index.ts');
    expect(index).toContain("url.pathname.startsWith('/oauth/')");
    expect(index).toContain('/.well-known/oauth-authorization-server');
    const docs = read('docs/API.md');
    expect(docs).toContain('Connect to Muse');
    expect(docs).toContain('/oauth/authorize');
    expect(docs).toContain('/oauth/token');
    expect(docs).toContain('/oauth/register');
    expect(docs).toContain('confirm karna hai');
  });

  it('login detour returns to the consent page', () => {
    expect(read('src/App.tsx')).toContain("oauthReturn.startsWith('/oauth/authorize?')");
  });

  it('version is 1.2.84 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.84');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.84'");
    expect(read('docs/API.md')).toContain('Version 1.2.84');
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
    token?: string; cookie?: boolean;
  } = {}) => {
    let body: string | undefined;
    const headers: Record<string, string> = {};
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
  return { call, signup };
}

async function pkce() {
  const verifier = 'v'.repeat(43) + Math.random().toString(36).slice(2, 10);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { verifier, challenge };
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
  const { verifier, challenge } = await pkce();
  const authorizeQuery = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT,
    state: 'state-123', code_challenge: challenge, code_challenge_method: 'S256',
    scope: 'voidchat.bot',
  }).toString();
  return { h, me, other, roomCode, client, verifier, challenge, authorizeQuery };
}

describe('v1.2.84 oauth flow end to end', () => {
  it('register -> consent -> code -> token -> bot API works, scoped to the approved chat', async () => {
    const s = await setup();

    // Discovery document.
    const meta = await s.h.call('/.well-known/oauth-authorization-server');
    expect(meta.status).toBe(200);
    const metaBody = (await meta.json()) as Record<string, unknown>;
    expect(metaBody.authorization_endpoint).toContain('/oauth/authorize');
    expect(metaBody.registration_endpoint).toContain('/oauth/register');
    expect(metaBody.code_challenge_methods_supported).toEqual(['S256']);

    // Consent page needs login; with the session cookie it lists chats.
    const noLogin = await s.h.call(`/oauth/authorize?${s.authorizeQuery}`);
    expect(noLogin.status).toBe(401);
    const page = await s.h.call(`/oauth/authorize?${s.authorizeQuery}`,
      { token: s.me.token, cookie: true });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Muse ko VoidChat se jodo?');
    expect(html).toContain(`value="${s.roomCode}"`);
    expect(html).toContain('Approve');
    expect(html).toContain('Deny');

    // Approve with exactly one chat.
    const approve = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true,
      form: {
        client_id: s.client.client_id, redirect_uri: REDIRECT, state: 'state-123',
        code_challenge: s.challenge, code_challenge_method: 'S256', response_type: 'code',
        scope: 'voidchat.bot', bot_name: 'Muse bot', conversations: [s.roomCode],
        decision: 'approve',
      },
    });
    expect(approve.status).toBe(302);
    const location = new URL(approve.headers.get('Location') || '');
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('state')).toBe('state-123');
    const code = location.searchParams.get('code') || '';
    expect(code.startsWith('vccode_')).toBe(true);

    // Exchange with the PKCE verifier.
    const tokenRes = await s.h.call('/oauth/token', {
      form: {
        grant_type: 'authorization_code', code, client_id: s.client.client_id,
        redirect_uri: REDIRECT, code_verifier: s.verifier,
      },
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as {
      access_token: string; token_type: string; scope: string; owner: string;
    };
    expect(tokenBody.access_token.startsWith('vcbot_')).toBe(true);
    expect(tokenBody.token_type).toBe('Bearer');
    expect(tokenBody.owner).toBe(s.me.username);

    // The token is an ordinary scoped bot token.
    const convs = await s.h.call('/api/v1/conversations', { token: tokenBody.access_token });
    expect(convs.status).toBe(200);
    const list = ((await convs.json()) as { conversations: { id: string }[] }).conversations;
    expect(list.map((c) => c.id)).toEqual([s.roomCode]);

    // Audit log carries the connect event, never a secret.
    const bots = await s.h.call('/api/bots', { token: s.me.token });
    const botList = ((await bots.json()) as { bots: { id: string; name: string }[] }).bots;
    expect(botList).toHaveLength(1);
    expect(botList[0].name).toBe('Muse bot');
    const audit = await s.h.call(`/api/bots/${botList[0].id}/audit`, { token: s.me.token });
    const auditText = JSON.stringify(await audit.json());
    expect(auditText).toContain('oauth.connected');
    expect(auditText).not.toContain(tokenBody.access_token);
    expect(auditText).not.toContain(code);
  });

  it('replay, wrong verifier, wrong redirect and deny are all refused', async () => {
    const s = await setup();
    const approveForm = {
      client_id: s.client.client_id, redirect_uri: REDIRECT, state: 'state-123',
      code_challenge: s.challenge, code_challenge_method: 'S256', response_type: 'code',
      scope: 'voidchat.bot', bot_name: 'Muse bot', conversations: [s.roomCode],
      decision: 'approve',
    };
    const approve = await s.h.call('/oauth/authorize',
      { token: s.me.token, cookie: true, form: approveForm });
    const code = new URL(approve.headers.get('Location') || '').searchParams.get('code') || '';

    // Wrong verifier: refused AND the code is consumed.
    const wrong = await s.h.call('/oauth/token', {
      form: {
        grant_type: 'authorization_code', code, client_id: s.client.client_id,
        redirect_uri: REDIRECT, code_verifier: 'x'.repeat(50),
      },
    });
    expect(wrong.status).toBe(400);
    const replayAfterWrong = await s.h.call('/oauth/token', {
      form: {
        grant_type: 'authorization_code', code, client_id: s.client.client_id,
        redirect_uri: REDIRECT, code_verifier: s.verifier,
      },
    });
    expect(replayAfterWrong.status).toBe(400);

    // Fresh code, good exchange, then replay of the same code dies.
    const approve2 = await s.h.call('/oauth/authorize',
      { token: s.me.token, cookie: true, form: approveForm });
    const code2 = new URL(approve2.headers.get('Location') || '').searchParams.get('code') || '';
    const good = await s.h.call('/oauth/token', {
      form: {
        grant_type: 'authorization_code', code: code2, client_id: s.client.client_id,
        redirect_uri: REDIRECT, code_verifier: s.verifier,
      },
    });
    expect(good.status).toBe(200);
    const replay = await s.h.call('/oauth/token', {
      form: {
        grant_type: 'authorization_code', code: code2, client_id: s.client.client_id,
        redirect_uri: REDIRECT, code_verifier: s.verifier,
      },
    });
    expect(replay.status).toBe(400);

    // Deny redirects with access_denied + state, no code.
    const deny = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true, form: { ...approveForm, decision: 'deny' },
    });
    expect(deny.status).toBe(302);
    const denyUrl = new URL(deny.headers.get('Location') || '');
    expect(denyUrl.searchParams.get('error')).toBe('access_denied');
    expect(denyUrl.searchParams.get('state')).toBe('state-123');
    expect(denyUrl.searchParams.get('code')).toBeNull();
  });

  it('unregistered redirect, missing PKCE/state and scope escape are refused before consent', async () => {
    const s = await setup();
    const base = {
      response_type: 'code', client_id: s.client.client_id, redirect_uri: REDIRECT,
      state: 'state-123', code_challenge: s.challenge, code_challenge_method: 'S256',
    };
    const evil = await s.h.call(`/oauth/authorize?${new URLSearchParams({
      ...base, redirect_uri: 'https://evil.example/callback',
    })}`, { token: s.me.token, cookie: true });
    expect(evil.status).toBe(400);
    expect(evil.headers.get('Location')).toBeNull();

    const noPkce = await s.h.call(`/oauth/authorize?${new URLSearchParams({
      ...base, code_challenge: '', code_challenge_method: '',
    })}`, { token: s.me.token, cookie: true });
    expect(noPkce.status).toBe(400);

    const noState = await s.h.call(`/oauth/authorize?${new URLSearchParams({
      ...base, state: '',
    })}`, { token: s.me.token, cookie: true });
    expect(noState.status).toBe(400);

    // Approving a chat the owner cannot access is refused.
    const stranger = await s.h.signup('stranger');
    const third = await s.h.signup('third');
    const foreign = await s.h.call('/api/personal',
      { token: stranger.token, body: { other: third.username } });
    const foreignCode = ((await foreign.json()) as { roomCode: string }).roomCode;
    const escape = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true,
      form: {
        client_id: s.client.client_id, redirect_uri: REDIRECT, state: 'state-123',
        code_challenge: s.challenge, code_challenge_method: 'S256', response_type: 'code',
        scope: 'voidchat.bot', bot_name: 'Escape', conversations: [foreignCode],
        decision: 'approve',
      },
    });
    expect(escape.status).toBe(403);
    expect(escape.headers.get('Location')).toBeNull();
  });

  it('confidential client needs its secret at the token endpoint', async () => {
    const s = await setup();
    const reg = await s.h.call('/oauth/register', {
      body: {
        client_name: 'Confidential', redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'client_secret_post',
      },
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json()) as { client_id: string; client_secret: string };
    expect(client.client_secret.startsWith('vcsecret_')).toBe(true);
    const approve = await s.h.call('/oauth/authorize', {
      token: s.me.token, cookie: true,
      form: {
        client_id: client.client_id, redirect_uri: REDIRECT, state: 'state-123',
        code_challenge: s.challenge, code_challenge_method: 'S256', response_type: 'code',
        scope: 'voidchat.bot', bot_name: 'Confidential bot', conversations: [s.roomCode],
        decision: 'approve',
      },
    });
    const code = new URL(approve.headers.get('Location') || '').searchParams.get('code') || '';
    const noSecret = await s.h.call('/oauth/token', {
      form: {
        grant_type: 'authorization_code', code, client_id: client.client_id,
        redirect_uri: REDIRECT, code_verifier: s.verifier,
      },
    });
    expect(noSecret.status).toBe(401);
  });
});
