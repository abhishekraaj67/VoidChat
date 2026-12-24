import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { recoveryPrompt, recoveryDismissKey } from '../src/utils/recovery-prompt.ts';

// v1.2.74: annoying-banner fix + P1 polish.
const base = { email: '', emailPending: '', totpEnabled: false, recoveryCodesRemaining: 0 };
const now = 1_800_000_000_000;
const read = (f: string) => readFileSync(f, 'utf8');

describe('v1.2.74 recovery strip', () => {
  it('email service off: offers recovery codes, never the dead-end email screen', () => {
    const p = recoveryPrompt({ ...base, emailServiceConfigured: false }, 0, now);
    expect(p?.section).toBe('2fa');
    expect(p?.actionLabel).toBe('Save recovery codes');
    expect(p?.line.length).toBeLessThan(60);
  });
  it('email service off + healthy codes stays silent', () => {
    expect(recoveryPrompt({ ...base, emailServiceConfigured: false, totpEnabled: true, recoveryCodesRemaining: 9 }, 0, now)).toBeNull();
  });
  it('pending email with service off also routes to codes', () => {
    const p = recoveryPrompt({ ...base, emailPending: 'a@b.example', emailServiceConfigured: false }, 0, now);
    expect(p?.section).toBe('2fa');
  });
  it('email service on keeps the email route', () => {
    const p = recoveryPrompt({ ...base, emailServiceConfigured: true }, 0, now);
    expect(p?.section).toBe('email');
    expect(p?.actionLabel).toBe('Add recovery email');
  });
  it('permanent dismiss silences it forever, per account', () => {
    expect(recoveryPrompt(base, 0, now, true)).toBeNull();
    expect(recoveryDismissKey('Alice')).not.toBe(recoveryDismissKey('bob'));
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('Dismiss recovery reminder permanently');
    expect(landing).toContain('recoveryDismissKey(username)');
    expect(landing).toContain('prompt.line');
    expect(landing).not.toContain('prompt.title}</p>');
  });
  it('profile carries emailServiceConfigured from the server', () => {
    expect(read('worker/auth-do.ts')).toContain('emailServiceConfigured: Boolean(this.env?.RESEND_API_KEY?.trim())');
    expect(read('src/services/api.ts')).toContain('emailServiceConfigured: p.emailServiceConfigured === true');
    const settings = read('src/client/components/SettingsPanel.tsx');
    expect(settings).toContain('Email codes are not set up on this server yet');
    expect(settings).toContain('Save recovery codes instead');
  });
});

describe('v1.2.74 P1 polish', () => {
  it('closing a Settings sub-screen returns to the menu', () => {
    const settings = read('src/client/components/SettingsPanel.tsx');
    expect(settings).toContain("if (sectionRef.current !== 'menu')");
  });
  it('light theme own bubble is a light tint, not dark navy', () => {
    const css = read('src/index.css');
    expect(css).toContain('html[data-theme="light"] [class~="bg-[#2B5278]"] { background-color: #DCEFFB !important; }');
  });
  it('username casing: server casing wins, @handle lowercase', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('[...serverPersonal, ...openedPersonal]');
    expect(landing).toContain('@{username.toLowerCase()}');
    expect(read('src/client/components/SettingsPanel.tsx')).toContain('@{profile.username.toLowerCase()}');
    expect(landing).toContain('Dark Mode');
    expect(landing).not.toContain('Night Mode</span>');
  });
  it('attach limit printed under the composer', () => {
    const input = read('src/client/components/MessageInput.tsx');
    expect(input).toContain('Attach: video up to 50 MB · other files up to 25 MB');
    expect(input).toContain('Attach: files up to 3 MB in encrypted rooms');
  });
  it('version is 1.2.90 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.90'");
    expect(read('package.json')).toContain('"version": "1.2.90"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.90');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.90'");
  });
});

describe('v1.2.74 approval card collapsible', () => {
  it('collapsed by default, detail behind Show details, result line always visible', () => {
    const card = read('src/client/components/ApprovalCard.tsx');
    expect(card).toContain('const [expanded, setExpanded] = useState(false)');
    expect(card).toContain("expanded ? 'Hide details' : 'Show details'");
    expect(card).toContain('aria-expanded={expanded}');
    expect(card).toContain('{expanded && card.detail &&');
    expect(card).toContain('{expanded && card.link &&');
    expect(card).toContain('{expanded && card.decision.note &&');
    // Decision result + buttons are outside the expanded block.
    expect(card).toContain('DECISION_LABEL[card.decision.action]');
    expect(card).not.toContain('{expanded && card.decision ?');
  });
});
