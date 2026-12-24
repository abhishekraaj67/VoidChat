import React, { useEffect } from 'react';
import { ArrowLeft, Sparkles, CircleHelp, ShieldCheck, History, BookOpen, ChevronRight, Bot } from 'lucide-react';
import { APP_VERSION } from '../../version.ts';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';

/**
 * Help & About: Features / FAQ / Privacy Policy / Update Log / Guide.
 * Content rule (Abhishek, 2026-12-17): only what is actually live is
 * listed as a feature; limitations are stated plainly in FAQ/Privacy.
 * No zero-knowledge claim for cloud chats — see the Privacy section.
 * Update Log: add a dated entry at the top on every version bump.
 */
export type InfoSection = 'menu' | 'features' | 'faq' | 'privacy' | 'updates' | 'guide';

const TITLES: Record<InfoSection, string> = {
  menu: 'Help & About',
  features: 'Features',
  faq: 'FAQ',
  privacy: 'Privacy Policy',
  updates: 'Update Log',
  guide: 'Guide',
};

const FEATURES: { title: string; items: string[] }[] = [
  {
    title: 'Chats that wait for no one',
    items: [
      'Personal, group, channel, and Saved Messages work like cloud chats: send a message anytime and it is stored on the server until the recipient comes online.',
      'Files, photos, and voice notes also sync via cloud storage — available when recipients reconnect, in Saved Messages, and after reload.',
      'Older history loads page-by-page via "Load older"; search covers currently loaded messages (noted clearly in chat).',
      'WhatsApp-style ticks: clock = sending/queued offline, single tick = on the server, double tick = delivered to every other member, blue double tick = read by everyone. Long-press a message and open Message info for delivered/read times per person.',
    ],
  },
  {
    title: 'Groups, your rules',
    items: [
      'Private invite-only groups: only invited users can join, and non-members cannot read chat history. Public discoverable groups are optional.',
      'Invite link reset: admins can revoke the old link and issue a new one — removed or banned users cannot rejoin with an old link.',
      'Group polls: vote, live results, and clear error feedback if a vote fails instead of silent drops.',
      'Scheduled messages: pick a delay and the server sends at that time, even if you close the app (cloud chats; encrypted code rooms send while the chat is open).',
    ],
  },
  {
    title: 'Account security',
    items: [
      'Password changes automatically sign out other sessions; 2FA issues 10 single-use recovery codes shown once.',
      '"Terminate all other sessions" signs out lost or unattended devices immediately.',
      'Safety numbers: compare session keys in Chat Info to verify peers; a warning banner alerts if a key changes.',
      'Login protection: repeated wrong passwords temporarily lock further attempts.',
    ],
  },
  {
    title: 'Designed for every screen',
    items: [
      'Long-press messages or chat rows on touch devices (or use keyboard triggers) for quick actions like reply, pin, archive, mute, and forward.',
      'Predictable Back navigation: closes open panels and dialogs first, then returns from chat to the chat list.',
      'Dark and Light themes across all views, with emoji status synced to your profile.',
    ],
  },
];

const FAQ: { q: string; a: string }[] = [
  { q: 'Will messages deliver if the recipient is offline?', a: 'Yes. Personal, group, channel, and Saved Messages store messages, files, photos, and voice notes on the server so they are waiting when the recipient returns.' },
  { q: 'What is the maximum file size?', a: 'In cloud chats (personal, group, channel, Saved) video can be up to 50 MB and other files up to 25 MB, uploaded in resumable chunks with progress. Encrypted code rooms keep a 3 MB limit so files stay end-to-end encrypted. Each account can store 1 GB of files and upload 500 MB per day.' },
  { q: 'Can a bot or agent use VoidChat?', a: 'Yes — the owner of an account can create a scoped bot token for approved conversations only (REST API + signed webhooks for new/edited/deleted messages, delivery/read receipts and approval decisions). The token is shown once, only its hash is stored, and revoking it stops it immediately. Create and manage bots in Settings, Bots / API — pick the chats, copy the token once. Full reference: Developer / API docs below.' },
  { q: 'How do I send a long report?', a: 'Messages are up to 2,000 characters. Paste anything longer and tap "Send as .md file" above the message box \u2014 the full text goes as a Markdown file (exact copy, nothing cut) with a short summary caption you can edit first. It previews in chat and downloads as a .md file.' },
  { q: 'What do the ticks mean?', a: 'Clock: still sending, or queued because you are offline — it sends automatically when the connection returns, never twice. Single tick: stored on the server. Double tick: delivered to every other member\'s app. Blue double tick: read by every other member. In groups, Message info (long-press the message) shows who has delivered/read and when. Saved Messages only ever shows a single tick.' },
  { q: 'Can I turn off read receipts?', a: 'Yes — Settings, Privacy and Security, Read receipts. Like WhatsApp it works both ways: with it off, others do not see blue ticks when you read, and you do not see blue ticks on your own messages. Delivered (grey double) ticks still work.' },
  { q: 'What is the difference between private and public groups?', a: 'Private groups require an invite link to join and keep history restricted to members. Public groups appear in search Discovery and allow anyone to join. New groups are private by default — uncheck Private during creation to make a group public.' },
  { q: 'What if an invite link leaks to the wrong person?', a: 'Admins can press "Reset link" in Group Info — the previous invite link stops working immediately.' },
  { q: 'What if I forget my password?', a: 'Email-based password reset is not supported right now. While logged in, you can change your password in Settings. If 2FA is enabled, you can recover access using an unused single-use recovery code.' },
  { q: 'Do scheduled messages send if I close the tab?', a: 'In cloud chats (personal, group, channel, Saved) yes — the server holds the message and sends it at the chosen time, and you can cancel it from the list above the message box. In encrypted code rooms the queue stays on your device and sends while that chat is open.' },
  { q: 'What is a safety number?', a: 'Live encrypted sessions generate a session safety number. Comparing it with your peer over a trusted channel confirms there is no interception; VoidChat alerts you if a key changes.' },
  { q: 'How does search work?', a: 'In cloud chats, search covers the full stored history and file names on the server — select a result to jump to it. Spoiler content never matches or appears in previews. In encrypted code rooms, search stays on your device over loaded messages only; load older pages to widen it.' },
];

