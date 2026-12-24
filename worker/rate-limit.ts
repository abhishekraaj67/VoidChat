/**
 * VoidChat Rate Limiter
 *
 * Provides in-memory sliding window rate limiting.
 * Protects against:
 * - Room creation abuse
 * - Room code brute forcing
 * - Connection flooding
 * - Message spamming
 */

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetTime: number;
  retryAfterMs: number;
}

export class SlidingWindowRateLimiter {
  private timestamps: Map<string, number[]> = new Map();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private lastCleanupAt = 0;

  constructor(options: RateLimiterOptions) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
  }

  /**
   * Checks if an action is allowed for a given key and records the attempt if allowed.
   */
  public check(key: string, now: number = Date.now()): RateLimitResult {
    this.cleanup(now);

    const windowStart = now - this.windowMs;
    let list = this.timestamps.get(key) || [];

    // Filter out timestamps outside the active sliding window
    list = list.filter((ts) => ts > windowStart);

    if (list.length >= this.maxRequests) {
      const oldest = list[0];
      const resetTime = oldest + this.windowMs;
      const retryAfterMs = Math.max(0, resetTime - now);

      this.timestamps.set(key, list);
      return {
        allowed: false,
        remaining: 0,
        resetTime,
        retryAfterMs,
      };
    }

    // Hard cap on tracked keys: evict oldest-inserted beyond 10000.
    if (!this.timestamps.has(key) && this.timestamps.size >= 10000) {
      const oldestKey = this.timestamps.keys().next().value;
      if (oldestKey !== undefined) this.timestamps.delete(oldestKey);
    }
    // Record request
    list.push(now);
    this.timestamps.set(key, list);

    const remaining = this.maxRequests - list.length;
    const resetTime = list[0] + this.windowMs;

    return {
      allowed: true,
      remaining,
      resetTime,
      retryAfterMs: 0,
    };
  }

  /**
   * Resets rate limit for a given key.
   */
  public reset(key: string): void {
    this.timestamps.delete(key);
  }

  /**
   * Clears all stored rate limit records.
   */
  public resetAll(): void {
    this.timestamps.clear();
  }

  /**
   * Periodic pruning of inactive keys to prevent memory leaks.
   */
  private cleanup(now: number): void {
    // Time-gated: at most one O(n) sweep per minute, whatever the map
    // size (previously a large map made every request pay O(n)).
    if (now - this.lastCleanupAt < 60_000) return;
    this.lastCleanupAt = now;
    const windowStart = now - this.windowMs;
    for (const [k, list] of this.timestamps.entries()) {
      const fresh = list.filter((ts) => ts > windowStart);
      if (fresh.length === 0) {
        this.timestamps.delete(k);
      } else {
        this.timestamps.set(k, fresh);
      }
    }
  }
}

// Global preconfigured rate limiters for server endpoints
export const roomCreationLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 10,     // 10 room creations per minute per IP
});

export const joinAttemptLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  maxRequests: 30,     // WebSocket join/reconnect attempts per minute per IP
});

// Room-info checks are also used for waiting-room presence polling, so they
// need a separate, larger budget than actual join attempts. Polling must not
// consume the budget a peer needs to join from the same IP/NAT.
export const roomInfoLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 90,
});

// GET /api/inbox fans out to ~85 Durable Object fetches per request
// (account registry + up to 80 room history reads), so it gets its own
// per-account budget: the client refreshes at most once per 3s per tab,
// 30/min leaves room for several tabs/devices while bounding abuse.
export const inboxLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 30,
});

// Discovery/session reads each load a whole storage prefix in the
// shared Auth DO (users/groups/channels/stories/sessions lists), so
// an authenticated loop could make one account slow the whole app.
// On-demand UI calls only (debounced search, drawer, settings), so
// 90/min per session is generous for real use.
export const discoveryLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 90,
});

// Opening a personal chat creates a persistent room and writes both
// registries; uncapped, one account could spam every user's chat
// list. 60/min per account is far above tap-to-open use.
export const personalLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 60,
});

export const authLimiter = new SlidingWindowRateLimiter({
  windowMs: 5 * 60 * 1000,
  maxRequests: 20, // login/signup attempts per 5 min per IP (fallback; native binding preferred)
});

// Bot/agent API (v1.2.62): per-bot budgets. Reads are cheap history
// slices; sends fan out to a room write + webhook enqueue, so they
// get the tighter cap. Keyed by bot id, never by token value.
export const botApiLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 120,
});
export const botSendLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 30,
});
// Bot chunked uploads (v1.2.81): one 50 MB video is 50 chunk writes,
// so chunks get their own budget matching the room DO chunk cap
// (900/min) instead of eating the 120/min general API budget.
// OAuth consent submits (v1.2.85): an approve can mint a bot token
// and, on an old session, carries a password guess — keep it tight.
export const oauthConsentLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 10,
});
export const botChunkLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 900,
});

// Link previews (v1.2.71): each uncached preview is one outbound
// fetch; per-account budget stops preview spam turning the worker
// into a fetch proxy. Cache hits still count (cheap, simple).
export const linkPreviewLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 120,
});
