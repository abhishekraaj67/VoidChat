# VoidChat Bot / Agent API

Version 1.2.90 · Base URL: `https://voidchat.bholu12.workers.dev`

A bot token lets an agent or script work inside **approved conversations
only**. The token acts as its owner account, but every call is checked
against the bot's approved conversation list first, and then against live
membership / can-post / block rules — exactly like a normal user post.
Removing the owner from a group also cuts the bot off, immediately.

Conversation ids are the room codes you already see in VoidChat
(personal, group, channel, Saved Messages, or an existing ad-hoc room).
Cloud (stored) chats are the supported surface: encrypted ad-hoc rooms
have no server-side plaintext, so their messages read as
`type: "encrypted"` with `text: null` and they emit no webhooks.

## Sabse asaan: ek chat wala bot (no conversation id)

Most agents are approved for exactly **one** chat — usually the owner's
personal chat. For those, there is no conversation id to find first:

```http
GET  /api/v1/messages                 read that one chat
POST /api/v1/messages                 send to that one chat
GET  /api/v1/approvals                list its approval cards
POST /api/v1/approvals                create an approval card in it
```

Same bodies, query params (`limit`, `after`, `before`), responses,
`Idempotency-Key` rule, scope/membership checks, rate limits and audit
log as the explicit `/api/v1/conversations/{id}/...` routes below —
the shortcut only fills in the id for you. The response still carries
`conversationId`, so you can see where it landed.

```bash
# Send (token from Settings -> Bots / API, kept in your secret store)
curl -X POST https://voidchat.bholu12.workers.dev/api/v1/messages \
  -H "Authorization: Bearer $VOIDCHAT_BOT_TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"text":"Report ready ✅"}'

# Read the newest messages / poll for new ones
curl "https://voidchat.bholu12.workers.dev/api/v1/messages?limit=20" \
  -H "Authorization: Bearer $VOIDCHAT_BOT_TOKEN"
```

If the bot is approved for **several** chats, the shortcut refuses to
guess: `409 multiple_approved_conversations`, with a `conversations`
list (`id` + `kind` + `name`, personal chats named `@peer`) so the
agent can pick the explicit route. If it is approved for **none** yet:
`409 no_approved_conversation` — approve one chat for the bot first
(Settings → Bots / API), then the shortcut just works.

## Security model

- Only the SHA-256 **hash** of a bot token is stored. The plain token is
  returned **once**, at creation and at rotation. Store it in a secret
  manager; it can never be shown again. Lost it? Rotate.
- The webhook signing secret is also shown once (creation, first webhook
  set, or secret rotation). It is stored server-side only so payloads can
  be signed; it never appears in logs or later API responses.
- **Revoke is immediate**: the token hash index is deleted, pending
  webhook deliveries for the bot are dropped, and the next call is `401`.
- Rate limits per bot: **120 requests/minute** overall, **30 sends/minute**
  (text/file/approval), **900 chunk writes/minute** for chunked uploads.
  `429` carries `Retry-After: 60`.
- Every bot action (API calls, scope denials, webhook delivered/failed,
  create/rotate/revoke/update) is written to the bot's **audit log**
  (newest 200 kept). Audit entries never contain token values or message
  bodies.
- At most **10 active bots** per account, **50 approved conversations**
  per bot.
- The same content rules as the app apply: text **2,000 characters max**;
  files **3 MB max inline**, or **video 50 MB / other 25 MB** via the
  chunked upload below (cloud chats only), always with the same
  extension + MIME + signature checks and account quota.

## Managing bots (owner session)

In the app: **Settings → Bots / API** — create a bot for the chats you
pick, copy the token once, edit chats/events/webhook, rotate, revoke
and read the audit log, no console needed. Help & About links here.

These endpoints use your normal login (session cookie or
`Authorization: Bearer <session token>`). Conversation ids you approve
are verified against your own access at create/update time — you cannot
approve a conversation you are not a member of.

