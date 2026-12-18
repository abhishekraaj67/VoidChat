import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

/** In-memory Durable Object state for behaviour tests. */
export interface FakeWs {
  sent: string[];
  closes: { code?: number; reason?: string }[];
  attachment: unknown;
  autoResponseAt: Date | null;
  readyState: number;
  onClose?: () => void;
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/** Hibernation-capable fake socket: attachment survives a simulated
 *  DO wake (new RoomDurableObject over the same fakeState). */
export function fakeWs(): FakeWs {
  const ws: FakeWs = {
    sent: [],
    closes: [],
    attachment: undefined,
    autoResponseAt: null,
    readyState: 1,
    accept() { /* no-op */ },
    send(data: string) { ws.sent.push(data); },
    close(code?: number, reason?: string) { ws.closes.push({ code, reason }); ws.readyState = 3; ws.onClose?.(); },
    addEventListener() { /* no-op */ },
    serializeAttachment(value: unknown) { ws.attachment = structuredClone(value); },
    deserializeAttachment() { return structuredClone(ws.attachment); },
  };
  return ws;
}

export function fakeState() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  const sockets: FakeWs[] = [];
  let autoResponse: unknown = null;
  return {
    map,
    sockets,
    get autoResponse() { return autoResponse; },
    state: {
      id: { toString: () => 'test' },
      storage: {
        // Real DO storage structured-clones on get/put/list: two
        // handlers never share an object reference. Clone here too,
        // or lost-update races cannot reproduce in tests and racy
        // code passes with false confidence.
        get: async (k: string) => structuredClone(map.get(k)),
        put: async (k: string, v: unknown) => { map.set(k, structuredClone(v)); },
        delete: async (k: string | string[]) =>
          Array.isArray(k) ? k.filter((x) => map.delete(x)).length : map.delete(k),
        deleteAll: async () => { map.clear(); },
        list: async (o?: { prefix?: string; limit?: number; startAfter?: string; end?: string; reverse?: boolean }) =>
          new Map([...map.entries()]
            .filter(([k]) => (!o?.prefix || k.startsWith(o.prefix)) && (!o?.startAfter || k > o.startAfter) && (!o?.end || k < o.end))
            .sort(([a], [b]) => (a < b ? -1 : 1) * (o?.reverse ? -1 : 1))
            .slice(0, o?.limit ?? Number.POSITIVE_INFINITY)
            .map(([k, v]) => [k, structuredClone(v)] as const)),
        setAlarm: async (t: number) => { alarm = t; },
        getAlarm: async () => alarm,
        deleteAlarm: async () => { alarm = null; },
      },
      blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
      // WebSocket Hibernation surface (v1.2.14 prep): registry +
      // auto-response, so wake rebuild is testable before the atomic
      // acceptWebSocket migration ships.
      acceptWebSocket: (ws: FakeWs) => {
        if (!sockets.includes(ws)) sockets.push(ws);
        // Real runtime drops closed sockets from the registry.
        ws.onClose = () => { const i = sockets.indexOf(ws); if (i >= 0) sockets.splice(i, 1); };
      },
      getWebSockets: () => [...sockets],
      setWebSocketAutoResponse: (pair: unknown) => { autoResponse = pair; },
      getWebSocketAutoResponseTimestamp: (ws: FakeWs) => ws.autoResponseAt,
    },
  };
}

export function req(path: string, opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  return new Request(`https://do${path}`, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

export async function makeAuth() {
  const { state, map } = fakeState();
  const auth = new AuthDurableObject(state as never);
  const signup = async (username: string) => {
    const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
    const data = (await res.json()) as { token: string };
    return { username, token: data.token };
  };
  return { auth, map, signup };
}

export function makeRoom() {
  const { state, map } = fakeState();
  return { room: new RoomDurableObject(state as never, {}), map };
}
