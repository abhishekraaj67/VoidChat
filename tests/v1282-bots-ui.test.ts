import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';

// v1.2.85: Bots / API management UI in Settings (create with chat
// picker + event checkboxes, one-time token modal with explicit
// save confirmation, edit/rotate/revoke/audit, limits shown),
// stable Developer/API docs link in Help & About, and password
// re-auth for create/rotate/revoke on sessions older than 24h.

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('v1.2.85 bots UI wiring', () => {
  const bots = read('src/client/components/BotsSection.tsx');
  const settings = read('src/client/components/SettingsPanel.tsx');
  const info = read('src/client/components/InfoPanel.tsx');
  const api = read('src/services/api.ts');

  it('Settings has a Bots / API section', () => {
    expect(settings).toContain("'bots'");
    expect(settings).toContain('Bots / API');
    expect(settings).toContain('<BotsSection />');
  });

  it('create flow: name, chat multi-select, webhook, event checkboxes', () => {
    expect(bots).toContain('listBotChatOptions');
    expect(bots).toContain('chatPicker(picked, togglePick)');
    for (const ev of ['message.created', 'message.edited', 'message.deleted',
      'message.delivered', 'message.read', 'approval.created', 'approval.decided']) {
      expect(bots).toContain(ev);
    }
    expect(bots).toContain('eventPicker(events, setEvents)');
  });

  it('token shown once in a modal gated by explicit save confirmation', () => {
    expect(bots).toContain('Maine token save kar liya');
    expect(bots).toContain('disabled={!savedConfirm}');
    expect(bots).toContain('never be shown again');
    // Secrets live only in component state: never persisted.
    expect(bots).not.toContain('localStorage');
    expect(bots).not.toContain('safeSet');
    // List shows the prefix only.
    expect(bots).toContain('{bot.tokenPrefix}…');
  });

  it('manage: edit, rotate token, rotate webhook secret, revoke, audit', () => {
    expect(bots).toContain('Edit name / chats / events');
    expect(bots).toContain('Rotate token');
    expect(bots).toContain('Rotate webhook secret');
    expect(bots).toContain('Revoke bot');
    expect(bots).toContain('Audit log (newest first, up to 200)');
    expect(api).toContain('listBotAudit(id: string, limit = 200)');
  });

  it('limits shown in UI with corrected file limits', () => {
    expect(bots).toContain('of {MAX_ACTIVE_BOTS} active');
    expect(bots).toContain('120 requests/min, 30 sends/min');
    expect(bots).toContain('video 50 MB / other files 25 MB (chunked upload, cloud chats); 3 MB inline or in encrypted rooms');
  });

  it('mobile touch targets are 44px', () => {
    expect(bots).toContain('min-h-11');
    expect(bots).not.toMatch(/min-h-(?:8|9|10)\b/);
  });

  it('Help & About carries a stable Developer / API docs link', () => {
    expect(info).toContain('Developer / API docs');
    expect(info).toContain('https://github.com/abhishekraaj67/VoidChat/blob/main/docs/API.md');
  });

  it('version is 1.2.87 everywhere it is displayed', () => {
    expect(read('src/version.ts')).toContain('1.2.87');
    expect(info).toContain("version: '1.2.87'");
    expect(read('docs/API.md')).toContain('Version 1.2.87');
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
  const call = (path: string, opts: { method?: string; body?: unknown; token?: string } = {}) =>
    worker.fetch(new Request(`https://voidchat.test${path}`, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }), env as never);
  const signup = async (name: string) => {
    const username = `${name}${suffix}`;
    const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
    return { username, token: ((await res.json()) as { token: string }).token };
  };
  const ageSessions = () => {
    for (const [k, v] of authState.map.entries()) {
      if (k.startsWith('session:') && v && typeof v === 'object') {
        const sess = v as { createdAt?: number; expiresAt?: number };
        sess.createdAt = Date.now() - 25 * 3600_000;
        sess.expiresAt = Date.now() + 24 * 3600_000;
        authState.map.set(k, sess);
      }
    }
  };
  return { call, signup, ageSessions };
}

describe('v1.2.85 bot re-auth on old sessions', () => {
  it('fresh session creates without password; old session needs it for create/rotate/revoke', async () => {
    const h = harness();
    const me = await h.signup('agent');
    const other = await h.signup('manager');
    const personal = await h.call('/api/personal', { token: me.token, body: { other: other.username } });
    const roomCode = ((await personal.json()) as { roomCode: string }).roomCode;

    // Fresh session: no password needed.
    const created = await h.call('/api/bots', {
      token: me.token, body: { name: 'Agent bot', conversations: [roomCode] },
    });
    expect(created.status).toBe(201);
    const { bot, token } = (await created.json()) as { bot: { id: string }; token: string };
    expect(token.startsWith('vcbot_')).toBe(true);

    // Age the session past 24h: sensitive actions now need re-auth.
    h.ageSessions();

    const createNoPw = await h.call('/api/bots', {
      token: me.token, body: { name: 'Second', conversations: [roomCode] },
    });
    expect(createNoPw.status).toBe(401);
    expect(JSON.stringify(await createNoPw.json())).toContain('Re-auth required');

    const createWrongPw = await h.call('/api/bots', {
      token: me.token, body: { name: 'Second', conversations: [roomCode], password: 'wrong-password' },
    });
    expect(createWrongPw.status).toBe(401);

    const rotateNoPw = await h.call(`/api/bots/${bot.id}/rotate`, { token: me.token, body: {} });
    expect(rotateNoPw.status).toBe(401);

    const rotated = await h.call(`/api/bots/${bot.id}/rotate`, {
      token: me.token, body: { password: 'long-enough-password' },
    });
    expect(rotated.status).toBe(200);
    const newToken = ((await rotated.json()) as { token: string }).token;
    expect(newToken).not.toBe(token);

    // Old token dies immediately, new token sees only the approved chat.
    const oldUse = await h.call('/api/v1/conversations', { token });
    expect(oldUse.status).toBe(401);
    const newUse = await h.call('/api/v1/conversations', { token: newToken });
    expect(newUse.status).toBe(200);
    const convs = ((await newUse.json()) as { conversations: { id: string }[] }).conversations;
    expect(convs.map((c) => c.id)).toEqual([roomCode]);

    const revokeNoPw = await h.call(`/api/bots/${bot.id}/revoke`, { token: me.token, body: {} });
    expect(revokeNoPw.status).toBe(401);
    const revoked = await h.call(`/api/bots/${bot.id}/revoke`, {
      token: me.token, body: { password: 'long-enough-password' },
    });
    expect(revoked.status).toBe(200);
    const afterRevoke = await h.call('/api/v1/conversations', { token: newToken });
    expect(afterRevoke.status).toBe(401);
  });
});
