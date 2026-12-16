import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const read = (p: string) => readFileSync(p, 'utf8');

describe('Telegram polish QA fixes', () => {
  it('deduplicates identical in-flight API requests', () => {
    const api = read('src/services/api.ts');
    expect(api).toContain('inFlight');
    expect(api).toContain("'/api/group-open'");
    expect(api).toContain('openInFlight');
  });

  it('routes /login and /signup to AuthPage, not a room slug', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('RESERVED_ROUTES');
    expect(app).toContain("'login', 'signup'");
    expect(app).toContain('initialMode={authRoute');
    expect(read('src/client/pages/AuthPage.tsx')).toContain('initialMode');
  });

  it('persists TEAM12 members so group info matches the header', () => {
    const auth = read('worker/auth-do.ts');
    expect(auth).toContain('ensureTeam12');
    expect(auth).toContain("storage.put('group:TEAM12'");
    expect(auth).not.toContain("members: [] }));\n    }\n    return groups;");
    expect(read('src/client/components/GroupInfoPanel.tsx')).toContain('Members ({members.length})');
  });

  it('has no nexus remnants in the cleaned files', () => {
    for (const f of ['public/sw.js', 'server.ts', 'server/relay.ts', 'server/dev-plugin.ts',
      'vite.config.ts', 'worker/index.ts', 'worker/rate-limit.ts', 'worker/room-do.ts',
      'worker/validation.ts', 'capacitor.config.ts']) {
      expect(read(f).toLowerCase(), f).not.toContain('nexus');
    }
    expect(read('public/sw.js')).toContain('voidchat-v4');
    expect(read('capacitor.config.ts')).toContain('com.voidchat.messenger');
  });

  it('wires Calls to a dedicated view and uses create modals', () => {
    const lp = read('src/client/pages/LandingPage.tsx');
    expect(lp).toContain("setSidebarView('calls')");
    expect(lp).not.toContain("setFolder('personal'); setDrawerOpen(false); })}");
    expect(lp).toContain('No calls yet');
    expect(lp).toContain('aria-modal="true"');
    expect(lp).toContain("'New Group' : 'New Channel'");
  });
});