**Re-auth:** creating, rotating or revoking a bot on a session older
than 24 hours requires your password once — send `"password"` in the
JSON body. Without it the call returns `401` with
`Re-auth required: enter your password to continue` and nothing changes.

### Create a bot

```http
POST /api/bots
Content-Type: application/json

{
  "name": "Manager agent",
  "conversations": ["P0123456789A", "G0123456789B"],
  "webhookUrl": "https://hooks.example.com/voidchat",
  "events": ["message.created", "approval.decided"]
}
```

`webhookUrl` and `events` are optional (`events: null`/omitted = all).
Webhook URLs must be `https`, without credentials, and not a
private/loopback host.

```json
201
{
  "bot": {
    "id": "bot_…", "name": "Manager agent", "owner": "alice",
    "tokenPrefix": "vcbot_…", "conversations": ["P0123456789A", "G0123456789B"],
    "webhookUrl": "https://hooks.example.com/voidchat",
    "webhookConfigured": true, "events": ["message.created", "approval.decided"],
    "createdAt": 1766500000000, "revokedAt": null
  },
  "token": "vcbot_…",
  "webhookSecret": "vcwhsec_…"
}
```

`token` and `webhookSecret` appear **only in this response**.

### List / get / update / rotate / revoke / audit

```http
GET  /api/bots                      -> { "bots": [ … ] }   (never any secret)
GET  /api/bots/{id}                 -> { "bot": { … } }
POST /api/bots/{id}/update          { "name"?, "conversations"?, "events"?,
                                      "webhookUrl"? (null clears it),
                                      "rotateWebhookSecret"?: true }
                                    -> { "bot": …, "webhookSecret"? }  (secret only when newly issued)
POST /api/bots/{id}/rotate          -> { "bot": …, "token": "vcbot_…" }  (old token dies now)
POST /api/bots/{id}/revoke          -> { "bot": … }                     (token dies now)
GET  /api/bots/{id}/audit?limit=100 -> { "audit": [ { "at", "action",
                                      "conversationId"?, "status", "detail"? } ] }
```

Another account's bot reads as `404` (no existence leak).

## Bot API (`/api/v1`)

Authenticate every call with the bot token:

```http
Authorization: Bearer vcbot_…
```

Errors are `{ "error": { "code": "…", "message": "…" } }` — see the
error table below.

### List approved conversations

```http
GET /api/v1/conversations
-> { "conversations": [
     { "id": "P0123456789A", "kind": "personal", "name": "@bob" },
     { "id": "G0123456789B", "kind": "group", "name": "Team" },
     { "id": "S0123456789C", "kind": "saved", "name": "Saved Messages" } ] }
```

### Read messages

```http
GET /api/v1/conversations/{id}/messages?limit=50
GET /api/v1/conversations/{id}/messages?after={messageId}&limit=50
GET /api/v1/conversations/{id}/messages?before={messageId}&limit=50
```

Without a cursor you get the newest page. `after` (alias `cursor`) pages
forward from a message id — the polling pattern for agents. `before`
pages backward. `limit` is 1–200, default 50. Response:

```json
{
  "conversationId": "P0123456789A",
  "messages": [
    {
      "id": "msg-…", "conversationId": "P0123456789A", "type": "text",
      "sender": "bob", "text": "Report ready", "timestamp": 1766500000000,
      "edited": false, "deleted": false, "forwardedFrom": null,
      "replyTo": null, "attachment": null,
      "state": "received", "deliveredBy": null, "readBy": null
    }
  ],
  "hasMore": true, "nextCursor": "msg-…"
}
```

`type` is one of `text`, `file`, `voice`, `approval` (with `approvalId`),
`poll`, `encrypted`. Deleted messages keep their id with
`deleted: true, text: null`. For messages the **owner sent**, `state` is
the tick state (`sent` / `delivered` / `read`) and `deliveredBy` /
`readBy` map username → timestamp. For other people's messages receipts
are sender-only (same rule as the app), so `state: "received"` and the
maps are `null`.

