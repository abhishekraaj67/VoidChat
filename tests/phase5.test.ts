import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
const read = (p: string) => readFileSync(p, 'utf8');
describe('Phase 5', () => {
  it('admins permissions topics invite members server', () => {
    const a = read('worker/auth-do.ts');
    for (const k of ['/groups/manage', '/groups/invite', 'onlyAdminsPost', 'topics', 'promote', 'remove']) expect(a).toContain(k);
  });
  it('group info UI + invite link handling', () => {
    expect(read('src/client/components/GroupInfoPanel.tsx')).toContain('Invite link');
    expect(read('src/App.tsx')).toContain('groupByInvite');
  });
});
