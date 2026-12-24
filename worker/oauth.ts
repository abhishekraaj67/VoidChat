/**
 * "Connect to Muse" OAuth 2.0 provider (v1.2.84) — see docs/API.md.
 *
 * Why: a bot token shown once in the UI still had to be copy-pasted
 * into a secure vault by hand; the agent itself cannot do that. With
 * this flow VoidChat is the OAuth provider: Muse's custom-connector
 * OAuth dance lands the token straight in its vault, no copy-paste.
 *
 * Flow: dynamic client registration (RFC 7591) -> GET
 * /oauth/authorize (VoidChat login required; the owner picks the bot
 * name + which chats the bot may touch, Approve/Deny) -> one-time
 * code (5 min, hash-stored) -> POST /oauth/token with PKCE verifier
 * returns the usual scoped vcbot_ token. PKCE S256 is mandatory for
 * every client, state is mandatory, redirect_uri must exactly match
 * a registered URI, and the code is consumed on first exchange
 * attempt (replay/brute-force both die). Secrets are never logged;
 * only hashes are stored (client secret, code, bot token).
 */
import { Env } from './types.ts';
import { BotRouteDeps, ownerCanApprove } from './bot-routes.ts';
import { botApiLimiter, oauthConsentLimiter } from './rate-limit.ts';
import { normalizeRoomCode, isValidRoomCode } from '../src/utils/room-code.ts';

export interface OAuthDeps extends BotRouteDeps { clientIp: string }