### Send a text message

Sends **require** an `Idempotency-Key` header (8–200 chars, unique per
logical send, e.g. a UUID). Replaying the same key with the same body
returns the original response with `Idempotent-Replay: true` and posts
nothing new — the stored message id is derived from the key, so even a
crash mid-send cannot double-post. Same key with a different body is
`422 idempotency_key_reuse`; a concurrent in-flight send is
`409 idempotency_in_progress` (retry shortly). Keys are remembered for
7 days.

```http
POST /api/v1/conversations/{id}/messages
Idempotency-Key: 9b1d…-uuid
{ "text": "Build green ✅", "replyToId": "msg-…" }

201 { "message": { "id": "bot-…", "conversationId": "…", "sender": "alice",
                   "text": "Build green ✅", "timestamp": 1766500000000,
                   "attachment": null, "state": "sent", "duplicate": false } }
```

Text over 2,000 characters is `413 message_too_long` — send long reports
as a `.md` file instead (below), exactly like the app.

### Send a file (inline, up to 3 MB)

Same rules as the app: 3 MB max inline, extension + declared MIME + file
signature must agree (a renamed executable is rejected with the reason).
For anything bigger use the chunked upload below — same limits as the
app: **video 50 MB, other files 25 MB** in cloud chats.

```http
POST /api/v1/conversations/{id}/files
Idempotency-Key: 9b1d…-uuid
{
  "name": "report.md", "type": "text/markdown", "size": 1234,
  "dataBase64": "IyBSZXBvcnQK…",
  "caption": "Full report attached"
}
```

`dataUrl` (`data:<mime>;base64,…`) is accepted instead of
`dataBase64` + `type`. `caption` is optional, 2,000 chars max.
Response is the same `201 { "message": { …, "attachment":
{ "name", "size", "type" } } }` shape.

### Send a big file (chunked/resumable upload)

Cloud chats only (personal, group, channel, Saved): **video 50 MB,
other files 25 MB**. Encrypted code rooms refuse chunked upload and
keep the 3 MB inline limit so files stay end-to-end encrypted. Scope,
membership and can-post are checked at **every** step, the file type
is verified by extension + MIME + signature (at init on the real
first bytes, again on the stored first chunk at complete), and the
owner account quota (1 GB total, 500 MB/day) is reserved at init.
Open uploads expire after 24 h; a completed upload must be sent
within 24 h. See docs/UPLOADS.md for the storage model.

```http
POST /api/v1/conversations/{id}/uploads
{ "uploadId": "my-upload-0001",          // optional; reuse it to resume
  "name": "film.mp4", "size": 52428800, "type": "video/mp4",
  "headBase64": "<base64 of the first bytes, up to ~4 KB>",
  "poster": "data:image/jpeg;base64,…",  // optional thumbnail
  "durationSec": 612 }                   // optional
-> 200 { "ok": true, "uploadId": "my-upload-0001", "chunkSize": 1048576,
         "chunks": 50, "received": [false, …], "receivedBytes": 0,
         "state": "open" }               // resume adds "resumed": true
```

Repeating init with the same `uploadId` (same name/size) is the
resume call: `received` says which chunks the server already holds,
so only the missing ones travel again. Over-limit is
`413 file_too_large` naming the real size and limit; a renamed
executable is `400` at init, before the file travels.

```http
POST /api/v1/conversations/{id}/uploads/{uploadId}/chunks/{index}
Content-Type: application/octet-stream
X-Chunk-Sha256: <hex sha256 of this chunk>   // optional, verified
<raw chunk bytes: exactly chunkSize, last chunk may be short>
-> 200 { "ok": true, "index": 0, "receivedBytes": 1048576,
         "receivedCount": 1, "chunks": 50 }

GET  /api/v1/conversations/{id}/uploads/{uploadId}
-> 200 { "ok": true, "state": "open", "chunks": 50,
         "received": [true, …], "receivedBytes": …, "size": … }

POST /api/v1/conversations/{id}/uploads/{uploadId}/complete
{ "sha256": "<manifest hash, optional>" }
-> 200 { "ok": true, "uploadId": "…", "sha256": "…",
         "attachment": { "name": "film.mp4", "size": …, "type": "video/mp4" } }
   // incomplete: 409 upload_conflict with "missing": [indexes]

POST /api/v1/conversations/{id}/uploads/{uploadId}/abort   {}
-> 200 { "ok": true }   // chunks deleted, quota released
```

