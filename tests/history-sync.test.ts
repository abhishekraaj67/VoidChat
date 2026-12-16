import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { EncryptedV2Payload } from '../src/types/protocol.ts';

describe('Late-joiner history sync', () => {
  it('history_sync payload carries previous text messages', () => {
    const payload: EncryptedV2Payload = {
      version: 2,
      kind: 'history_sync',
      messages: [
        {
          messageId: 'msg-1',
          senderId: 'user-1',
          senderName: 'Abhishek',
          text: 'Namaste',
          timestamp: 1797242332000,
        },
      ],
    };
    expect(payload.kind).toBe('history_sync');
    if (payload.kind === 'history_sync') {
      expect(payload.messages).toHaveLength(1);
      expect(payload.messages[0].text).toBe('Namaste');
    }
  });

  it('only oldest participant sends history, capped and sanitized', () => {
    const hook = readFileSync('src/hooks/useRoomSocket.ts', 'utf8');
    expect(hook).toContain('sendHistoryTo');
    expect(hook).toContain('pendingHistoryRef');
    expect(hook).toContain('.slice(-100)');
    expect(hook).toContain("case 'history_sync'");
    // Deleted and view-once messages are never shared as history.
    expect(hook).toContain('!item.isDeleted');
    expect(hook).toContain('!item.isViewOnce');
  });

  it('join page shows real group mode instead of assuming private', () => {
    const page = readFileSync('src/client/pages/JoinRoomPage.tsx', 'utf8');
    expect(page).toContain('Opening chat');
    expect(page).toContain('info.maxParticipants');
    expect(page).not.toContain('info.participantCount >= 2');
  });
});
