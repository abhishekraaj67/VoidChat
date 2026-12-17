import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Attachment retry batch 2026-12-17 (Assistant 87): stored attachment
// downloads failed silently (.catch(() => undefined)) leaving an empty
// bubble with no name and no retry. Stored-send retry already lives in
// retrySendMessage (v1.1.3); this guards it plus the download state.
const read = (f: string) => readFileSync(f, 'utf8');
const hook = read('src/hooks/useRoomSocket.ts');
const chatArea = read('src/client/components/ChatArea.tsx');

describe('stored-chat send retry', () => {
  it('re-posts via postStoredMessage with the same messageId before the peer path', () => {
    const retry = hook.slice(hook.indexOf('const retrySendMessage'));
    const storedBranch = retry.indexOf('if (storedChat)');
    const peerPath = retry.indexOf('const currentIds');
    expect(storedBranch).toBeGreaterThan(-1);
    expect(storedBranch).toBeLessThan(peerPath);
    const branch = retry.slice(storedBranch, peerPath);
    expect(branch).toContain('postStoredMessage(roomCode');
    // Same id: server /post dedupes, so a lost-response retry cannot
    // double-post. Attachment + voice fields ride along.
    expect(branch).toContain('messageId, senderId: participantId');
    expect(branch).toContain('attachment: message.attachment');
    expect(branch).toContain('isVoiceNote: message.isVoiceNote');
    expect(branch).toContain("status: 'sending'");
    expect(branch).toContain("status: 'sent'");
    expect(branch).toContain("status: 'failed'");
  });
});

describe('stored attachment download state', () => {
  it('never swallows an attachment download failure silently', () => {
    const loader = hook.slice(hook.indexOf('const loadStoredAttachment'), hook.indexOf('const retryAttachmentLoad'));
    expect(loader).not.toContain('.catch(() => undefined)');
    expect(hook).toContain('attachmentLoadFailed: true');
    expect(hook).toContain('pendingAttachment: att');
  });

  it('both entry points (live frame + history) go through the loader', () => {
    expect(hook).toContain('loadStoredAttachment(frame.messageId, frame.attachment, roomCode)');
    expect(hook).toContain('loadStoredAttachment(m.messageId, m.attachment, code)');
    expect(hook).toContain('pendingAttachment: frame.attachment || undefined');
    expect(hook).toContain('pendingAttachment: m.deleted ? undefined : m.attachment || undefined');
  });

  it('retryAttachmentLoad only refetches a pending, unloaded attachment', () => {
    const fn = hook.slice(hook.indexOf('const retryAttachmentLoad'), hook.indexOf('const retryAttachmentLoad') + 500);
    expect(fn).toContain('!message?.pendingAttachment || message.attachment');
    expect(hook).toContain('retryAttachmentLoad,');
  });

  it('room switch mid-download cannot write into the new chat', () => {
    const loader = hook.slice(hook.indexOf('const loadStoredAttachment'), hook.indexOf('const retryAttachmentLoad'));
    expect(loader.match(/roomCodeRef\.current !== code/g)?.length).toBe(2);
  });
});

describe('pending attachment card UI', () => {
  it('shows name/size, loading state, and a failed state with Retry', () => {
    expect(chatArea).toContain('msg.pendingAttachment && !attachment');
    expect(chatArea).toContain('Attachment load nahi hua.');
    expect(chatArea).toContain('Attachment load ho raha hai');
    expect(chatArea).toContain('onRetryAttachment(msg.id)');
    expect(chatArea).toContain('role="alert"');
  });

  it('ChatRoomPage wires the retry handler through', () => {
    const page = read('src/client/pages/ChatRoomPage.tsx');
    expect(page).toContain('onRetryAttachment={retryAttachmentLoad}');
  });

  it('types carry the pending state', () => {
    const types = read('src/types/protocol.ts');
    expect(types).toContain('pendingAttachment?:');
    expect(types).toContain('attachmentLoadFailed?: boolean');
  });
});
