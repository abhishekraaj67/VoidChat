/**
 * Cloudflare Worker & Durable Object Environment Types
 */

export interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string | string[]): Promise<boolean | number>;
  deleteAll(): Promise<void>;
  list<T = unknown>(options?: { prefix?: string; limit?: number; startAfter?: string; end?: string; reverse?: boolean }): Promise<Map<string, T>>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

export interface DurableObjectState {
  id: { toString(): string };
  storage: DurableObjectStorage;
  // WebSocket Hibernation surface (atomic migration v1.2.13).
  acceptWebSocket?(ws: WebSocket): void;
  getWebSockets?(): WebSocket[];
  setWebSocketAutoResponse?(pair: unknown): void;
  getWebSocketAutoResponseTimestamp?(ws: WebSocket): Date | null;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

export interface DurableObjectId {
  toString(): string;
}

export interface DurableObjectStub {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  AUTH_LIMITER?: RateLimitBinding;
  ROOM_LIMITER?: RateLimitBinding;
  INBOX_LIMITER?: RateLimitBinding;
  DISCOVERY_LIMITER?: RateLimitBinding;
  PERSONAL_LIMITER?: RateLimitBinding;
  ROOMS?: DurableObjectNamespace;
  ACCOUNTS?: DurableObjectNamespace;
  // Legacy dashboard binding names (pre-wrangler config). The live
  // Worker was created in the dashboard with these names and the
  // existing account/room data lives behind them, so the router
  // accepts either name.
  ROOM_DO?: DurableObjectNamespace;
  AUTH_DO?: DurableObjectNamespace;
  RATE_LIMIT?: RateLimitBinding;
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  ENVIRONMENT?: string;
  // Optional email OTP login (Resend). Secret set in Cloudflare, never in repo.
  RESEND_API_KEY?: string;
  OTP_FROM_EMAIL?: string;
  OTP_FETCH?: typeof fetch; // test seam only
  WEBHOOK_FETCH?: typeof fetch; // test seam only (bot webhook delivery)
  INACTIVITY_TIMEOUT_MS?: string;
  // Report-queue admins (comma-separated usernames). Set as a Worker
  // var/secret in Cloudflare; unset = reports are stored, queue is
  // visible to nobody until an admin is configured.
  ADMIN_USERNAMES?: string;
}