The manifest hash is sha256 over the concatenated per-chunk sha256
hex strings, in order. Then send the completed upload as a message —
the usual idempotent file send, naming the upload instead of bytes:

```http
POST /api/v1/conversations/{id}/files
Idempotency-Key: 9b1d…-uuid
{ "uploadId": "my-upload-0001", "caption": "Badi film" }
-> 201 { "message": { …, "attachment": { "name": "film.mp4", "size": … } } }
```

The upload is consumed exactly once: replaying the same
Idempotency-Key returns the original response, and a fresh key with
the same `uploadId` is `404 upload_not_found`. Successful chunk
writes are not audit-logged one by one (50 chunks would evict the
audit trail); init/complete/abort/send and chunk failures are.

### Mark delivered / read

```http
POST /api/v1/conversations/{id}/delivered   { "messageId": "msg-…" }
POST /api/v1/conversations/{id}/read        { "messageId": "msg-…" }
-> { "ok": true, "conversationId": "…", "messageId": "msg-…",
     "kind": "read", "updated": 3 }
```

Cursor semantics like the app: naming the newest message covers older
ones too. Read implies delivered. Read-receipt privacy is reciprocal —
if the owner or the sender has read receipts off, only delivered is
recorded.

### Delivery / read state of one message

```http
GET /api/v1/conversations/{id}/messages/{messageId}/state
-> { "conversationId": "…", "messageId": "bot-…", "sender": "alice",
     "state": "read",
     "deliveredBy": { "bob": 1766500001000 },
     "readBy": { "bob": 1766500002000 } }
```

### Approval cards

```http
POST /api/v1/conversations/{id}/approvals
Idempotency-Key: 9b1d…-uuid
{ "title": "Deploy v2?", "detail": "Tests green", "link": "https://…" }
201 { "approval": { "id": "appr-…", "title": "Deploy v2?", "detail": "…",
                    "link": "…", "createdBy": "alice",
                    "createdAt": 1766500000000, "decision": null, "version": 0 },
      "conversationId": "…" }

GET /api/v1/conversations/{id}/approvals            -> { "approvals": [ … ] }
GET /api/v1/conversations/{id}/approvals/{approvalId}
-> { "approval": { …, "decision": { "action": "approve", "by": "bob",
                    "at": 1766500003000, "note": "" } }, "conversationId": "…" }
```

The card appears in chat like any approval card: someone other than the
creator taps Approve / Reject / Request changes, first decision is
final. Poll the GET (or use the `approval.decided` webhook) for the
decision state.

## Webhooks

If a bot has a `webhookUrl`, events from its approved conversations are
POSTed there, normally within seconds. Delivery is retried with backoff
(5s, 30s, 2m, 10m, 1h — 6 attempts total) on any non-2xx or network
error, then dropped and audit-logged as `webhook.failed`. Redirects are
not followed. Respond `2xx` quickly; do slow work after responding.

Event types: `message.created`, `message.edited`, `message.deleted`,
`message.delivered`, `message.read`, `approval.created`,
`approval.decided`.

```http
POST /your/endpoint
Content-Type: application/json
User-Agent: VoidChat-Webhook/1.2.62
X-VoidChat-Event-Id: evt_…
X-VoidChat-Event-Type: message.created
X-VoidChat-Timestamp: 1766500000
X-VoidChat-Signature: sha256=<hex>

{
  "id": "evt_…",
  "type": "message.created",
  "createdAt": 1766500000000,
  "conversationId": "P0123456789A",
  "data": { "message": { "id": "msg-…", "sender": "bob",
                         "text": "Report ready", "timestamp": 1766500000000,
                         "attachment": null } }
}
```

