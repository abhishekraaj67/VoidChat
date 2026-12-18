import { describe, expect, it } from 'vitest';
import { toAttachment, fromAttachment } from '../worker/session-attachment.ts';

const base = {
  participant: { id: 'p-123', displayName: 'Abhishek', joinedAt: 1700000000000 },
  verifiedUsername: 'Bholu12',
  canPost: false,
  lastSeenAt: 1700000001000,
  lastTypingBroadcast: 0,
  lastTypingStopBroadcast: 1700000000500,
};

describe('session attachment (hibernation prep)', () => {
  it('round-trips a full session', () => {
    const a = toAttachment(base);
    expect(fromAttachment(a)).toEqual(a);
    expect(JSON.stringify(a).length).toBeLessThan(1024);
  });
  it('round-trips without verifiedUsername and with unicode name', () => {
    const a = toAttachment({ ...base, verifiedUsername: undefined, participant: { ...base.participant, displayName: 'अभिषेक 🎙' } });
    expect(fromAttachment(a)).toEqual(a);
    expect('verifiedUsername' in a).toBe(false);
  });
  it('rejects garbage, wrong version, and oversized payloads', () => {
    expect(fromAttachment(null)).toBeNull();
    expect(fromAttachment('x')).toBeNull();
    expect(fromAttachment({ ...toAttachment(base), v: 2 })).toBeNull();
    expect(fromAttachment({ ...toAttachment(base), displayName: 'x'.repeat(3000) })).toBeNull();
    expect(fromAttachment({ ...toAttachment(base), canPost: 'yes' })).toBeNull();
    expect(fromAttachment({ ...toAttachment(base), lastSeenAt: NaN })).toBeNull();
    expect(fromAttachment({ ...toAttachment(base), participantId: '' })).toBeNull();
  });
});
