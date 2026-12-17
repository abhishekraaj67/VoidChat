import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';

/** In-memory Durable Object state for behaviour tests. */
export function fakeState() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    map,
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
