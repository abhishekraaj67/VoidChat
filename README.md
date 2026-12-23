<div align="center">

```
██╗   ██╗ ██████╗ ██╗██████╗  ██████╗██╗  ██╗ █████╗ ████████╗
██║   ██║██╔═══██╗██║██╔══██╗██╔════╝██║  ██║██╔══██╗╚══██╔══╝
██║   ██║██║   ██║██║██║  ██║██║     ███████║███████║   ██║   
╚██╗ ██╔╝██║   ██║██║██║  ██║██║     ██╔══██║██╔══██║   ██║   
 ╚████╔╝ ╚██████╔╝██║██████╔╝╚██████╗██║  ██║██║  ██║   ██║   
  ╚═══╝   ╚═════╝ ╚═╝╚═════╝  ╚═════╝╚═╝  ╚═╝╚═╝  ╚═╝   ╚═╝   
```

### **VoidChat v1.2.82**
### **CLOUD CHATS • GROUPS • CHANNELS • ENCRYPTED ROOMS**

[![Live Deployment](https://img.shields.io/badge/Live-voidchat.bholu12.workers.dev-38BDF8?style=for-the-badge&logo=cloudflare&logoColor=white)](https://voidchat.bholu12.workers.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React 19](https://img.shields.io/badge/React-19.0-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS-v4.0-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white)](https://tailwindcss.com/)
[![Web Crypto API](https://img.shields.io/badge/Cryptography-AES--256--GCM%20%7C%20ECDH%20P--256-emerald?style=for-the-badge&logo=shield&logoColor=white)](https://w3c.github.io/webcrypto/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers_%26_Durable_Objects-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](LICENSE)

---

**VoidChat** is a minimalist messaging app: persistent personal chats, groups, channels and Saved Messages stored server-side for members (Telegram-style cloud model — the other person does not need to be online), plus ad-hoc encrypted rooms. Built with **React 19**, **Cloudflare Workers + Durable Objects**, and the browser's native **W3C Web Crypto API** for the encrypted route.

> *"Chats that stay. Rooms that vanish. Nothing unnecessary."*

[🌐 **Launch VoidChat**](https://voidchat.bholu12.workers.dev)

</div>

---

## ⚡ Key Highlights & Features

| Feature | Description | Cryptographic / Technical Mechanism |
| :--- | :--- | :--- |
| **✅ Delivery States** | Real-time state transitions (`sending` → `sent` → `delivered` → `read`) with retry support. | Encrypted client-to-client delivery and read receipt frames. |
| **🟢 Presence & Last Seen** | Real-time peer online indicator and last-seen status. | Ephemeral WebSocket lifecycle presence. |
| **💬 Quoted Replies** | Reply context banner in composer with click-to-scroll and highlight. | Encrypted inside payload envelope with parent ID and snippet. |
| **👁️ 1× View-Once Media** | Encrypted ad-hoc rooms only: ephemeral photo viewer that self-destructs upon close, revokes memory blobs, and sends view ACK. Cloud chats (personal/group/channel/Saved) keep media in history, so no view-once option is offered there and the server rejects view-once posts. | Client-side memory blob; zero disk caching; recipient ACK locks card. |
| **🔥 Reactions & Polls** | Quick reaction bar (`❤️`, `👍`, `😂`, `😮`, `😢`, `🔥`) and live interactive polls (`PollCard`). | Transmitted via authenticated encrypted envelopes. |
| **🎙️ Voice Notes & Calls** | In-chat voice note recording/playback (`VoiceNotePlayer`) and voice call modal (`VoiceCallModal`, WebRTC media). | Client-side media capture & WebSocket signaling. |
| **✏️ Message Editing & Deletion** | In-place text editing with `(edited)` tags, **"Delete for me"**, and **"Delete for everyone"**. | Encrypted edit/deletion frames; author-only validation. |
| **📌 Pinned Messages & Search** | Multi-pin header carousel (`PinnedBar`) and local in-memory search (`Ctrl+K`). | Operates solely on already-decrypted timeline in browser memory. |
| **⏱️ Disappearing Messages** | Configurable self-destruct timers with automated client-side pruning. | Timestamp-based pruning on client and ephemeral room lifecycle. |
| **🛡️ Privacy & Settings** | Theme/accent customization (`SettingsPanel`), group info (`GroupInfoPanel`), and local participant blocking. | Client-side filtering without leaking block status. |
| **📎 Safe Attachments** | Strict whitelist validation (`JPG`, `PNG`, `WEBP`, `GIF`, `PDF`, `TXT` up to 3MB). | Dangerous MIME types and executables rejected locally and on relay. |
| **🔒 Encrypted Relay** | Live messages travel as AES-256-GCM envelopes; the relay never holds private keys. Stored group/channel history is kept server-side for members only and deleted when the room expires — see Privacy Model below. | ECDH P-256 + HKDF + AES-256-GCM, room-bound keys. |
| **📱 Mobile & PWA Ready** | Standalone progressive web app & native Android APK build via Capacitor. | Full secure-context Web Crypto API support on mobile browsers and Android. |
| **🗑️ Delete / Clear / Leave** | Delete chat, clear history (server-side, for everyone where allowed), and leave group with ownership handover — all behind a confirmation dialog. | Membership + admin checks on the server; live broadcast clears every screen. |
| **👤 New Chat & Add Person** | New Chat dialog, Contacts with Add person by username, group member picker, and admin Add member with autocomplete + invite link. | Case-insensitive unique usernames; private groups are invite-only by default. |
| **📌 Persistent Pins & Reactions** | Pins and reactions in stored chats survive reload; pinned list loads older pins without scrolling, tap jumps to the message. | Stored server-side per chat, member-only endpoints. |
| **🚫 Block Gate** | Blocking stops personal-chat post/edit/pin/react/clear and live join/message/typing — not just a local filter. | Enforced on the server for both directions. |
| **🔔 Notifications** | Web/PWA notifications (incl. Android) and tab unread counter; mute is unified across chat list and header. | Service worker notifications; content-free where possible. |
| **🌗 Light & Dark, Minimal UI** | Clean one-line composer, schedule/silent in send options, light mode checked for contrast, no theme flash on load. | Theme initialised before first paint. |

---

## 🔐 Cryptographic Architecture

VoidChat uses standard **W3C Web Crypto API** primitives natively implemented in modern browsers — no custom or proprietary crypto libraries.

```
Participant A (Browser)                                Participant B (Browser)
      │                                                      │
      │ 1. generateKeyPair() (ECDH P-256)                    │ 1. generateKeyPair() (ECDH P-256)
      │ 2. exportPublicKey() (JWK)                           │ 2. exportPublicKey() (JWK)
      │                                                      │
      ├────────── Send Public JWK via Relay ────────────────>│
      │<───────── Send Public JWK via Relay ─────────────────┤
      │                                                      │
      │ 3. deriveSharedSecret(privA, pubB)                   │ 3. deriveSharedSecret(privB, pubA)
      │    HKDF-SHA-256                                      │    HKDF-SHA-256 (Same Context)
      │    Derived Key: 256-bit AES-GCM                      │    Derived Key: 256-bit AES-GCM
      │                                                      │
      │ 4. encryptMessage(AES-GCM, fresh 96-bit IV)          │
      ├────────── Send {ciphertext, iv} relay ──────────────>│
      │                                                      │ 5. decryptMessage(AES-GCM, iv)
      │                                                      │    -> Verified Plaintext
```

1. **Non-Extractable Keys**: ECDH P-256 key pairs are generated with `extractable: false` on private keys via Web Crypto API.
2. **Key Exchange**: Ephemeral ECDH P-256 public keys are exchanged over the WebSocket relay in standard JWK format.
3. **HKDF-SHA256 Derivation**: Both peers derive a 256-bit symmetric session key with explicit domain separation.
4. **Authenticated Encryption (AES-256-GCM + AAD)**: Outgoing packets are encrypted using a fresh 96-bit IV (`crypto.getRandomValues`), with header metadata bound as Additional Authenticated Data (AAD) to prevent cross-room replay and sender spoofing.
5. **Replay & Tamper Protection**: Duplicate message IDs, stale sequence packets, and invalid 128-bit GCM authentication tags are rejected before processing.

---

## 🛡️ Privacy Model (honest version)

- **Live 1-on-1 and group messages** are end-to-end encrypted in the browser
  (ECDH P-256 + HKDF-SHA-256 + AES-256-GCM, keys bound to the room).
  Verify the safety fingerprint with your peer — key exchange itself is
  unauthenticated, so fingerprint verification is what stops a relay MITM.
- **Stored history:** group/channel/Saved/personal chats keep a server-side
  history (last 1000 entries) so members can read back. It is behind login
  + membership checks and is deleted when the room expires after
  inactivity. This means stored history is **not** zero-knowledge.
- **Accounts:** username + PBKDF2-HMAC-SHA256 (100k iterations, Cloudflare Workers cap) password,
  optional TOTP 2FA, 30-day sessions (HttpOnly cookie on web).
- **Persistent chats never expire:** personal, Saved, group and channel chats stay until you delete/clear/leave. Only ad-hoc code rooms expire after 15 minutes of inactivity, including their stored history.
- **Stored text is on the server:** personal/group/channel message text and cloud files are stored server-side so the other person can read later. This is **not zero-knowledge** and we do not claim it is. The encrypted ad-hoc room route is the private route.

## 📁 Repository Structure

```
VoidChat/
├── src/
│   ├── client/
│   │   ├── components/
│   │   │   ├── ChatArea.tsx           # Encrypted timeline, 1× cards, replies, reactions
│   │   │   ├── ConfirmationModal.tsx  # Reusable action confirmation dialog
│   │   │   ├── GroupInfoPanel.tsx     # Room/group info, members & invite drawer
│   │   │   ├── Header.tsx             # Chat header, search toggle, call & info triggers
│   │   │   ├── MessageActionMenu.tsx  # Quick reactions, reply, pin, edit, delete
│   │   │   ├── MessageInput.tsx       # Composer, drafts, reply/edit banners, attachments
│   │   │   ├── PinnedBar.tsx          # Pinned message banner with jump-to-message
│   │   │   ├── PollCard.tsx           # Interactive encrypted poll widget
│   │   │   ├── SearchBar.tsx          # Local search bar with prev/next navigation
│   │   │   ├── SettingsPanel.tsx      # Theme, accent, notifications & session controls
│   │   │   ├── Toast.tsx              # Floating status/error notifications
│   │   │   ├── ViewOnceModal.tsx      # Ephemeral full-screen one-time viewer
│   │   │   ├── VoiceCallModal.tsx     # Voice call UI (WebRTC media, encrypted signaling)
│   │   │   └── VoiceNotePlayer.tsx    # Inline voice note audio player
│   │   └── pages/
│   │       ├── AuthPage.tsx           # Account sign-in / registration
│   │       ├── LandingPage.tsx        # Chat list, sidebar & quick actions
│   │       ├── JoinRoomPage.tsx       # Room code / invite verification
│   │       └── ChatRoomPage.tsx       # Active encrypted chat session coordinator
│   ├── crypto/
│   │   ├── e2e.ts                     # Web Crypto API ECDH, HKDF, AES-256-GCM engine
│   │   └── types.ts                   # Cryptographic schemas
│   ├── hooks/
│   │   ├── useAutoResizeTextarea.ts   # Auto-expanding composer hook
│   │   ├── useCryptoSession.ts        # Local keypair & AES-GCM session state
│   │   ├── useRoomSocket.ts           # WebSocket lifecycle, frame dispatch, reconnect
│   │   └── useTabNotifications.ts     # Tab unread counter & Web Notifications
│   ├── services/
│   │   └── api.ts                     # REST client for auth, rooms & uploads
│   └── types/
│       └── protocol.ts                # Strongly-typed WebSocket protocol schemas
├── worker/
│   ├── index.ts                       # Cloudflare Worker router & asset handler
│   ├── auth-do.ts                     # Auth Durable Object (accounts, sessions, 2FA)
│   ├── room-do.ts                     # Room Durable Object (encrypted relay + member-only history)
│   ├── validation.ts                  # Server-side input & payload validation
│   ├── rate-limit.ts                  # Sliding-window rate limiters
│   └── types.ts                       # Worker environment & DO types
├── server/
│   ├── relay.ts                       # Standalone Node WebSocket relay engine
│   └── dev-plugin.ts                  # Vite development WebSocket bridge
├── android/                           # Capacitor Android native project
├── tests/                             # Vitest unit & integration test suite (69 files, 454 tests)
├── wrangler.jsonc                     # Cloudflare Workers & Durable Objects config
└── package.json
```

---

## 🛡️ Honest Threat Model

### Cryptographic Guarantees
* **Content Confidentiality (live messages)**: Live E2EE messages and decrypted attachments exist only in volatile client browser memory. Stored group/channel history is the exception — it is kept server-side for members (see Privacy Model) and is not zero-knowledge.
* **Integrity & Authenticity**: Tampered ciphertext or mismatched authentication tags are rejected before timeline rendering.
* **Cryptographic Envelope Binding (AAD)**: Protocol version, `roomCode`, `senderId`, and `messageId` are bound via AES-GCM Additional Authenticated Data.
* **Non-Extractable Private Keys**: ECDH private keys are created with `extractable: false`.
* **Zero Server-Side Key Access**: Cloudflare Workers, Durable Objects, and Node relays forward encrypted envelopes without access to private keys.

### Real-World Boundaries
* **Edge Metadata Visibility**: Edge networks and ISPs can observe IP addresses, connection timestamps, and frame sizes. Use Tor or a VPN if network-level anonymity is required.
* **Endpoint Compromise**: Keyloggers, malicious browser extensions, or compromised OS environments bypass transport and client-side crypto protections.
* **View-Once & Disappearing Messages**: Client-side memory controls cannot prevent an untrusted recipient from taking external photos or screen recordings.

---

## 🚀 Quick Start & Local Setup

### Prerequisites
* **Node.js**: v22.0+ (see `.node-version` / `engines`)
* **npm**: v10.0+

### 1. Clone & Install
```bash
git clone https://github.com/abhishekraaj67/VoidChat.git
cd VoidChat
npm install
```

### 2. Run Local Development Server
Starts the Vite dev server with integrated WebSocket relay:
```bash
npm run dev
```
Open **`http://localhost:3000`** in two browser windows or private tabs to test real-time encrypted messaging.

### 3. Run Automated Tests
```bash
npm run test
npm run test:coverage   # coverage report (reported, not gated yet)
```

### 3b. Browser Smoke Test (Playwright, optional)
```bash
npm i -D @playwright/test   # one-time, not a default dependency
npx playwright install chromium
npm run build && npm run preview   # terminal 1
npm run e2e                        # terminal 2
```

### 4. Type Check
```bash
npm run lint
```

### 5. Build for Production
```bash
npm run build
```

---

## ☁️ Cloudflare Deployment

VoidChat runs on its own Cloudflare Worker — **https://voidchat.bholu12.workers.dev** — with Durable Objects support. **Deploy is automatic**: Cloudflare Workers Builds is connected to this repository; pushing to `main` builds and deploys to production.

Manual deploy:

```bash
# 1. Login to Cloudflare
npx wrangler login

# 2. Build (API base points at the VoidChat Worker)
VITE_API_BASE_URL=https://voidchat.bholu12.workers.dev npm run build

# 3. Deploy to the voidchat Worker
npx wrangler deploy --name voidchat
```

Configuration is managed via [`wrangler.jsonc`](wrangler.jsonc) (worker name is already `voidchat`; `VITE_API_BASE_URL` is only needed for Capacitor/native or split-origin builds — same-origin web builds use relative API paths).

---

## 📱 Android APK Build (Capacitor)

VoidChat includes a configured native Android project using Capacitor:

```powershell
# Build web bundle and sync to Android
npm run build
npx cap sync android

# Compile debug APK
./build-apk.ps1
```

---

## 🤖 Bot / Agent API

Scoped bot tokens (approved conversations only), a REST API for messages/files/approval cards, and HMAC-signed webhooks with retries — see [`docs/API.md`](docs/API.md).

---

## 🙏 Design Credit

Interaction patterns (delete/clear/leave flows, composer, context menus, settings structure) were studied from the open-source **Telegram Desktop** changelog and repository. No Telegram code was copied — VoidChat's implementation is its own, under the MIT license below.

## 📜 License

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for more information.

<div align="center">
<sub>Designed and engineered with zero unnecessary clutter. Built for privacy.</sub>
</div>