const PRIVACY: string[] = [
  'Cloud chats (personal, group, channel, Saved Messages): text, files, photos, and voice notes are stored on the server so offline recipients receive them — the Telegram cloud model. Consequently, these chats are not zero-knowledge; server operators can access stored cloud data. History stays restricted to authenticated chat members.',
  'View once (1×) exists only in encrypted ad-hoc rooms. Cloud chats keep photos and voice notes in history, so no view-once option is offered there.',
  'Encrypted route: ad-hoc code rooms and live encrypted key exchanges run ECDH + AES-256-GCM inside your browser; verify peers using safety numbers in Chat Info.',
  'Passwords: plaintext passwords are never stored — only salted PBKDF2 hashes. Web sessions stay in HttpOnly cookies with hashed server tokens.',
  '2FA recovery codes: only hashes are stored on the server; plain codes are shown once for you to save offline.',
  'What is stored: account profile, group/channel membership, cloud chat history/attachments, pending scheduled messages (until they send or you cancel), and active sessions. Expired ad-hoc rooms purge their chatlogs automatically.',
  'Chat list preview: the last message of each joined cloud chat is fetched from the server (where the chat is already stored) so the list is right on every device. The server also stores which personal chats you have opened and how far you have read each chat, so personal rows and unread badges sync across your devices; a device-local preview copy is cleared on logout.',
  'Read receipts: delivered/read times are stored on the server with the message and shown only to its sender (Message info). Turning read receipts off in Settings stops your read times being recorded and hides blue ticks on your own messages.',
  'Last seen / profile photo settings in Settings are saved preferences that are not enforced yet: people in a chat with you can see when you are online in that chat, and your photo and bio are currently visible only to you.',
  'Bot tokens: a bot acts as its owner only inside conversations the owner approved. Only the token hash is stored; the plain token and the webhook signing secret are shown once. If you set a webhook, message events from approved conversations are sent to that https endpoint, signed so the receiver can verify them. Every bot action is audit-logged for the owner.',
  'Ads & tracking: VoidChat runs zero ads and never sells user data.',];

