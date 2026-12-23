import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { makeRoom, req } from './do-fake.ts';
import { hasTypedApprovalMarker, buildForward, replySnippet, searchableText } from '../src/utils/message-text.ts';
import { previewTextFor } from '../src/utils/inbox-preview.ts';

// v1.2.69 approval cards (Top-50 item 26): Muse-style Approve /
// Reject / Request changes. Server-stored; only someone other than
// the creator decides; first decision final (personal + group).
async function roomWith(users: string[], code: string) {
  const { room } = makeRoom();
  await room.fetch(req('/init', { body: { roomCode: code, mode: 'group', allowedUsers: users } }));
  return room;
}
const create = (room: ReturnType<typeof makeRoom>['room'], user: string, body: Record<string, unknown>) =>
  room.fetch(req('/approval', { headers: { 'X-Username': user }, body }));
const decide = (room: ReturnType<typeof makeRoom>['room'], user: string, body: Record<string, unknown>) =>
  room.fetch(req('/approval-decide', { headers: { 'X-Username': user }, body }));

describe('v1.2.69 approval card', () => {
  it('create, other approves, decision stored with who/when', async () => {
    const room = await roomWith(['alice', 'bob'], 'APPRROOM01');
    const created = await create(room, 'alice', { title: 'Deploy v2?', detail: 'Tests green', link: 'https://example.com/pr/1' });
    expect(created.status).toBe(201);
    const { approval } = (await created.json()) as { approval: { id: string; decision: unknown } };
    expect(approval.decision).toBeNull();
    const ok = await decide(room, 'bob', { approvalId: approval.id, action: 'approve' });
    expect(ok.status).toBe(200);
    const data = (await ok.json()) as { approval: { decision: { action: string; by: string; at: number } } };
    expect(data.approval.decision.action).toBe('approve');
    expect(data.approval.decision.by).toBe('bob');
    expect(data.approval.decision.at).toBeGreaterThan(0);
  });

  it('creator cannot decide own card; second decision is refused (immutable)', async () => {
    const room = await roomWith(['alice', 'bob', 'carol'], 'APPRROOM02');
    const { approval } = (await (await create(room, 'alice', { title: 'Ship it?' })).json()) as { approval: { id: string } };
    expect((await decide(room, 'alice', { approvalId: approval.id, action: 'approve' })).status).toBe(403);
    expect((await decide(room, 'bob', { approvalId: approval.id, action: 'reject' })).status).toBe(200);
    const again = await decide(room, 'carol', { approvalId: approval.id, action: 'approve' });
    expect(again.status).toBe(409);
    const list = (await (await room.fetch(req('/approvals', { headers: { 'X-Username': 'alice' } }))).json()) as {
      approvals: Array<{ decision: { action: string; by: string } }>;
    };
    expect(list.approvals[0].decision).toMatchObject({ action: 'reject', by: 'bob' });
  });

  it('request changes needs a note and stores it', async () => {
    const room = await roomWith(['alice', 'bob'], 'APPRROOM03');
    const { approval } = (await (await create(room, 'alice', { title: 'Thumbnail final?' })).json()) as { approval: { id: string } };
    expect((await decide(room, 'bob', { approvalId: approval.id, action: 'changes' })).status).toBe(400);
    const ok = await decide(room, 'bob', { approvalId: approval.id, action: 'changes', note: 'Text bada karo' });
    expect(ok.status).toBe(200);
    const data = (await ok.json()) as { approval: { decision: { action: string; note: string } } };
    expect(data.approval.decision).toMatchObject({ action: 'changes', note: 'Text bada karo' });
  });

  it('validation: title required, bad link refused, outsider refused, unknown card 404', async () => {
    const room = await roomWith(['alice', 'bob'], 'APPRROOM04');
    expect((await create(room, 'alice', { title: '  ' })).status).toBe(400);
    expect((await create(room, 'alice', { title: 'X', link: 'javascript:alert(1)' })).status).toBe(400);
    expect((await create(room, 'mallory', { title: 'X' })).status).toBe(403);
    expect((await decide(room, 'bob', { approvalId: 'appr-nope', action: 'approve' })).status).toBe(404);
    expect((await decide(room, 'bob', { approvalId: 'appr-nope', action: 'maybe' })).status).toBe(400);
  });

  it('history carries the card marker; typed marker cannot spoof a card', async () => {
    const room = await roomWith(['alice', 'bob'], 'APPRROOM05');
    const { approval } = (await (await create(room, 'alice', { title: 'Budget approve?' })).json()) as { approval: { id: string } };
    const hist = (await (await room.fetch(req('/history', { headers: { 'X-Username': 'bob' } }))).json()) as {
      messages: Array<{ plainText?: string }>;
    };
    expect(hist.messages.some((m) => m.plainText === `[[APPROVAL:${approval.id}]] Budget approve?`)).toBe(true);
    const spoof = await room.fetch(req('/post', {
      headers: { 'X-Username': 'bob' },
      body: { messageId: 'msg-spoof-1', text: '[[APPROVAL:appr-fake]] Fake card', timestamp: Date.now() },
    }));
    expect(spoof.status).toBe(400);
  });

  it('idempotent create: same requestId returns the same card once', async () => {
    const room = await roomWith(['alice', 'bob'], 'APPRROOM06');
    const body = { title: 'Once only?', requestId: 'req-approval-1' };
    const first = (await (await create(room, 'alice', body)).json()) as { approval: { id: string } };
    const retryRes = await create(room, 'alice', body);
    expect(retryRes.status).toBe(200);
    const retry = (await retryRes.json()) as { approval: { id: string }; duplicate?: boolean };
    expect(retry.approval.id).toBe(first.approval.id);
    expect(retry.duplicate).toBe(true);
  });

  it('marker helpers: preview, quote, search, forward carry the title only', () => {
    const text = '[[APPROVAL:appr-1-abc]] Deploy v2?';
    expect(hasTypedApprovalMarker(text)).toBe(true);
    expect(hasTypedApprovalMarker(`[[SILENT]]${text}`)).toBe(true);
    expect(hasTypedApprovalMarker('discuss [[APPROVAL:x]] mid-text')).toBe(false);
    expect(replySnippet(text, null)).toBe('Deploy v2?');
    expect(searchableText(text, null)).toBe('Deploy v2?');
    expect(buildForward('alice', text, null)?.body).toBe('Deploy v2?');
    const preview = previewTextFor(
      { id: 'm1', senderId: 'alice', timestamp: 1, text, senderName: 'alice', forwardedFrom: null },
      { id: 'bob', name: 'bob' },
      false,
    );
    expect(preview).toContain('Approval: Deploy v2?');
  });

  it('version is 1.2.80 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.80'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.80"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.80');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.80'");
  });
});
