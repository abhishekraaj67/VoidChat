# VoidChat Deep Audit + SDLC Fix Plan — 2026-12-16 (evening)

Scope: every file line-by-line (64 TS/TSX files, ~14,400 lines) through
software-engineering standards, OOD/SOLID, and core CS subjects
(OS concurrency, DBMS storage design, Computer Networks, DSA complexity,
cryptography, OWASP/CWE).

## SDLC phases
1. **Requirements/Analysis** — 4 parallel audits (worker/server,
   hooks/crypto/services, UI, tests/config). ~90 verified findings.
2. **Design** — decisions below.
3. **Implementation** — 4 parallel fix streams on disjoint file scopes.
4. **Testing** — new behaviour tests for fixed bugs; full suite green.
5. **Verification** — strict lint, tests, build, secret scan.
6. **Deployment** — push + Cloudflare auto-sync + live verify
   (blocked on GitHub write route choice; separate gate).

## Design decisions
- Group/channel rooms: membership enforced on history/post/poll/WS-join
  via Auth DO room-access; roomCode separated from public id, random
  codes via crypto.getRandomValues; join requires invite or admin add
  (public groups explicitly flagged if kept).
- Stored history stays (owner decision) but sender identity bound to
  verified username; claims corrected everywhere.
- E2EE: send gated/warned until fingerprint verified where feasible;
  crypto reset on leave/room-change; full Double Ratchet = future work,
  documented residual risk. TURN server needs credentials = future.
- Dead UI features: either wire them up or remove the UI/state —
  no fake unread/mute/view-once/schedule.
- Big refactors (god hook split, timeline virtualization, chatlog
  per-message keys) done where safe in this pass; rest documented with
  exact next step, not silently dropped.

## Results
(filled after verification)

## Stream D notes (tests/config/docs)
- String-matching tests: phase2/3/4/5/6 converted to real DO behaviour
  tests (tests/do-fake.ts helper). Remaining readFileSync files are
  UI/asset contract checks only (favicon, qr-removal, telegram-clone,
  telegram-layout, ui-polish, history-sync cap/exclusions) — they guard
  user-visible labels and deleted-feature absence, which behaviour
  tests cannot reach without a DOM renderer.
- Coverage: @vitest/coverage-v8 + `npm run test:coverage`, CI uploads
  the report; no hard gate yet (ratchet after baseline stabilises).
- noUnusedLocals/noUnusedParameters: DEFERRED — enabling today fails
  with 30+ errors in src/worker files owned by other streams. Enable
  once those are cleaned; tests/ is already clean.
- Android release signing: intentionally unconfigured; keystore must
  come from CI secrets (see android/app/build.gradle comment).
- Playwright smoke: config + e2e/smoke.spec.ts present, browser not
  installed by default; run instructions in README section 3b.
- Coverage baseline 2026-12-16: lines 31.87%, branches 28.46%,
  functions 25.62% (156 tests, 21 files). Ratchet from here.

## Results (verified by Manager 12 integration pass)
- Version bumped to **1.0.5** (bump script now covers package, version.ts,
  Android, README, SW cache together).
- Lint: strict `tsc --noEmit` — 0 errors.
- Tests: **156/156 pass, 21 files** (string-matching phase tests converted
  to real Durable Object behaviour tests; coverage baseline lines 31.87%).
- Build: pass. Secret scan: clean. `wrangler deploy --dry-run`: pass.
- Fixed in this pass: membership gate on group/channel history/post/poll/
  WS-join, id != roomCode with CSPRNG codes, expired-room history wipe,
  signup race, onlyAdminsPost/channel-owner enforcement, per-message
  chatlog keys, body caps, creation quotas, story sweep, TOTP replay on
  disable/setup, login timing oracle, MITM send warning, crypto reset on
  leave/room-change, history forgery marking, cross-room state reset,
  server-frame validation, AAD seq + relay passthrough, queue caps,
  apiJson hardening, 2FA-disable UI, view-once/schedule wiring,
  scheduled duplicate-send, draft/mute/unread honesty, invite-after-login,
  notification spam, forward honesty, modal/keyboard a11y basics,
  CI hardening + coverage + dry-run, Android R8/FileProvider/SDK align,
  README claims corrected.
- Deferred with reasons (not silent): full Double Ratchet (protocol
  redesign), TURN server (needs credentials/infra), real unread counts
  and self-leave-group (need server model), god-hook full split and
  timeline virtualization (refactor risk), noUnusedLocals (30+ existing
  errors to clean first), Android signing (CI secrets), Playwright
  browsers not installed (smoke test ready).
- Push/deploy/auto-sync still blocked on GitHub write route choice.