const UPDATES: { version: string; date: string; notes: string[] }[] = [
  {
    version: '1.2.90',
    date: '24 December 2026',
    notes: [
      'Settings and every other dialog no longer stretch across the whole desktop screen — a shared CSS rule was overriding each panel\'s own width (Settings is 380px) and forcing it full-width. Panels now open at their intended compact width and stay inside the screen on mobile too',
    ],
  },
  {
    version: '1.2.89',
    date: '24 December 2026',
    notes: [
      'Bots / API test button: if the test send still cannot be confirmed after the automatic replay (the message may already be in the chat), the button now locks itself instead of staying tappable — so a second tap cannot post a duplicate test message. Clear refusals (no approved chat, or several) still show their reason and can be retried after fixing the approval',
    ],
  },
  {
    version: '1.2.88',
    date: '24 December 2026',
    notes: [
      'Bots / API test button fix: if the test message reached the chat but the server answer was lost on the way back, the dialog no longer shows a false "Network error" — it quietly replays the same send key (so no duplicate message is created) and shows the real chat name, message id and tick. If it still cannot confirm, it says plainly that the message may already have gone and to look in the chat',
    ],
  },
  {
    version: '1.2.87',
    date: '24 December 2026',
    notes: [
      'Bots / API: the one-time token dialog test button is now "Personal chat me test bhejo (bina ID)" — it sends through the new POST /api/v1/messages shortcut with no conversation id to find, and shows which chat the message landed in, the message id and the tick state. If the bot has several approved chats the shortcut refuses with a clear message instead of guessing; the token is still used only for that call and never stored',
    ],
  },
  {
    version: '1.2.86',
    date: '24 December 2026',
    notes: [
      'Bot API asaan: a bot approved for just one chat (the usual personal-chat agent) can now read and send at /api/v1/messages and use /api/v1/approvals with no conversation id to find first — the API fills in its only approved chat. A bot with several approved chats gets a clear list to choose from instead of a guess, and the old /conversations/{id}/... routes work exactly as before',
    ],
  },
  {
    version: '1.2.85',
    date: '24 December 2026',
    notes: [
      'Connect to Muse hardening: the Approve page now refuses approve requests that do not come from VoidChat itself, and if your login is more than a day old it asks for your password once before a bot token can be created — the same rule Settings already had. The client registry also clears its oldest entries instead of filling up, so connecting can never get permanently blocked',
    ],
  },
  {
    version: '1.2.84',
    date: '23 December 2026',
    notes: [
      'Connect to Muse: VoidChat is now an OAuth provider, so an agent client can receive a bot token straight into its secure vault — no copy-paste by hand. You log in, pick which chats the bot may use, and Approve or Deny on a VoidChat page; the token never shows on screen, and Settings → Bots / API can revoke it any time, which kills it immediately',
    ],
  },
  {
    version: '1.2.83',
    date: '23 December 2026',
    notes: [
      'Bots / API: the one-time token dialog now has an "API test message bhejo" button — while the token is still on screen, one tap sends a real message through the bot API to the first approved chat and shows the message id and tick state, so you can see the API works before closing the dialog. The token is used only for that call and is never stored',
    ],
  },
  {
    version: '1.2.82',
    date: '23 December 2026',
    notes: [
      'Bots / API in Settings: create a bot for the chats you pick, copy its token once (with a save confirmation before the dialog closes), choose webhook events, edit name/chats/events, rotate the token or webhook secret, revoke, and read the audit log — no browser console needed. Help & About now carries a stable Developer / API docs link. Creating, rotating or revoking a bot on a session older than a day asks for your password once',
    ],
  },
  {
    version: '1.2.81',
    date: '23 December 2026',
    notes: [
      'Bots and agents can send big files now: the bot API got the same chunked, resumable upload the app uses — video up to 50 MB and other files up to 25 MB in cloud chats, resuming from the chunks already sent if the network drops, with the same file-type and quota checks. Before, API file sends were capped at 3 MB inline. Encrypted code rooms keep the 3 MB limit so files there stay end-to-end encrypted',
    ],
  },
  {
    version: '1.2.80',
    date: '23 December 2026',
    notes: [
      'Light mode: the fade at the bottom of a collapsed long message or long file preview is light now, matching the bubble — before it stayed dark and showed as a dark smudge on the white bubble',
    ],
  },
  {
    version: '1.2.79',
    date: '23 December 2026',
    notes: [
      'Link preview cards stay inside the message bubble now: a long Google Drive or Docs link no longer pushes the preview card out of the bubble and off the right edge of the phone screen — the address inside the card shortens with an ellipsis instead',
    ],
  },
  {
    version: '1.2.78',
    date: '23 December 2026',
    notes: [
      'Messages sit on their own side again: your messages on the right, the other person\'s on the left, and every bubble is only as wide as its content needs — long messages, file previews, photos, stickers, polls, approval cards and voice notes no longer stretch across the whole screen. A reply quote wider than the reply no longer pushes the bubble to the wrong side',
    ],
  },
  {
    version: '1.2.77',
    date: '23 December 2026',
    notes: [
      'File previews are compact now: the card sits on one side like a normal message instead of filling the screen, and a long Markdown or text preview starts as a short peek with Show more / Show less, just like long messages. Tables inside a preview keep readable columns and scroll sideways instead of crushing words letter by letter — Hindi script tables stay readable on phones',
    ],
  },
  {
    version: '1.2.76',
    date: '23 December 2026',
    notes: [
      'Sticker pack fixes: a sticker uploaded from a phone that sends no file type no longer disappears after reopening the app, a renamed non-image file can no longer sneak in as a sticker, removing a sticker from a pack also removes it from favorites and recents, and the panel no longer says "added" or shows stickers that could not be saved because device storage is full. Scrolling the sticker grid no longer pops the long-press menu open',
    ],
  },
  {
    version: '1.2.75',
    date: '23 December 2026',
    notes: [
      'Mobile friendly: long-press any message (photo, file, poll and approval card too) — a big menu opens from the bottom with the reaction strip on top (❤️ 👍 😂 😮 😢 🔥) and clearly labelled Reply, Copy, Forward, Pin, Edit/Delete and Report below. Tapping Reply shows the quote bar above the composer, X cancels it. Tapping a reaction again removes it; reactions show under the message with their count',
      'The whole app now fits phones: every button is at least a 44px tap target, nothing depends on hover, and the chat list, the Emoji/GIF/Sticker/Poll/Approval panel, settings and profile all fit a 360px-wide screen with nothing cut off and no sideways scrolling. When the keyboard opens the composer stays above it and the last message stays visible; notch and home-bar space is respected. Destructive options like Delete sit apart from the rest so they are not tapped by mistake',
    ],
  },
  {
    version: '1.2.74',
    date: '23 December 2026',
    notes: [
      'Telegram-style stickers: pill tabs (Emoji / GIFs / Stickers) at the bottom of the panel, favorites and recents on top, pack-wise grids. Make your own pack with a name and upload PNG/WEBP stickers (512 KB each) — they send big with no bubble background. Long-press a sticker to favorite it or save it to a pack. Packs stay on this device',
    ],
  },
  {
    version: '1.2.73',
    date: '23 December 2026',
    notes: [
      'Cleaner chat bar: the timer is gone from the composer — Schedule message and Send silently now live in the chat\'s 3-dot menu. Type your message, open the menu, pick a delay and it schedules right away',
    ],
  },
  {
    version: '1.2.72',
    date: '23 December 2026',
    notes: [
      'Link preview safety: a broken or hostile page can no longer crash the preview or sneak script bytes in as a thumbnail — the simple link card just stays. Preview fetching also refuses more disguised private-network addresses',
    ],
  },
  {
    version: '1.2.71',
    date: '23 December 2026',
    notes: [
      'Rich link previews: a link now shows a Telegram-style card with the site name, title, short description and thumbnail (YouTube included). The preview is fetched by the server, so your browser never contacts the linked site; if it cannot load, the simple link card stays',
      'Composer is a Telegram-style pill: emoji inside on the left, Message in the middle, attach pin inside on the right, and a separate blue round mic button outside that becomes Send when you type',
      'Chat list menu: Move to folder (make your own folders, they appear as tabs next to Personal/Groups/Channels) and Delete with confirmation. Delete only removes the chat from your list — the other person keeps their copy and history is not wiped',
    ],
  },
  {
    version: '1.2.70',
    date: '23 December 2026',
    notes: [
      'Recovery reminder is now one slim line on the chat list with a permanent dismiss (X) next to Later. When email codes are not set up on the server it offers recovery codes, which work without email, instead of a dead-end email screen',
      'Settings sub-screens: closing one (X, Escape or tapping outside) returns to the Settings menu instead of closing Settings entirely',
      'Approval cards are compact and collapsible: label, title, who asked and the buttons show by default; detail opens with Show details. The decision line stays visible either way',
      'Light theme: your own bubbles are a light tint with dark text now, not dark navy. Dark/Light naming is consistent, usernames show one casing, and the attach size limit is printed under the composer instead of hiding in a tooltip',
    ],
  },
  {
    version: '1.2.69',
    date: '23 December 2026',
    notes: [
      'Report flow: any message menu now has Report \u2014 pick a reason, add detail if you like, and it lands in the admin queue without notifying the other person. Blocking still works instantly in the same menu. Admins see the queue in Settings (open reports first, Resolve/Dismiss)',
    ],
  },
  {
    version: '1.2.68',
    date: '23 December 2026',
    notes: [
      'Search now covers the full history: in cloud chats it searches every stored message and file name on the server, results list under the search bar and selecting one jumps to the message. Spoiler content never matches and never shows in previews; encrypted rooms keep on-device search and say so',
    ],
  },
  {
    version: '1.2.67',
    date: '23 December 2026',
    notes: [
      'Long messages collapse automatically: anything over 700 characters or 10 lines shows a preview with "Show more" \u2014 select it to read the full message, "Show less" folds it back. Short messages look exactly as before, search jumps open the match, and Markdown file previews (code blocks, tables) are untouched',
    ],
  },
  {
    version: '1.2.66',
    date: '23 December 2026',
    notes: [
      'Recovery reminder: accounts with no recovery email (or an unverified one, or recovery codes running low) now see a dismissible banner on the chat list before lockout can happen \u2014 it opens the right Settings screen and snoozes for a week. Email stays optional, never forced',
    ],
  },
  {
    version: '1.2.65',
    date: '23 December 2026',
    notes: [
      'Multi-file bundle: in cloud chats pick or drop up to 10 files at once \u2014 they send as ONE message with one caption, each file keeps its own preview and Download, and big files in the bundle upload resumably with one combined progress bar',
      'Encrypted code rooms still send one file per message so files stay end-to-end encrypted; the composer says so plainly instead of silently dropping extras',
    ],
  },
  {
    version: '1.2.64',
    date: '23 December 2026',
    notes: [
      'No more false "another tab or device" banner: the same account can stay connected from browser and installed app at once in cloud chats \u2014 one login no longer kicks itself out',
      'Ticks tell the truth: a reply now marks earlier messages delivered and read, opening a chat marks them delivered, and returning to the tab stamps read \u2014 old messages stuck on a single tick correct themselves',
      'Honest title: the app no longer calls itself "Private Encrypted Chat" \u2014 cloud chats are stored on the server (not end-to-end encrypted), encrypted code rooms are end-to-end encrypted, and the title and description now say exactly that',
      'Videos count in the Media tab and are labelled Video/Audio instead of generic File; search shows "Searching\u2026" while history loads instead of a false empty result',
    ],
  },
  {
    version: '1.2.63',
    date: '23 December 2026',
    notes: [
      'Big video: in cloud chats (personal, group, channel, Saved) video now sends up to 50 MB and other files up to 25 MB \u2014 long videos go straight in chat, no compression dance. Encrypted code rooms keep the 3 MB limit so files stay end-to-end encrypted, and the attach button shows the limit before you pick',
      'Resumable upload: big files upload in chunks with a progress bar on the bubble \u2014 Pause, Resume and Cancel included. If the network drops, Retry (or picking the same file again) resumes from where it stopped instead of starting from zero',
      'Streaming playback: big videos play while they download and seeking only fetches the needed part. The bubble shows a poster frame and duration before you press play, and Download still saves the exact original file',
      'Fair limits: each account can store 1 GB of files and upload 500 MB per day; deleting a big file gives the space back. Over-limit files are refused with their real size and the real limit, never a vague error',
    ],
  },
  {
    version: '1.2.62',
    date: '23 December 2026',
    notes: [
      'Bot/agent API: an account owner can create a scoped bot token for approved conversations only — list conversations, read messages (cursor/after message id), send text and files (same 3 MB and file-type rules), mark read, check delivery/read state, and send approval cards and read their decision. Sends need an Idempotency-Key, so a retry never posts twice',
      'Webhooks: new/edited/deleted messages, delivery and read receipts, and approval decisions can be pushed to an https endpoint as HMAC-signed payloads with a stable event id for dedupe and automatic retries with backoff',
      'Token safety: only the token hash is stored, the plain token and webhook secret are shown once at creation/rotation, revoke stops a token immediately, and every bot action lands in an audit log. Full reference: docs/API.md in the repo',
    ],
  },
  {
    version: '1.2.61',
    date: '23 December 2026',
    notes: [
      'Long reports: messages stay up to 2,000 characters, but longer text is no longer cut off \u2014 paste a full report and one tap on "Send as .md file" sends the complete text as a Markdown file with a short summary caption (suggested from the first line, editable before sending)',
      'Markdown files preview right in chat \u2014 headings, lists, tables, code blocks and links render readably, and the full filename shows before you download. Raw HTML or script inside a .md file is shown as plain text and can never run',
      'File previews: TXT, CSV, JSON and code files preview as text, PDF gets a Preview button, and formats this browser cannot show (DOCX, XLSX, PPTX, ZIP, HEIC, MKV\u2026) now say so plainly instead of a dead card \u2014 download opens them',
    ],
  },
  {
    version: '1.2.60',
    date: '23 December 2026',
    notes: [
      'Ticks: clock = sending or queued offline, single tick = stored on the server, double tick = delivered to every other member, blue double tick = read by everyone — live without reload, correct after reload, on text, photo, video, audio and files. Groups/channels wait for everyone; long-press a message, Message info shows delivered/read time per person. Saved Messages stays single-tick',
      'Offline outbox: send with no network and the message queues with a clock, then sends automatically when the connection returns — same message id every retry, so it can never post twice. Failed sends show Retry',
      'Read receipts setting (Settings, Privacy): off means no blue ticks either way, like WhatsApp; delivered ticks still work',
      'Fixed: opening a 1:1 chat no longer shows "room already has 2 participants" when your own other tab/device or a stale connection held the slot — the newest connection replaces it, and any live message missed while reconnecting syncs in automatically',
      'Honest labels: cloud-chat files no longer claim "Encrypted file/photo", and chat info now says plainly that cloud chats are stored on the server, not end-to-end encrypted',
    ],
  },
  {
    version: '1.2.59',
    date: '23 December 2026',
    notes: [
      'Approval cards: send a Muse-style card from the composer (Approval tab) with a title, detail and optional link \u2014 the other person taps Approve, Reject or Request changes (with a note)',
      'Approval cards: only the other person can decide, never the sender, and the first decision is final \u2014 the card shows who decided, when, and their note, live on both sides and after reload. Works in groups too: first decision wins',
    ],
  },
  {
    version: '1.2.58',
    date: '23 December 2026',
    notes: [
      'Files: MP4 and WEBM video (VP8 and VP9) now send and play in chat \u2014 before, WEBM was listed as allowed but rejected, and MP4 was not accepted at all',
      'Files: work files now send too \u2014 MD, DOCX, XLSX, PPTX, CSV, JSON, XML, YAML, HTML, CSS, JS, TS, PY, SQL, LOG, ZIP, RAR, 7Z, TAR, GZ, plus SVG, HEIC, AAC, FLAC, MOV, MKV and AVI. Limit stays 3 MB and is shown on the attach button before you pick a file',
      'Files: checks now use the real file signature, and errors say the true reason \u2014 unsupported type, name/type mismatch, corrupt or renamed file, or over the 3 MB limit',
    ],
  },
  {
    version: '1.2.57',
    date: '23 December 2026',
    notes: [
      'Search: in-chat search now matches only the text you can see — searching "silent" or "poll" no longer finds every silent or poll message, and hidden spoiler text cannot be found or highlighted',
      'Spoilers stay hidden everywhere: chat-list preview, pinned bar, reply quotes and the link card no longer print spoiler content, and a link inside a spoiler is not clickable until you reveal it',
      'Chat list: sticker and GIF previews show the emoji instead of a raw marker',
    ],
  },
  {
    version: '1.2.56',
    date: '23 December 2026',
    notes: [
      'Replies: the quoted message now reaches the other person and survives reload in cloud chats — before, only you saw the quote. Photo, file and voice replies show the quote too, and silent/forwarded captions no longer show raw markers',
      'Stories: a slow photo failure from a story you already closed no longer shows an error on the next story',
      'Security: key-exchange floods, chat-open loops and pin spam are capped (100 pins per chat, with a clear message instead of a silently disappearing pin)',
    ],
  },
  {
    version: '1.2.55',
    date: '23 December 2026',
    notes: [
      'Composer: stickers and GIFs now carry your reply quote, and creating a poll clears an armed reply with a note — your next message no longer becomes a reply by surprise',
      'Unread badges: returning to a chat tab now also marks it read on the server, so the badge clears on your other devices too',
      'Security: live stories are capped at 20 per account, groups at 1000 members and channels at 5000 subscribers, so storage cannot grow without bound',
    ],
  },
  {
    version: '1.2.54',
    date: '22 December 2026',
    notes: [
      'Composer: cancelling an edit by tapping Reply or pressing Escape now brings your typed draft back instead of leaving the old message text in the box',
      'Settings: typing while a profile save is in flight is no longer silently discarded — you are told to save again',
      'Security: user/group/channel/story/session lists and opening personal chats are now rate-limited, so one account cannot loop them to slow the app or spam chat lists',
    ],
  },
  {
    version: '1.2.53',
    date: '22 December 2026',
    notes: [
      'Security: the chat-list preview summary is now rate-limited per account, so it cannot be looped to overload the server — normal use is unaffected',
    ],
  },
  {
    version: '1.2.52',
    date: '22 December 2026',
    notes: [
      'Reading old messages: slowly scrolling up no longer leaves the chat pinned to the bottom, so typing or a reaction cannot yank you back down',
      'Composer: Silent now applies to stickers and GIFs too, and turns off with a clear note for polls, voice notes and edits — your next typed message no longer goes silent by surprise',
      'Security: live sessions are capped at 20 per account (oldest signs out) so session storage cannot grow without bound',
    ],
  },
  {
    version: '1.2.51',
    date: '22 December 2026',
    notes: [
      'Composer: sending a sticker, GIF, poll or voice note now turns an armed schedule off with a clear note, so your next typed message no longer gets scheduled by surprise',
      'Security: read markers are capped per account so they cannot grow storage without bound',
    ],
  },
  {
    version: '1.2.50',
    date: '22 December 2026',
    notes: [
      'Reading old messages no longer jumps to the bottom when the other person starts or stops typing',
      'Security: a typed poll marker hidden behind the silent prefix can no longer fake a live poll card',
    ],
  },
  {
    version: '1.2.49',
    date: '22 December 2026',
    notes: [
      'Opening a chat now lands on the latest message — busy groups no longer open stranded mid-history with only a scroll-down button',
      'Composer: tapping Reply after choosing a schedule time now turns the schedule off with a clear note (replies send now) instead of leaving Send stuck',
    ],
  },
  {
    version: '1.2.48',
    date: '21 December 2026',
    notes: [
      'Scheduled messages: if a scheduled id somehow matches a message already in the chat, it is now refused up front instead of silently never sending',
      'Chat list previews: people with many groups no longer lose personal-chat previews — the preview budget is now shared fairly across groups, channels, and personal chats',
    ],
  },
  {
    version: '1.2.47',
    date: '21 December 2026',
    notes: [
      'Email code safety: asking for a new login/verification code while an old one is being checked can no longer delete or burn tries on the fresh code — the code you just received stays valid',
    ],
  },
  {
    version: '1.2.46',
    date: '21 December 2026',
    notes: [
      'Chat list: leaving a chat (Back or in-app back) no longer leaves its row highlighted as if it were still open',
      'Draft preview now updates live in the desktop sidebar while you type, and clears as soon as the draft is sent or erased',
    ],
  },
  {
    version: '1.2.45',
    date: '21 December 2026',
    notes: [
      'Chat list: the open personal chat and Saved Messages now highlight like groups do, and an unsent draft in them shows as a Draft preview in the list',
      'Unread badge honesty: when a chat has more unread messages than one page can count, the badge now shows a plus (like 30+) instead of understating the number',
    ],
  },
  {
    version: '1.2.44',
    date: '21 December 2026',
    notes: [
      'Scheduled message safety: cancelling a scheduled message (or clearing the chat) at the exact moment it is due now really stops it — before, it could still post after you cancelled',
      'Composer honesty: attaching a file or editing a message while a schedule is set now turns the schedule off with a clear note instead of sending immediately and quietly scheduling your next message; a scheduled message also no longer silently drops its reply quote',
    ],
  },
  {
    version: '1.2.43',
    date: '21 December 2026',
    notes: [
      'Chat list preview fix: a chat whose last message came from someone else no longer shows "You:" in front of it — the preview now checks the sender name, so group previews show the real sender and only your own messages say "You:"',
      'Chat list: hovering a chat row no longer puts the "..." options button over the time and unread badge',
    ],
  },
  {
    version: '1.2.42',
    date: '20 December 2026',
    notes: [
      'Email-code safety: the one-code-per-minute limit for an email now holds even when many sign-ups name the same email at once, so nobody can flood an inbox with VoidChat codes',
      'Light theme: a scheduled message waiting above the message box now shows its text readably instead of white-on-white',
    ],
  },
  {
    version: '1.2.41',
    date: '20 December 2026',
    notes: [
      'Theme switch fix: choosing Light in Settings now also turns the drawer Night Mode switch off (and the other way round) — the two controls no longer disagree about which theme is on',
    ],
  },
  {
    version: '1.2.40',
    date: '20 December 2026',
    notes: [
      'Cloud chats no longer show "Previous chat loaded (sender names unverified)" or joined/left lines when someone comes online — history there comes only from the server, so nothing unverified from another member\'s device can appear in the chat. Encrypted ad-hoc rooms keep peer history sync as before',
    ],
  },
  {
    version: '1.2.39',
    date: '20 December 2026',
    notes: [
      'Optional email OTP login: add and verify an email in Settings (or optionally at sign-up) and you can also log in with a 6-digit code sent to that email. Username and password stay the default and keep working — an email is never required',
    ],
  },
  {
    version: '1.2.38',
    date: '20 December 2026',
    notes: [
      'Forwarded-from labels are now verified by the server: it reads the original message from its chat, so nobody can fake who a forwarded message came from or change its text on the way. Forwards from encrypted rooms carry no label, since the server cannot read those chats',
    ],
  },
  {
    version: '1.2.37',
    date: '20 December 2026',
    notes: [
      'Scheduled messages in cloud chats now send from the server at the chosen time — even if you close the app. Pending ones are listed above the message box and can be cancelled',
    ],
  },
  {
    version: '1.2.36',
    date: '20 December 2026',
    notes: [
      'Opening a chat no longer flashes "No messages yet" or "Connecting..." — history shows a loading state until it arrives, and the message box is ready to type in straight away',
    ],
  },
  {
    version: '1.2.35',
    date: '19 December 2026',
    notes: [
      'The "new version" notice no longer covers the message box — it sits above it, can be closed, and goes away on its own',
    ],
  },
  {
    version: '1.2.34',
    date: '19 December 2026',
    notes: [
      'Search now finds archived chats too, and matches the last message text — not only the chat name',
      'Tapping a folder (All, Unread, Groups…) while searching now opens that folder instead of looking stuck; your last folder is remembered on this device',
      'Archived chats show their unread count, folder tabs on mobile show unread counts, and each empty folder explains itself (Unread says All caught up)',
    ],
  },
  {
    version: '1.2.33',
    date: '19 December 2026',
    notes: [
      'Unread badge now clears the moment you open the chat — it no longer stays stuck or updates late after you come back to the chat list',
    ],
  },
  {
    version: '1.2.32',
    date: '19 December 2026',
    notes: [
      'Delete chat now sticks: a deleted personal chat no longer comes back in your chat list on this or any other device — searching the person again starts a fresh chat',
    ],
  },
  {
    version: '1.2.31',
    date: '19 December 2026',
    notes: [
      'Fresh start: all old accounts, groups, channels and chat history were deleted on 19 December 2026 — create a new account to begin again',
    ],
  },
  {
    version: '1.2.30',
    date: '19 December 2026',
    notes: [
      'Personal chats now follow your account: a personal chat you opened on one device appears in your chat list on every device, with its last message — no need to search the person again',
      'Unread badges sync across devices: reading a chat on one device clears its badge everywhere, and messages that arrive while you are away show their count (up to 50) on the next device you open',
    ],
  },
  {
    version: '1.2.29',
    date: '19 December 2026',
    notes: [
      'Chat list is now fresh on every device: the last message of each joined group, channel, personal chat and Saved Messages comes from the server, so you no longer have to open a chat on this device before its preview and time appear',
      'Unread badges stay honest — they still only count messages that arrived while you were not looking, never guessed from the server preview; a blocked chat keeps its Blocked label instead of showing its last message',
    ],
  },
  {
    version: '1.2.28',
    date: '19 December 2026',
    notes: [
      'Pin, archive and mute are now stored one chat at a time on this device: using VoidChat in two tabs can no longer make one tab silently undo another tab\'s pin, archive or mute',
      'Fixed a mute that came back by itself: unmuting a personal or Saved chat from the list now stays unmuted when you reopen the chat',
    ],
  },
  {
    version: '1.2.27',
    date: '19 December 2026',
    notes: [
      'View-once honesty fix: the 1× toggle no longer appears in cloud chats (personal, group, channel, Saved), where photos stay in history — before, it silently sent a normal permanent photo',
      'View once still works in encrypted rooms; a view-once send into a cloud chat is now refused with a clear message instead of being stored',
    ],
  },
  {
    version: '1.2.26',
    date: '18 December 2026',
    notes: [
      'Chat-list previews are now stored one chat at a time on this device: using VoidChat in two tabs can no longer make one tab silently erase another chat\'s preview or unread badge',
      'Existing previews carry over automatically; clearing a chat\'s history removes its preview for good',
    ],
  },
  {
    version: '1.2.25',
    date: '18 December 2026',
    notes: [
      'Unread badges are now honest: messages arriving while the tab is hidden keep their badge through edits and reactions, a burst counts every message, and the first message of a brand-new chat counts too',
      'Chat-list preview can no longer be overwritten by a stale tab; deleting the latest message rolls the preview back correctly',
    ],
  },
  {
    version: '1.2.24',
    date: '18 December 2026',
    notes: [
      'Forwarded-from labels are now real message data, not typed text — nobody can fake a "Forwarded from" label by typing it into a message',
      'Old forwarded messages keep their label; forwarding keeps the original sender name and gives the full message length back',
    ],
  },
  {
    version: '1.2.23',
    date: '18 December 2026',
    notes: [
      'Clear history now sticks for everyone: if a chat was cleared while you were offline, the old messages, pinned bar and chat-list preview no longer come back when you reconnect',
      'Messages sent at the exact moment of a clear can no longer reappear after reload',
    ],
  },
  {
    version: '1.2.22',
    date: '18 December 2026',
    notes: [
      'Pinned bar now shows every pinned message in the chat, even older ones you have not scrolled to — tapping one loads older history and jumps to it',
      'Light mode no longer flashes dark on app start',
      'Honest privacy note: last-seen/photo settings are saved but not enforced yet; after a block, the blocked person also cannot delete messages in that personal chat',
    ],
  },
  {
    version: '1.2.21',
    date: '18 December 2026',
    notes: [
      'Block now also stops live messages and typing in an already-open personal chat, and a blocked person cannot rejoin it',
      'Message notifications now work on Android (service-worker notifications); tapping one opens the chat',
      'Bigger tap targets for pinned-message and call buttons; search no longer zooms on iPhone',
    ],
  },
  {
    version: '1.2.20',
    date: '18 December 2026',
    notes: [
      'Block protection completed for personal chats: a blocked person also cannot clear the chat history for both sides',
    ],
  },
  {
    version: '1.2.19',
    date: '18 December 2026',
    notes: [
      'Blocking now really stops a personal chat: after either person blocks the other, new messages, polls, reactions and edits no longer go through in that chat (you can still read history and delete your own messages)',
      'Fake poll cards are blocked: typing a poll marker by hand no longer creates a poll-looking message — polls come only from the poll button',
    ],
  },
  {
    version: '1.2.18',
    date: '18 December 2026',
    notes: [
      'Faster under load: login, profile, password and 2FA changes now queue per account, so one busy account no longer slows everyone else down',
      'Security hardening: session cleanup can no longer undo a logout or password change, even in rare race conditions',
    ],
  },
  {
    version: '1.2.17',
    date: '18 December 2026',
    notes: [
      'Polls show as proper poll cards again instead of raw marker text',
      'Mute now works the same from the chat list and inside the chat — including personal chats and Saved Messages — and notifications really stop',
      'Clear history and Delete chat now clear the open chat and its list preview immediately, even if the connection is reconnecting',
      'Silent and forwarded messages no longer lose their last characters quietly — if a message is too long for silent/forward, VoidChat tells you instead of cutting it',
    ],
  },
  {
    version: '1.2.16',
    date: '18 December 2026',
    notes: [
      'Pin and reactions in personal, group, channel and Saved chats are now saved on the server — they stay after reopening and reach members who were offline (channel pins are owner-only)',
      'Delete for me now really sticks: the message stays hidden when you reopen the chat, and only for you',
      'Small text in Settings, Help and the chat list is easier to read in both light and dark mode',
    ],
  },
  {
    version: '1.2.15',
    date: '18 December 2026',
    notes: [
      'Group join, group settings and channel subscribe now run per group/channel on the server instead of one shared queue — a busy group no longer slows down everyone else, and join-vs-ban order inside a group is still exact',
    ],
  },
  {
    version: '1.2.14',
    date: '18 December 2026',
    notes: [
      'Name, bio, group/channel and topic fields now stop at their real limits (60/160 characters) instead of silently cutting your text after saving',
      'A poll option longer than 80 characters now tells you, instead of being silently shortened',
      'Group and channel lists are capped at 500 with your own chats first, so the home list stays fast as VoidChat grows',
    ],
  },
  {
    version: '1.2.13',
    date: '18 December 2026',
    notes: [
      'Idle chats now sleep on the server without dropping anyone — connections survive server restarts and wake instantly when a message arrives',
      'Double-tapping Send on a scheduled message no longer queues it twice',
      'A failed invite link now has a Retry button instead of a dead end',
      'Story limit is honestly 200 characters everywhere (longer stories were silently cut)',
      'Call screen text stays readable in light mode',
    ],
  },
  {
    version: '1.2.12',
    date: '18 December 2026',
    notes: [
      'Link preview cards and deleted-message names are readable in light mode instead of grey-on-grey or pale orange on white',
      'If the account service hiccups, requests now fail safely as "login required" instead of a generic server error',
      'The Create topic row in group info no longer squeezes on narrow fold screens',
      'Behind the scenes: live connections now carry their identity so a future update can let idle chats sleep without dropping anyone',
    ],
  },
  {
    version: '1.2.11',
    date: '18 December 2026',
    notes: [
      'Channel posts and polls no longer clip off the edge on narrow fold and split-screen widths',
      'If creating a poll fails, your question and options stay in the panel instead of disappearing',
      'A story that fails to post now shows the error inside the story box, where you can see it',
      'Sender and channel names are readable in light mode instead of pale pastel on white',
      'Server request-size limits now count real bytes and stop oversized uploads early',
    ],
  },
  {
    version: '1.2.10',
    date: '18 December 2026',
    notes: [
      'A playing voice note no longer pauses by itself when a new message or typing indicator arrives',
      'Light mode: blue and red buttons, and search highlights, are readable again instead of dark-on-blue or invisible',
      'Under heavy message floods only typing and presence frames are shed — real messages and poll updates are never dropped silently',
      'Reconnecting no longer fires duplicate poll requests from every poll card in the chat',
      'Long toast messages stay inside the screen on mobile',
    ],
  },
  {
    version: '1.2.9',
    date: '18 December 2026',
    notes: [
      'Saved Messages now shows your last saved note in the chat list even on a device where you never opened it',
      'Settings: typing your original name or bio back no longer asks "Discard unsaved changes?" — it only asks when something really changed',
      'Signing out or revoking sessions can no longer be undone by an old pre-upgrade session migrating at the same moment',
    ],
  },
  {
    version: '1.2.8',
    date: '18 December 2026',
    notes: [
      'Settings now asks before discarding unsaved profile or privacy changes when you close it by mistake',
      'Copy buttons in Group info work on more devices, and re-picking the same profile photo works again',
      'A voice note that cannot play on your device now says so instead of doing nothing',
      'Screen-reader labels added for reactions, accent colours, and the new group/channel name field',
    ],
  },
  {
    version: '1.2.7',
    date: '18 December 2026',
    notes: [
      'Tapping a reply quote now loads older history until the original message appears — and says so clearly if it was deleted, instead of doing nothing',
      'Tapping a pinned message that is not in the loaded history now explains what to do instead of a silent dead click',
    ],
  },
  {
    version: '1.2.6',
    date: '18 December 2026',
    notes: [
      'Password checks for sensitive actions (change password, 2FA, sign out other sessions) no longer slow down everyone else using VoidChat',
      'In-chat search on narrow phones: the search box keeps its width and the Load older button no longer squeezes your typed text',
    ],
  },
  {
    version: '1.2.5',
    date: '18 December 2026',
    notes: [
      'Create poll now explains what is missing (question or at least 2 options) instead of doing nothing when tapped',
      'Light mode: warning and error text and the pinned-message bar stay readable; Group info tabs scroll sideways on narrow phones instead of clipping',
      'Login timeouts show a clear connection message; story photo and profile load failures say so instead of loading forever',
      'Forwarded and poll status notes clear themselves after a few seconds instead of staying above the composer',
    ],
  },
  {
    version: '1.2.4',
    date: '17 December 2026',
    notes: [
      'Long chats open and scroll up faster: history now loads one page at a time from the server instead of reading the whole chat first',
    ],
  },
  {
    version: '1.2.3',
    date: '17 December 2026',
    notes: [
      'Group info Add member now searches usernames as you type — tap a person to add them; existing and banned members never appear',
      'If a people search fails, the app now says so instead of looking like nobody exists',
    ],
  },
  {
    version: '1.2.2',
    date: '17 December 2026',
    notes: [
      'New Chat: tap the pencil button or Menu → New Chat, search a username, and start a personal chat; Contacts now has an Add person row',
      'New Group member picker: search and tick people while creating a group — they are added as soon as the group is created',
    ],
  },
  {
    version: '1.2.1',
    date: '17 December 2026',
    notes: [
      'Close buttons now use a crisp icon everywhere instead of a text glyph that some phones showed as an empty box',
      'New group form no longer clips the Cancel button on narrow screens; channel composer placeholder and remaining error copy are clear English',
    ],
  },
  {
    version: '1.2.0',
    date: '17 December 2026',
    notes: [
      'Leave group: any member can leave from Group info; ownership passes to the next admin or member',
      'Clear history and Delete chat with confirmation: personal and Saved chats from the chat menu, groups from Group info (admins only)',
      'Add member section is clearly labelled in Group info; remaining Hinglish error messages are now English',
    ],
  },
  {
    version: '1.1.10',
    date: '17 December 2026',
    notes: [
      'Chat list now shows the real last message: chats opened on this device show their latest message and time instead of "Tap to chat" or member counts, most recent first',
      'Unread badge and Unread folder: messages arriving while the tab is hidden are counted in the badge (up to 99+), cleared when you open the chat',
      'Previews stay only on this device and clear on logout; deleted and view-once message content never appears in a preview',
    ],
  },
  {
    version: '1.1.9',
    date: '17 December 2026',
    notes: [
      'Tablet and mobile layout polish: full-width chat pane below 1024px, crisp non-crushed attachment cards, short mobile search placeholder, and clean scrollable Group Info dialogs',
      'Message actions overhaul: upward-flipping context menus near screen bottom, zero overlap with adjacent message bubbles, and unified "..." action controls without duplicate file sizes',
      'Light mode contrast fixes: clean highlighted chat rows with high-contrast text, crisp white initials on solid monogram avatars, and unified VC/VT chat initials across sidebar and header',
      'Reliability, keyboard, and copy polish: canceled stale rapid chat switches, Escape support for composer panels/options, ARIA roles/labels, explicit button types, in-app Story composer, admin-only topic creation, English copy throughout, and coalesced initial fetches',
    ],
  },
  {
    version: '1.1.8',
    date: '17 December 2026',
    notes: [
      'New account privacy fix: new accounts only see their own chats and Saved Messages on the home list; public groups/channels appear only under Discover while searching',
      'Private mode is enabled by default when creating a new group',
    ],
  },
  {
    version: '1.1.7',
    date: '17 December 2026',
    notes: [
      'Failed attachment downloads show filename/size with a Retry card instead of empty bubbles',
      'Leaving an active call prompts for confirmation while keeping keyboard focus inside the call dialog',
      'High-contrast avatar and sender colors across both Light and Dark themes',
      'Deleted message attachments are no longer fetched or shown',
    ],
  },
  {
    version: '1.1.6',
    date: '17 December 2026',
    notes: [
      'Ban and Reset Invite Link confirmations now use an in-app modal instead of native browser popups',
      'Back navigation during an active call prompts for confirmation so calls are not dropped accidentally',
      'Light mode contrast refinements across panels and bubbles',
    ],
  },
  {
    version: '1.1.5',
    date: '17 December 2026',
    notes: [
      'Server-backed Delete for Everyone removes messages and attachments across reloads and for offline peers',
      'Server-backed message edits sync reliably with an (edited) indicator',
      'Strict sender ownership checks on message edits and deletions',
      'Keyboard focus traps across drawer, stories, profile, forward, and voice call dialogs',
    ],
  },
  {
    version: '1.1.4',
    date: '17 December 2026',
    notes: [
      'Modal focus trapping across Settings, Group Info, Help & About, Confirmations, and View-Once viewer',
      'Lazy photo loading for Stories so initial chat lists load quickly',
      'Automatic server garbage collection for expired sessions, lockouts, and idempotency records',
    ],
  },
  {
    version: '1.1.3',
    date: '17 December 2026',
    notes: [
      'Participant ID ownership protection prevents impersonation or unauthorized kicks',
      'Private chat adoption clears stale room history and anonymous live connections',
      'Server-side MIME allowlist and 3 MB enforcement for attachments',
      'Failed stored messages retry cleanly with stable idempotency keys; 50-topic cap and poll dedupe',
    ],
  },
  {
    version: '1.1.2',
    date: '17 December 2026',
    notes: [
      'Home list shows joined chats only; public chats move to search Discover',
      'Message ownership aligns consistently by authenticated account',
      'Exact-match-first user search with block enforcement; streamlined message composer',
    ],
  },
  {
    version: '1.1.1',
    date: '17 December 2026',
    notes: [
      'Group ban list blocks banned users from rejoining by ID or invite link and evicts active sockets',
      'Admin-only invite link visibility and automatic link reset when toggling public to private',
      '6-character minimum password and minimized voice call bar on Back navigation',
    ],
  },
  {
    version: '1.1.0',
    date: '17 December 2026',
    notes: [
      'Light mode theme layer, Help & About center, cloud attachment persistence, and private groups',
      'Password change, 2FA recovery codes, session management, and safety number verification',
      'History pagination, touch long-press actions, scheduled queue hardening, and login backoff',
    ],
  },
  {
    version: '1.0.5',
    date: '16 December 2026',
    notes: [
      'Core security hardening: authenticated endpoints, membership enforcement, HttpOnly session cookies, CSP, rate limiting, and Android build fixes',
    ],
  },
];

