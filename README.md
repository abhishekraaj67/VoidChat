<div align="center">

```
██╗   ██╗ ██████╗ ██╗██████╗  ██████╗██╗  ██╗ █████╗ ████████╗
██║   ██║██╔═══██╗██║██╔══██╗██╔════╝██║  ██║██╔══██╗╚══██╔══╝
██║   ██║██║   ██║██║██║  ██║██║     ███████║███████║   ██║   
╚██╗ ██╔╝██║   ██║██║██║  ██║██║     ██╔══██║██╔══██║   ██║   
 ╚████╔╝ ╚██████╔╝██║██████╔╝╚██████╗██║  ██║██║  ██║   ██║   
  ╚═══╝   ╚═════╝ ╚═╝╚═════╝  ╚═════╝╚═╝  ╚═╝╚═╝  ╚═╝   ╚═╝   
```

### **VoidChat v1.0.0**
### **EPHEMERAL • ZERO-KNOWLEDGE • CLIENT-SIDE ENCRYPTED CHAT**

[![Live Deployment](https://img.shields.io/badge/Live-voidchat.bholu12.workers.dev-38BDF8?style=for-the-badge&logo=cloudflare&logoColor=white)](https://voidchat.bholu12.workers.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React 19](https://img.shields.io/badge/React-19.0-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS-v4.0-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white)](https://tailwindcss.com/)
[![Web Crypto API](https://img.shields.io/badge/Cryptography-AES--256--GCM%20%7C%20ECDH%20P--256-emerald?style=for-the-badge&logo=shield&logoColor=white)](https://w3c.github.io/webcrypto/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers_%26_Durable_Objects-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](LICENSE)

---

**VoidChat** is a minimalist, privacy-focused real-time messaging application with client-side end-to-end encryption. Built on the browser's native **W3C Web Crypto API**, **Cloudflare Workers**, and **Durable Objects**.

> *"Private conversations. Ephemeral rooms. Client-side encryption. Nothing unnecessary."*

[🌐 **Launch VoidChat**](https://voidchat.bholu12.workers.dev)

</div>

---

## ⚡ Key Highlights & Features

| Feature | Description | Cryptographic / Technical Mechanism |
| :--- | :--- | :--- |
| **✅ Delivery States** | Real-time state transitions (`sending` → `sent` → `delivered` → `read`) with retry support. | Zero-knowledge client-to-client encrypted delivery and read receipt frames. |
| **🟢 Presence & Last Seen** | Real-time peer online indicator and last-seen status. | Ephemeral WebSocket lifecycle presence. |
| **💬 Quoted Replies** | Reply context banner in composer with click-to-scroll and highlight. | Encrypted inside payload envelope with parent ID and snippet. |
| **👁️ 1× View-Once Media** | Ephemeral photo viewer that self-destructs upon close, revokes memory blobs, and sends view ACK. | Client-side memory blob; zero disk caching; recipient ACK locks card. |
| **🔥 Reactions & Polls** | Quick reaction bar (`❤️`, `👍`, `😂`, `😮`, `😢`, `🔥`) and live interactive polls (`PollCard`). | Transmitted via authenticated encrypted envelopes. |
| **🎙️ Voice Notes & Calls** | In-chat voice note recording/playback (`VoiceNotePlayer`) and encrypted voice call modal (`VoiceCallModal`). | Client-side media capture & WebSocket signaling. |
| **✏️ Message Editing & Deletion** | In-place text editing with `(edited)` tags, **"Delete for me"**, and **"Delete for everyone"**. | Encrypted edit/deletion frames; author-only validation. |
| **📌 Pinned Messages & Search** | Multi-pin header carousel (`PinnedBar`) and local in-memory search (`Ctrl+K`/`Ctrl+F`). | Operates solely on already-decrypted timeline in browser memory. |
| **⏱️ Disappearing Messages** | Configurable self-destruct timers with automated client-side pruning. | Timestamp-based pruning on client and ephemeral room lifecycle. |
| **🛡️ Privacy & Settings** | Theme/accent customization (`SettingsPanel`), group info (`GroupInfoPanel`), and local participant blocking. | Client-side filtering without leaking block status. |
| **📎 Safe Attachments** | Strict whitelist validation (`JPG`, `PNG`, `WEBP`, `GIF`, `PDF`, `TXT` up to 3MB). | Dangerous MIME types and executables rejected locally and on relay. |
| **🔒 Zero-Knowledge Relay** | WebSocket relay forwards encrypted envelopes without holding private keys. | Server never receives private keys or plaintext. |
| **📱 Mobile & PWA Ready** | Standalone progressive web app & native Android APK build via Capacitor. | Full secure-context Web Crypto API support on mobile browsers and Android. |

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
│   │   │   ├── VoiceCallModal.tsx     # Encrypted voice call UI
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
│   ├── room-do.ts                     # Room Durable Object (zero-knowledge relay)
│   ├── validation.ts                  # Server-side input & payload validation
│   ├── rate-limit.ts                  # Sliding-window rate limiters
│   └── types.ts                       # Worker environment & DO types
├── server/
│   ├── relay.ts                       # Standalone Node WebSocket relay engine
│   └── dev-plugin.ts                  # Vite development WebSocket bridge
├── android/                           # Capacitor Android native project
├── tests/                             # Vitest unit & integration test suite (19 files)
├── wrangler.jsonc                     # Cloudflare Workers & Durable Objects config
└── package.json
```

---

## 🛡️ Honest Threat Model

### Cryptographic Guarantees
* **Content Confidentiality**: Plaintext messages and decrypted attachments exist only in volatile client browser memory.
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
* **Node.js**: v20.0+
* **npm**: v10.0+

### 1. Clone & Install
```bash
git clone https://github.com/abhishekraaj67/VoidChat.git
cd VoidChat
npm install
```

### 2. Run Local Development Server
Starts the Vite dev server with integrated zero-knowledge WebSocket relay:
```bash
npm run dev
```
Open **`http://localhost:3000`** in two browser windows or private tabs to test real-time encrypted messaging.

### 3. Run Automated Tests
```bash
npm run test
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

VoidChat runs on its own Cloudflare Worker — **https://voidchat.bholu12.workers.dev** — with Durable Objects support. This repository's `main` branch is connected to Cloudflare Workers Builds, so every push to `main` automatically builds and deploys to the `voidchat` Worker.

Manual deploy:

```bash
# 1. Login to Cloudflare
npx wrangler login

# 2. Build (API base points at the VoidChat Worker)
VITE_API_BASE_URL=https://voidchat.bholu12.workers.dev npm run build

# 3. Deploy to the voidchat Worker
npx wrangler deploy --name voidchat
```

Configuration is managed via [`wrangler.jsonc`](wrangler.jsonc). Note: the `--name voidchat` flag and `VITE_API_BASE_URL` above are required until the worker name and default API URL inside the repo are renamed from the legacy `nexus` values.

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

## 📜 License

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for more information.

<div align="center">
<sub>Designed and engineered with zero unnecessary clutter. Built for privacy.</sub>
</div>