const SCOPE = 'voidchat.bot';
// Same re-auth rule as Settings bot creation (v1.2.82): a session
// older than a day (or of unknown age) must re-prove the password
// before an approve can mint a bot token.
function needsReauth(auth: { sessionCreatedAt?: number }): boolean {
  return !auth.sessionCreatedAt || Date.now() - auth.sessionCreatedAt >= 24 * 3600_000;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function jsonRes(deps: OAuthDeps, body: unknown, status = 200): Response {
  const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  deps.applySecurityHeaders(headers, null);
  return new Response(JSON.stringify(body), { status, headers });
}
function oauthErr(deps: OAuthDeps, status: number, error: string, description: string): Response {
  return jsonRes(deps, { error, error_description: description }, status);
}
function htmlRes(deps: OAuthDeps, title: string, inner: string, status = 200): Response {
  const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  deps.applySecurityHeaders(headers, null);
  // The consent page is a plain server form: no scripts at all, and
  // the form may only post back to this origin (the 302 to the
  // client's redirect_uri is a navigation, not a form action).
  headers.set('Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${esc(title)} · VoidChat</title><style>` +
    `body{margin:0;background:#0E1621;color:#fff;font-family:system-ui,sans-serif}` +
    `main{max-width:440px;margin:0 auto;padding:24px 16px 40px}` +
    `h1{font-size:20px;margin:8px 0 4px}p{color:#A8B8C8;font-size:14px;line-height:1.5}` +
    `label{display:flex;gap:10px;align-items:center;padding:12px;border:1px solid #22384F;` +
    `border-radius:12px;margin:8px 0;min-height:44px;cursor:pointer}` +
    `input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:12px;border-radius:12px;` +
    `border:1px solid #22384F;background:#17212B;color:#fff;font-size:16px}` +
    `input[type=checkbox]{width:20px;height:20px;accent-color:#2AABEE}` +
    `.row{display:flex;gap:12px;margin-top:20px}` +
    `button{flex:1;min-height:48px;border:0;border-radius:12px;font-size:16px;cursor:pointer}` +
    `.approve{background:#2AABEE;color:#fff}.deny{background:#22384F;color:#fff}` +
    `.warn{background:#2B2113;border:1px solid #6B5316;border-radius:12px;padding:12px}` +
    `small{color:#7A8FA3}</style></head><body><main>${inner}</main></body></html>`;
  return new Response(body, { status, headers });
}
function redirectTo(uri: string, params: Record<string, string>): Response {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return new Response(null, {
    status: 302,
    headers: { Location: u.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

interface ClientInfo {
  clientId: string; clientName: string; redirectUris: string[];
  tokenEndpointAuthMethod: string;
}
async function fetchClient(deps: OAuthDeps, env: Env, clientId: string): Promise<ClientInfo | null> {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(clientId)) return null;
  try {
    const res = await deps.accountsStub(env).fetch(
      new Request(`https://do/oauth-client?id=${encodeURIComponent(clientId)}`));
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as { client?: ClientInfo };
    return data.client && Array.isArray(data.client.redirectUris) ? data.client : null;
  } catch { return null; }
}

interface AuthorizeParams {
  clientId: string; redirectUri: string; state: string;
  codeChallenge: string; scope: string;
}
function parseAuthorize(get: (k: string) => string): AuthorizeParams {
  return {
    clientId: get('client_id'), redirectUri: get('redirect_uri'),
    state: get('state'), codeChallenge: get('code_challenge'),
    scope: get('scope') || SCOPE,
  };
}
/** Validate everything that must hold before we may redirect back
 *  to the client. Returns an error page/response, or null when the
 *  request may proceed to consent. Errors before redirect_uri is
 *  verified are shown here, never redirected (open-redirect guard). */
async function validateAuthorize(
  deps: OAuthDeps, env: Env, p: AuthorizeParams, responseType: string, challengeMethod: string,
): Promise<{ client: ClientInfo } | { error: Response }> {
  const bad = (msg: string) => ({
    error: htmlRes(deps, 'Connect failed',
      `<h1>Connect nahi ho paya</h1><p>${esc(msg)}</p>`, 400),
  });
  if (responseType !== 'code') return bad('Only response_type=code is supported.');
  if (!p.state || p.state.length > 512) return bad('A state parameter is required.');
  if (challengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.codeChallenge)) {
    return bad('PKCE with code_challenge_method=S256 is required.');
  }
  if (p.scope.split(/\s+/).some((s) => s && s !== SCOPE)) {
    return bad(`Only the ${SCOPE} scope is supported.`);
  }
  const client = await fetchClient(deps, env, p.clientId);
  if (!client) return bad('Unknown client. Register the client first (POST /oauth/register).');
  // Exact-match allowlist: the redirect must be one the client
  // registered, byte for byte. No prefix/wildcard matching.
  if (!client.redirectUris.includes(p.redirectUri)) {
    return bad('redirect_uri does not match any registered URI for this client.');
  }
  return { client };
}

export async function handleOAuth(
  request: Request, url: URL, env: Env, deps: OAuthDeps,
): Promise<Response | null> {
  const path = url.pathname;

  // --- Discovery (RFC 8414) ---
  if (path === '/.well-known/oauth-authorization-server' && request.method === 'GET') {
    return jsonRes(deps, {
      issuer: url.origin,
      authorization_endpoint: `${url.origin}/oauth/authorize`,
      token_endpoint: `${url.origin}/oauth/token`,
      registration_endpoint: `${url.origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [SCOPE],
    });
  }

  // --- Dynamic client registration (RFC 7591) ---
  if (path === '/oauth/register' && request.method === 'POST') {
    if (!botApiLimiter.check(`oauth-register:${deps.clientIp}`).allowed) {
      return oauthErr(deps, 429, 'rate_limited', 'Too many registrations. Please wait a moment.');
    }
    const raw = await deps.readBodyCapped(request, 16 * 1024);
    if (raw === null) return oauthErr(deps, 413, 'invalid_client_metadata', 'Request body too large');
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(raw || '{}') as Record<string, unknown>; } catch {
      return oauthErr(deps, 400, 'invalid_client_metadata', 'Invalid JSON body');
    }
    const res = await deps.accountsStub(env).fetch(new Request('https://do/oauth-register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })).catch(() => null);
    if (!res) return oauthErr(deps, 503, 'server_error', 'Could not register. Please retry.');
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return oauthErr(deps, res.status,
        typeof data.error === 'string' ? data.error : 'invalid_client_metadata',
        typeof data.error_description === 'string' ? data.error_description : 'Registration rejected');
    }
    return jsonRes(deps, data, 201);
  }

  // --- Authorize: consent page (GET) ---
  if (path === '/oauth/authorize' && request.method === 'GET') {
    const p = parseAuthorize((k) => url.searchParams.get(k) || '');
    const verdict = await validateAuthorize(deps, env, p,
      url.searchParams.get('response_type') || '',
      url.searchParams.get('code_challenge_method') || '');
    if ('error' in verdict) return verdict.error;
    const auth = await deps.verifyAuth(request, env);
    if (!auth) {
      // Login first, then come straight back to this consent page.
      const back = `/oauth/authorize${url.search}`;
      return htmlRes(deps, 'Login required',
        `<h1>Pehle VoidChat login karo</h1>` +
        `<p>Connect karne ke liye usi VoidChat account se login karo jiske naam se bot chalega.</p>` +
        `<p><a href="/?oauth_return=${encodeURIComponent(back)}" style="color:#2AABEE">VoidChat login kholo</a></p>` +
        `<p><small>Login ke baad tum wapas isi page par aa jaoge.</small></p>`, 401);
    }
    const chatsRes = await deps.accountsStub(env).fetch(new Request(
      `https://do/oauth-chats?username=${encodeURIComponent(auth.username)}`)).catch(() => null);
    const chatsData = chatsRes?.ok
      ? (await chatsRes.json().catch(() => ({}))) as { chats?: Array<{ id: string; label: string; kind: string }> }
      : {};
    const chats = Array.isArray(chatsData.chats) ? chatsData.chats : [];
    const redirectHost = new URL(p.redirectUri).host;
    const hidden = (name: string, value: string) =>
      `<input type="hidden" name="${name}" value="${esc(value)}">`;
    const chatRows = chats.length
      ? chats.map((c) =>
        `<label><input type="checkbox" name="conversations" value="${esc(c.id)}">` +
        `<span>${esc(c.label)} <small>(${esc(c.kind)})</small></span></label>`).join('')
      : '<p>Abhi koi chat nahi mili. Pehle VoidChat me ek chat kholo, phir dobara try karo.</p>';
    return htmlRes(deps, 'Connect to VoidChat',
      `<h1>${esc(verdict.client.clientName)} ko VoidChat se jodo?</h1>` +
      `<p>Login: <b>@${esc(auth.username)}</b>. Bot tumhare naam se sirf chuni hui chat me ` +
      `message padh/bhej sakega. Token seedha dusri taraf ki secure jagah jayega, yahan dikhega nahi.</p>` +
      `<p class="warn">Approve karne par jawab <b>${esc(redirectHost)}</b> ko jayega. ` +
      `Agar ye naam pehchana nahi lagta to Deny dabao.</p>` +
      `<form method="POST" action="/oauth/authorize">` +
      hidden('client_id', p.clientId) + hidden('redirect_uri', p.redirectUri) +
      hidden('state', p.state) + hidden('code_challenge', p.codeChallenge) +
      hidden('code_challenge_method', 'S256') + hidden('response_type', 'code') +
      hidden('scope', p.scope) +
      `<p>Bot ka naam</p><input type="text" name="bot_name" maxlength="60" ` +
      `value="${esc(verdict.client.clientName.slice(0, 60))}" required>` +
      `<p>Bot kin chat me chalega? (kam se kam ek chuno)</p>${chatRows}` +
      (needsReauth(auth)
        ? `<p>Suraksha ke liye apna VoidChat password dobara dalo ` +
          `(ye login ek din se purana hai)</p>` +
          `<input type="password" name="password" autocomplete="current-password" required>`
        : '') +
      `<div class="row"><button class="deny" name="decision" value="deny" type="submit">Deny</button>` +
      `<button class="approve" name="decision" value="approve" type="submit">Approve</button></div>` +
      `</form><p><small>Baad me Settings → Bots / API se bot band (revoke) kar sakte ho, ` +
      `token turant mar jayega.</small></p>`);
  }

  // --- Authorize: consent submit (POST) ---
  if (path === '/oauth/authorize' && request.method === 'POST') {
    // CSRF guard beyond SameSite=Lax: a browser form POST always
    // carries Origin, and a cross-site one must never approve a
    // consent with the victim's cookie. Sec-Fetch-Site is the
    // second signal when present. (A non-browser caller with a
    // stolen cookie can forge both — that is what the password
    // re-auth on old sessions is for.)
    const origin = request.headers.get('Origin');
    const fetchSite = request.headers.get('Sec-Fetch-Site');
    if ((origin && origin !== url.origin)
      || (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')) {
      return htmlRes(deps, 'Connect failed',
        '<h1>Connect nahi ho paya</h1><p>Ye request VoidChat page se nahi aayi.</p>', 403);
    }
    if (!oauthConsentLimiter.check(`oauth-consent:${deps.clientIp}`).allowed) {
      return htmlRes(deps, 'Connect failed',
        '<h1>Thoda ruko</h1><p>Bahut zyada koshish ho gayi. Ek minute baad dobara try karo.</p>', 429);
    }
    const raw = await deps.readBodyCapped(request, 32 * 1024);
    if (raw === null) return htmlRes(deps, 'Connect failed', '<h1>Request bahut badi hai</h1>', 413);
    const form = new URLSearchParams(raw);
    const p = parseAuthorize((k) => form.get(k) || '');
    const verdict = await validateAuthorize(deps, env, p,
      form.get('response_type') || '', form.get('code_challenge_method') || '');
    if ('error' in verdict) return verdict.error;
    const auth = await deps.verifyAuth(request, env);
    if (!auth) {
      return htmlRes(deps, 'Login required',
        '<h1>Pehle VoidChat login karo</h1><p>Session khatm ho gaya. Dobara shuru karo.</p>', 401);
    }
    if (form.get('decision') !== 'approve') {
      return redirectTo(p.redirectUri, { error: 'access_denied', state: p.state });
    }
    const conversations = [...new Set(form.getAll('conversations')
      .map((c) => normalizeRoomCode(c)).filter((c) => isValidRoomCode(c)))].slice(0, 50);
    if (!conversations.length) {
      return htmlRes(deps, 'Chat chuno',
        '<h1>Ek chat chuno</h1><p>Bot ko kam se kam ek chat ki ijazat deni hogi. ' +
        'Wapas jaakar chat tick karo.</p>', 400);
    }
    // Scope gate: the owner may only approve chats they can access
    // right now — same check as bot creation in Settings.
    for (const code of conversations) {
      const access = await ownerCanApprove(deps, env, auth.username, code);
      if (!access.ok) {
        return htmlRes(deps, 'Chat nahi mili',
          `<h1>Ye chat approve nahi ho sakti</h1><p>${esc(access.message)}</p>`, access.status);
      }
    }
    const botName = (form.get('bot_name') || '').trim().slice(0, 60) || verdict.client.clientName;
    const res = await deps.accountsStub(env).fetch(new Request('https://do/oauth-code-create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        owner: auth.username, clientId: p.clientId, redirectUri: p.redirectUri,
        codeChallenge: p.codeChallenge, conversations, botName, scope: p.scope,
        reauthRequired: needsReauth(auth), password: form.get('password') || '',
      }),
    })).catch(() => null);
    const data = res ? (await res.json().catch(() => ({}))) as { code?: string; error?: string } : {};
    if (!res?.ok || !data.code) {
      return htmlRes(deps, 'Connect failed',
        `<h1>Connect nahi ho paya</h1><p>${esc(data.error || 'Dobara try karo.')}</p>`, res?.status || 503);
    }
    return redirectTo(p.redirectUri, { code: data.code, state: p.state });
  }

  // --- Token exchange ---
  if (path === '/oauth/token' && request.method === 'POST') {
    if (!botApiLimiter.check(`oauth-token:${deps.clientIp}`).allowed) {
      return oauthErr(deps, 429, 'rate_limited', 'Too many token requests. Please wait a moment.');
    }
    const raw = await deps.readBodyCapped(request, 16 * 1024);
    if (raw === null) return oauthErr(deps, 413, 'invalid_request', 'Request body too large');
    let fields: Record<string, string> = {};
    const contentType = request.headers.get('Content-Type') || '';
    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(raw || '{}') as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') fields[k] = v;
      } catch { return oauthErr(deps, 400, 'invalid_request', 'Invalid JSON body'); }
    } else {
      fields = Object.fromEntries(new URLSearchParams(raw));
    }
    // client_secret_basic: Authorization: Basic base64(id:secret)
    const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/.exec(request.headers.get('Authorization') || '');
    if (basic) {
      try {
        const decoded = atob(basic[1]);
        const sep = decoded.indexOf(':');
        if (sep > 0) {
          fields.client_id = fields.client_id || decodeURIComponent(decoded.slice(0, sep));
          fields.client_secret = fields.client_secret || decodeURIComponent(decoded.slice(sep + 1));
        }
      } catch { /* malformed basic auth: fields stay unset, exchange rejects */ }
    }
    if (fields.grant_type !== 'authorization_code') {
      return oauthErr(deps, 400, 'unsupported_grant_type', 'Only grant_type=authorization_code is supported');
    }
    const res = await deps.accountsStub(env).fetch(new Request('https://do/oauth-token-exchange', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: fields.code || '', clientId: fields.client_id || '',
        clientSecret: fields.client_secret || '', redirectUri: fields.redirect_uri || '',
        codeVerifier: fields.code_verifier || '',
      }),
    })).catch(() => null);
    if (!res) return oauthErr(deps, 503, 'server_error', 'Could not exchange code. Please retry.');
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return oauthErr(deps, res.status,
        typeof data.error === 'string' ? data.error : 'invalid_grant',
        typeof data.error_description === 'string' ? data.error_description : 'Code exchange rejected');
    }
    return jsonRes(deps, data);
  }

  return null;
}