const GUIDE: string[] = [
  'Create an account with a username and at least a 6-character password. Enable 2FA in Settings and save your recovery codes safely.',
  'Start chatting by searching a username or opening Saved Messages for private notes and files.',
  'Create a group (private by default) and share its invite link only with trusted people — reset the link anytime in Group Info.',
  'Long-press any message on touch devices or hover on desktop to reply, react, pin, forward, edit, or delete.',
  'Create polls in groups to collect real-time votes, or schedule messages via the clock icon in the composer.',
  'Verify live encrypted sessions by matching safety numbers with your peer in Chat Info.',
  'Manage themes, sessions, passwords, 2FA, and emoji status from the left menu drawer.',
  'Use the Back button anytime to step cleanly out of modals and chats.',
];

export const InfoPanel: React.FC<{
  section: InfoSection;
  onSection: (s: InfoSection) => void;
  onClose: () => void;
}> = ({ section, onSection, onClose }) => {
  const trapRef = useFocusTrap<HTMLDivElement>();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const menuRow = (icon: React.ReactNode, label: string, sub: string, target: InfoSection) => (
    <button type="button" onClick={() => onSection(target)}
      className="w-full flex items-center gap-3.5 px-5 py-3 hover:bg-[#202B36] text-left cursor-pointer transition-colors">
      <span className="text-[#8B9BAB] shrink-0">{icon}</span>
      <span className="flex-1 min-w-0">
        <span className="block text-[15px] truncate">{label}</span>
        <span className="block text-xs text-[#8B9BAB] truncate">{sub}</span>
      </span>
      <ChevronRight className="w-4 h-4 text-[#8B9BAB] shrink-0" />
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center tc-modal-backdrop" onClick={onClose}>
      <div ref={trapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={TITLES[section]}
        className="tc-modal-panel bg-[#17212B] text-white rounded-2xl w-full max-w-[480px] flex flex-col overflow-hidden shadow-2xl border border-black/40"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 py-3.5 border-b border-black/30 shrink-0">
          {section !== 'menu' && (
            <button type="button" aria-label="Back" onClick={() => onSection('menu')}
              className="w-11 h-11 shrink-0 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer">
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <h2 className="font-semibold text-[17px] flex-1">{TITLES[section]}</h2>
          <button type="button" onClick={onClose} aria-label="Close"
            className="w-11 h-11 shrink-0 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain select-text break-words">
          {section === 'menu' && (
            <div className="pb-4">
              <p className="px-5 pt-4 pb-2 text-sm text-[#8B9BAB]">VoidChat Version {APP_VERSION}</p>
              {menuRow(<Sparkles className="w-[22px] h-[22px]" />, 'Features', 'What VoidChat includes', 'features')}
              {menuRow(<CircleHelp className="w-[22px] h-[22px]" />, 'FAQ', 'Frequently asked questions', 'faq')}
              {menuRow(<ShieldCheck className="w-[22px] h-[22px]" />, 'Privacy Policy', 'Where and how data is stored', 'privacy')}
              {menuRow(<History className="w-[22px] h-[22px]" />, 'Update Log', `What is new in Version ${APP_VERSION}`, 'updates')}
              {menuRow(<BookOpen className="w-[22px] h-[22px]" />, 'Guide', 'Step-by-step quick start', 'guide')}
              <a href="https://github.com/abhishekraaj67/VoidChat/blob/main/docs/API.md" target="_blank" rel="noreferrer"
                className="w-full min-h-11 flex items-center gap-3.5 px-5 py-3 hover:bg-[#202B36] text-left cursor-pointer transition-colors">
                <span className="text-[#8B9BAB] shrink-0"><Bot className="w-[22px] h-[22px]" /></span>
                <span className="flex-1 min-w-0">
                  <span className="block text-[15px] truncate">Developer / API docs</span>
                  <span className="block text-xs text-[#8B9BAB] truncate">Bot tokens, REST API and webhooks — manage bots in Settings, Bots / API</span>
                </span>
                <ChevronRight className="w-4 h-4 text-[#8B9BAB] shrink-0" />
              </a>
            </div>
          )}

          {section === 'features' && (
            <div className="px-5 py-4 space-y-5">
              {FEATURES.map((g) => (
                <section key={g.title}>
                  <h3 className="font-semibold text-[15px] text-[#6AB3F3] mb-1.5">{g.title}</h3>
                  <ul className="list-disc pl-5 space-y-1.5 text-sm leading-5">
                    {g.items.map((it) => <li key={it}>{it}</li>)}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {section === 'faq' && (
            <div className="px-5 py-4 space-y-2">
              {FAQ.map((f) => (
                <details key={f.q} className="rounded-xl bg-[#242F3D] px-4 py-3">
                  <summary className="text-sm font-medium cursor-pointer">{f.q}</summary>
                  <p className="mt-2 text-sm leading-5 text-[#8B9BAB]">{f.a}</p>
                </details>
              ))}
            </div>
          )}

          {section === 'privacy' && (
            <div className="px-5 py-4 space-y-3">
              {PRIVACY.map((p) => <p key={p} className="text-sm leading-6">{p}</p>)}
            </div>
          )}

          {section === 'updates' && (
            <div className="px-5 py-4 space-y-5">
              {UPDATES.map((u) => (
                <section key={u.version}>
                  <h3 className="font-semibold text-[15px]">
                    Version {u.version} <span className="text-xs font-normal text-[#8B9BAB]">— {u.date}</span>
                  </h3>
                  <ul className="list-disc pl-5 mt-1.5 space-y-1.5 text-sm leading-5">
                    {u.notes.map((n) => <li key={n}>{n}</li>)}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {section === 'guide' && (
            <ol className="px-5 py-4 list-decimal pl-10 space-y-2.5 text-sm leading-6">
              {GUIDE.map((g) => <li key={g}>{g}</li>)}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
};