Payload `data` by type:

| Type | `data` |
| --- | --- |
| `message.created` | `{ message: { id, sender, text, timestamp, attachment, … } }` |
| `message.edited` | `{ messageId, sender, text }` |
| `message.deleted` | `{ messageId, sender }` |
| `message.delivered` / `message.read` | `{ actor, updates: [{ messageId, delivered, read }] }` |
| `approval.created` | `{ approval, messageId }` |
| `approval.decided` | `{ approval }` (decision included) |

Notes:

- The **event id is stable across retries** — dedupe on it.
- Events include messages the owner sent (from the app or this bot);
  filter on `data.message.sender` if you only want other people.
- Membership is re-checked at event time for groups/channels: once the
  owner leaves or is removed, that conversation's events stop.
- Attachment bytes are never in the payload, only name/size/type.

### Verifying the signature (required)

Signature = HMAC-SHA256 hex of `"<timestamp>.<raw body>"` with your
webhook secret. Verify against the **raw** body, compare in constant
time, and reject stale timestamps (5 minutes) to stop replays:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, timestampHeader, rawBody, signatureHeader) {
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const expected = createHmac('sha256', secret)
    .update(`${ts}.${rawBody}`).digest('hex');
  const given = signatureHeader.replace(/^sha256=/, '');
  return given.length === expected.length &&
    timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
```

A payload whose signature does not verify must be rejected (respond
non-2xx or just drop it) — never act on it.

## Error codes

Bot API (`/api/v1`) errors: `{ "error": { "code", "message" } }`.
Management errors use the same shape from the worker gate; validation
errors from the account service are `{ "error": "message" }`.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_json` / `invalid_request` / `invalid_conversation` | Malformed body or id |
| 400 | `idempotency_key_required` | Send without a valid `Idempotency-Key` |
| 401 | `unauthorized` | Missing/invalid/revoked bot token, or no login (management) |
| 403 | `conversation_not_approved` | Conversation is outside this bot's approved scope |
| 403 | `not_a_member` | Owner is no longer a member of that conversation |
| 403 | `cannot_post` | Only admins/the channel owner can post here |
| 403 | `chat_unavailable` | Personal chat is blocked (either direction) |
| 403 | `conversation_not_accessible` | Management: you cannot approve a conversation you cannot access |
| 404 | `not_found` / `conversation_not_found` / `message_not_found` / `approval_not_found` / `unknown_cursor` / `upload_not_found` | Named thing does not exist (in that conversation) |
| 405 | `method_not_allowed` | Wrong HTTP method for the endpoint |
| 409 | `no_approved_conversation` | Shortcut route (`/api/v1/messages`, `/api/v1/approvals`) but the bot has no approved chat yet — approve one first |
| 409 | `multiple_approved_conversations` | Shortcut route but the bot has several approved chats; response lists them (`id` + `name`) — use `/api/v1/conversations/{id}/...` |
| 409 | `idempotency_in_progress` | Same key is mid-send; retry shortly |
| 409 | `upload_conflict` | Upload incomplete (see `missing`), already sent, or id reused for another file |
| 413 | `message_too_long` | Text/caption over 2,000 characters |
| 413 | `file_too_large` | File over its limit (video 50 MB / other 25 MB chunked, 3 MB inline); message names real size + limit |
| 413 | `body_too_large` | Request body over the cap (file sends: 6 MB incl. base64) |
| 422 | `idempotency_key_reuse` | Same key, different body |
| 429 | `rate_limited` | Per-bot budget exhausted; see `Retry-After` |
| 503 | `unavailable` | Transient server problem; safe to retry (same Idempotency-Key) |

File validation failures are `400`/`413` with the specific reason in
`message` (unsupported type, type mismatch, signature check, over the limit).

## Connect to Muse (OAuth 2.0)

Copy-paste is gone: VoidChat is an OAuth 2.0 provider, so a client
(Muse's custom connector) can receive a scoped bot token directly
into its secure vault. The token issued is the ordinary `vcbot_…`
token above — same scope rules, same Settings → Bots / API
list/rotate/revoke/audit, revoke kills it immediately. There is no
refresh token: the bot token is long-lived until revoked/rotated.

Endpoints (issuer `https://voidchat.bholu12.workers.dev`):

| Step | Endpoint |
| --- | --- |
| Discovery | `GET /.well-known/oauth-authorization-server` |
| Dynamic client registration (RFC 7591) | `POST /oauth/register` |
| Authorize (consent page) | `GET /oauth/authorize` |
| Token | `POST /oauth/token` |

Rules, all enforced server-side:

- `response_type=code`, **PKCE `S256` mandatory** for every client,
  **`state` mandatory** and echoed back unchanged.
- `redirect_uri` must **exactly match** a URI registered for that
  client (the allowlist — no prefix/wildcard). Registration accepts
  https URIs only (http only for `localhost` dev), no fragment, no
  credentials in the URI, max 5 URIs per client.
- Consent requires a VoidChat login. The owner sees the client name
  and the redirect host, names the bot, and ticks which chats the
  bot may touch (only chats the owner is in right now; approving a
  chat the owner cannot access is refused). Deny redirects back
  with `error=access_denied` and the same `state`.
- The authorization code is hash-stored, **one-time** (consumed on
  the first exchange attempt, success or failure) and expires in
  **5 minutes**. It is bound to owner + client + redirect_uri +
  PKCE challenge + the approved conversations.
- Token exchange: `grant_type=authorization_code`, `code`,
  `client_id`, `redirect_uri` (must match), `code_verifier`.
  Confidential clients (`client_secret_post` / `client_secret_basic`
  at registration) must also present the secret; public clients
  (`none`) rely on PKCE. Response:
  `{ access_token: "vcbot_…", token_type: "Bearer", scope: "voidchat.bot", bot_id, owner }`.
- Only scope `voidchat.bot` exists. Secrets (client secret, code,
  bot token) are hash-stored and never logged; the bot audit log
  records `oauth.connected` with the client id, no secret material.

Muse custom-connector parameters:

- `provider`: `voidchat`
- `api_hosts`: `["voidchat.bholu12.workers.dev"]`
- `auth_scheme`: `oauth2_code`
- `issuer_domain`: `voidchat.bholu12.workers.dev`
- `authorization_url`: `https://voidchat.bholu12.workers.dev/oauth/authorize`
- `token_url`: `https://voidchat.bholu12.workers.dev/oauth/token`
- `registration_url`: `https://voidchat.bholu12.workers.dev/oauth/register`
- `token_endpoint_auth_method`: `none` (public client + PKCE), or
  register as `client_secret_post` if Muse prefers a secret
- `scopes`: `voidchat.bot`

**Confirm karna hai (Muse ki taraf se):** Muse connector ka exact
redirect URI abhi confirm nahi hai — andaza nahi lagaya gaya.
Dynamic registration isiliye diya hai: Muse apna asal redirect URI
register karega aur wahi exact-match allowlist ban jayega. Agar Muse
dynamic registration use nahi karta, to uska pakka redirect URI
milte hi ek client pehle se register karke `client_id` dena hoga —
tab tak ye hissa confirm karna hai.

## Changelog

- **1.2.90** — Modal width fix: Settings and every other
  dialog panel was stretching full-width on desktop because a
  shared CSS rule overrode each panel's own max-width. Panels
  are back to their intended width (Settings 380px). No API
  contract change.

- **1.2.89** — Test-button uncertain lock: when the dialog's
  test send stays unconfirmed even after the same-key replay,
  the button disables itself (a fresh click would mint a new
  `Idempotency-Key` and could duplicate the test message).
  Definite refusals keep their server code in the client error
  and stay retryable. No API contract change.

- **1.2.88** — Test-button lost-response fix: if the test send
  lands but its response is lost (network drop / timeout / 5xx),
  the dialog replays the SAME `Idempotency-Key` once to fetch the
  real message id/chat/tick back — idempotency means no duplicate
  — instead of a false "Network error". Still unconfirmed, it
  says plainly the message may already have gone and to look in
  the chat. No API contract change; this is the recommended
  pattern for any send whose response is lost.

- **1.2.87** — The one-time token dialog's test button now uses
  the one-chat shortcut: "Personal chat me test bhejo (bina ID)"
  posts to `POST /api/v1/messages` with only the bot token
  (`credentials: 'omit'`, `Idempotency-Key`), then shows the chat
  it landed in, the message id and the tick state. Several
  approved chats → the `409 multiple_approved_conversations`
  refusal is shown in plain words in the dialog; no approved
  chat → `409 no_approved_conversation` likewise. The explicit
  `/conversations/{id}/messages` route is unchanged for
  multi-chat bots.

- **1.2.86** — One-chat shortcut: `GET/POST /api/v1/messages` and
  `GET/POST /api/v1/approvals` resolve to the bot's only approved
  conversation, so a personal-chat agent never has to find a
  conversation id first. Several approved chats → `409
  multiple_approved_conversations` with the id + name list; none →
  `409 no_approved_conversation`. Personal chats in the
  conversations list now carry the peer's `@username` as `name`.
  Explicit `/conversations/{id}/...` routes unchanged.

- **1.2.85** — OAuth consent hardening: cross-site approve posts
  refused (Origin/Sec-Fetch-Site guard), sessions older than a day
  must re-prove the password on the consent page before a bot token
  can be minted, consent submits rate-limited, and a full client
  registry evicts its oldest entries instead of blocking connects
  forever. Expired authorization codes are pruned on create.

- **1.2.84** — "Connect to Muse" OAuth 2.0 provider: discovery,
  dynamic client registration, consent page (login + chat picker +
  Approve/Deny), one-time 5-minute code, PKCE S256 + state
  mandatory, exact-match redirect allowlist, token exchange returns
  the ordinary scoped `vcbot_` token. No copy-paste into a vault.

- **1.2.83** — The one-time token dialog in Settings → Bots / API
  gained an "API test message bhejo" button: while the token is
  still on screen it sends one real message through
  `POST /api/v1/conversations/{id}/messages` (bot token only, with
  an `Idempotency-Key`) to the first approved chat and shows the
  message id + tick state. No API change.

- **1.2.82** — Bots / API management UI in Settings (create with chat
  picker + event checkboxes, one-time token modal with save
  confirmation, edit/rotate/revoke/audit, limits shown), stable
  Developer / API docs link in Help & About, and password re-auth for
  create/rotate/revoke on sessions older than 24 hours.

- **1.2.81** — Chunked/resumable big-file uploads for bots:
  `POST …/uploads`, `…/uploads/{id}/chunks/{index}` (binary 1 MiB,
  `X-Chunk-Sha256`), status/complete/abort, then `POST …/files`
  with `{ uploadId, caption }`. Same limits as the app (video
  50 MB / other 25 MB cloud chats, encrypted rooms stay 3 MB
  inline), same type/signature/quota checks, scope gated at every
  step, 900 chunk writes/minute. The 3 MB inline path is unchanged.

- **1.2.63** — No bot API change: bot file sends stay inline at
  3 MB. Big files (video 50 MB / other 25 MB, chunked resumable
  upload) are a cloud-chat app feature; see docs/UPLOADS.md.

- **1.2.62** — Bot/agent API released: scoped bot tokens
  (create/list/update/rotate/revoke/audit), `/api/v1` REST (conversations,
  messages with cursor/after, text + file sends, mark delivered/read,
  delivery/read state, approval cards + decision state), idempotency
  keys on sends, HMAC-signed webhooks with stable event ids and backoff
  retries, per-bot rate limits and audit log.
