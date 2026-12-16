# VoidChat SDLC Fix Plan — 2026-12-16

Source: full code audit 2026-12-16 (score 58/100, 6 Critical + High + Medium).
Owner decision: "saare fix karne h sdlc wise" — every finding gets fixed or
explicitly accepted with a written reason. No silent drops.

## SDLC stages
1. Requirements: this plan maps every audit finding to a phase.
2. Design: decisions recorded below before code changes.
3. Implementation: phase by phase, smallest safe change per finding.
4. Testing: existing 151 tests must stay green; new behaviour gets new
   real (non-string-matching) tests, especially auth/authorization.
5. Verification: lint + test + build run and recorded; live deploy is a
   separate approval gate (push/deploy only on owner yes).
6. Documentation: README claims corrected to match code; this file updated
   with actual results.

## Design decisions
- Identity always comes from the session token, never from request body.
- Discovery lists (groups/channels) stay visible to logged-in users, but
  roomCode/inviteCode are only returned to members/subscribers.
- Personal/Saved rooms bind an allowedUsers list into room metadata;
  history/post/poll/WebSocket-join all enforce it.
- Stored plainText (group documentation history, owner decision 2026-12-15)
  stays, but behind auth+membership, and README stops claiming
  zero-knowledge for stored history. Honest claim > false claim.
- Sessions expire in 30 days; web uses HttpOnly cookie, Capacitor keeps
  Bearer token (cross-origin cookies do not work in the native shell).
- Passwords: new signups min 10 chars, PBKDF2 600k iterations with
  per-account iteration count + transparent upgrade on login (old
  accounts keep working).
- Rate limiting moves to Cloudflare native rate-limit bindings with
  in-memory fallback for local dev/tests.

## Phase 1 — Critical (C1-C6)
- C1 auth on users/groups/channels/stories/join/subscribe/invite;
  strip roomCode/inviteCode for non-members; manage topic/add = member only
- C2 personal/saved: token required, identity from token, allowedUsers
- C3 history/post/poll: auth + membership, sender from token,
  chatlog deleted on room expiry (was kept forever)
- C4 auth hardening: rate limit, password policy, PBKDF2 600k + upgrade,
  constant-time compare, session expiry, 2FA disable/setup need code,
  TOTP replay protection, HttpOnly cookie on web
- C5 createdBy/owner from token
- C6 live drift: fixed by deploy + verify (approval gate, not code)

## Phase 2 — High
- CSP connect-src locked to self + wss; localhost CORS only in dev;
  remove localStorage relay-URL override
- Cloudflare native rate limiting (global, not per-isolate)
- Room codes 8 chars; typed codes min 6
- Drafts to sessionStorage; scheduled messages encrypted at rest
- Android: allowBackup=false, cleartext=false, appId com.voidchat.messenger,
  versionName synced, old NEXUS.apk removed from repo
- Chatlog/poll write serialization (race), ciphertext cap lowered
- Photo/story MIME whitelist (no SVG), blocked list enforced,
  remove hardcoded test-name filtering from production
- E2EE: HKDF context bound to room; MITM residual documented
  (fingerprint verification is the mitigation; full ratchet = future work)
- Single Auth DO: accepted for current scale, documented; list scans
  remain O(n) — revisit at >10k users

## Phase 3 — Medium
- Remove unused deps; vitest/@types to devDependencies; dedupe vite
- TypeScript strict mode
- GitHub Actions CI (lint + test + build)
- Nexus/TeamChat remnants removed (storage keys migrated, protocol
  context renamed — old APK/clients must update, noted in release)
- Google Fonts removed (system font stack, no third-party IP leak)
- README version + claims corrected; .env.production gitignored
- server/relay.ts kept as dev-only, marked clearly (worker = production)
- Bundle code-splitting via manual chunks if low-risk

## Phase 4 — Test & verify
- New tests/auth-authorization.test.ts with real DO unit tests
- Full lint/test/build; results recorded here
- Push + deploy only after owner approval; then live header/API verify

## Results (2026-12-16, verified locally)
- Lint: `tsc --noEmit` with **strict mode ON** — 0 errors
  (added missing @types/react/@types/react-dom, fixed 24 strict errors).
- Tests: **158/158 pass** (151 existing + 7 new real auth/authorization
  tests in tests/auth-authorization.test.ts).
- Build: pass; bundle split into react/icons/app chunks
  (app 356 KB, gzip 106 KB).
- Secret scan: clean. Nexus/TeamChat remnants in code: zero
  (only legacy storage-key migration strings remain, by design).
- Removed from repo: release/NEXUS.apk, .env.production (now gitignored).

## Residual / accepted risks (written, not silent)
- C6 live drift closes only after deploy + live verification (approval gate).
- E2EE key exchange is unauthenticated; fingerprint verification (now
  96-bit) is the MITM mitigation. Full ratchet/forward secrecy = future.
- Stored history is not zero-knowledge (owner decision 2026-12-15);
  README now says so honestly. It is auth+membership gated and deleted
  on room expiry.
- Single Auth Durable Object remains the scale bottleneck (fine now,
  revisit at >10k users). npm audit still blocked by registry policy,
  dependency CVEs unverified.
- Protocol context renamed VOIDCHAT-E2EE-v1 and Android appId changed to
  com.voidchat.messenger: old APK/clients must update; Android installs
  as a new app.
