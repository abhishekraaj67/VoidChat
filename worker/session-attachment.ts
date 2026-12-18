/**
 * WebSocket Hibernation prep (v1.2.10): pure serialize/deserialize for the
 * per-socket session state that will ride in serializeAttachment when the
 * room DO migrates to state.acceptWebSocket(). No call sites yet — the
 * atomic migration wires this in; shipping the validated schema + tests
 * first keeps a schema bug from silently dropping sessions on wake.
 * Rate-limiter state is deliberately excluded (10s window; wake resets it).
 * Cookie/auth tokens are never stored here (credential persistence).
 */
export interface SessionAttachment {
  v: 1;
  participantId: string;
  displayName: string;
  joinedAt: number;
  verifiedUsername?: string;
  canPost: boolean;
  lastSeenAt: number;
  lastTypingBroadcast: number;
  lastTypingStopBroadcast: number;
}

export interface SessionLike {
  participant: { id: string; displayName: string; joinedAt: number };
  verifiedUsername?: string;
  canPost: boolean;
  lastSeenAt: number;
  lastTypingBroadcast: number;
  lastTypingStopBroadcast: number;
}

const MAX_ATTACHMENT_JSON = 2048;

export function toAttachment(s: SessionLike): SessionAttachment {
  return {
    v: 1,
    // Defensive caps: toAttachment output must never fail
    // fromAttachment validation (a dropped session cannot re-join).
    participantId: s.participant.id.slice(0, 64),
    displayName: s.participant.displayName.slice(0, 64),
    joinedAt: s.participant.joinedAt,
    ...(s.verifiedUsername ? { verifiedUsername: s.verifiedUsername.slice(0, 64) } : {}),
    canPost: s.canPost,
    lastSeenAt: s.lastSeenAt,
    lastTypingBroadcast: s.lastTypingBroadcast,
    lastTypingStopBroadcast: s.lastTypingStopBroadcast,
  };
}

function isFiniteNumber(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

/** Strict validation: anything unexpected returns null so the wake path
 *  treats the socket as pre-join (waits for a re-join frame) instead of
 *  crashing or trusting a half-session. */
export function fromAttachment(raw: unknown): SessionAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  try {
    if (JSON.stringify(raw).length > MAX_ATTACHMENT_JSON) return null;
  } catch {
    return null;
  }
  const a = raw as Record<string, unknown>;
  if (a.v !== 1) return null;
  if (typeof a.participantId !== 'string' || !a.participantId || a.participantId.length > 64) return null;
  if (typeof a.displayName !== 'string' || a.displayName.length > 64) return null;
  if (a.verifiedUsername !== undefined &&
    (typeof a.verifiedUsername !== 'string' || !a.verifiedUsername || a.verifiedUsername.length > 64)) return null;
  if (typeof a.canPost !== 'boolean') return null;
  if (!isFiniteNumber(a.joinedAt) || !isFiniteNumber(a.lastSeenAt) ||
    !isFiniteNumber(a.lastTypingBroadcast) || !isFiniteNumber(a.lastTypingStopBroadcast)) return null;
  return {
    v: 1,
    participantId: a.participantId,
    displayName: a.displayName,
    joinedAt: a.joinedAt,
    ...(a.verifiedUsername ? { verifiedUsername: a.verifiedUsername } : {}),
    canPost: a.canPost,
    lastSeenAt: a.lastSeenAt,
    lastTypingBroadcast: a.lastTypingBroadcast,
    lastTypingStopBroadcast: a.lastTypingStopBroadcast,
  };
}
