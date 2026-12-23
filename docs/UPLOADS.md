# Big files & chunked uploads (v1.2.81)

## Limits (tiered)

| Chat kind | Video | Other files |
|---|---|---|
| Cloud chats (personal, group, channel, Saved) | **50 MB** | **25 MB** |
| Encrypted code rooms | 3 MB | 3 MB |
| Bot/agent API (chunked) | **50 MB** | **25 MB** |
| Bot/agent API (inline base64) | 3 MB | 3 MB |

Per account: **1 GB** total stored attachments, **500 MB/day** uploads,
60 upload starts/hour, 900 chunk writes/minute per room. The attach
button shows the limit before a file is picked; an over-limit file is
refused with its real size and the real limit.

## Why these numbers (Cloudflare constraints, checked 23 Dec 2026)

- A SQLite-backed Durable Object caps one stored value (key + value)
  at **2 MB**, so a big file can never rest as one value. Files are
  stored as **1 MiB binary chunks** (`att:<ref>:<i>`, the same key
  family legacy attachments use, so delete/prune/clear keep working).
- One room DO holds **1 GB on the Free plan** (10 GB Paid) and the
  whole Free account **5 GB**. A 100 MB video would let ten files fill
  a room; 50 MB video / 25 MB other keeps one file a small slice,
  backed by the 1 GB-per-account quota ledger in the accounts DO.
- A Worker isolate has **128 MB memory** and the Free/Pro request-body
  cap is **100 MB**: chunked upload/download never buffers a whole
  file, and base64 (+33%) is gone for big files.
- Encrypted code rooms stay at 3 MB: a 50 MB file there would mean a
  ~67 MB base64 ciphertext frame per peer, which breaks the memory
  and WebSocket budgets and the end-to-end model. Big files belong in
  cloud chats, and the UI says so plainly.

Sources: Cloudflare Durable Objects limits and Workers limits docs
(developers.cloudflare.com/durable-objects/platform/limits,
developers.cloudflare.com/workers/platform/limits).

## How it works

1. `POST /api/rooms/:code/upload-init` — name/size/type + first bytes
   for the signature check + optional poster thumbnail/duration.
   Reserves account quota (idempotent by `uploadId`) and returns
   which chunks the server already holds, so a resume sends only the
   missing ones.
2. `POST .../upload-chunk?uploadId=&index=` — one 1 MiB binary chunk
   with `X-Chunk-Sha256`; the server recomputes and stores the hash.
   Wrong size/hash is a clean 400 naming the chunk.
3. `GET .../upload-status`, `POST .../upload-abort` — progress query
   and cancel (chunks deleted, quota released).
4. `POST .../upload-complete` — verifies all chunks, the stored
   first-chunk signature, and the manifest checksum
   (sha256 over the ordered per-chunk sha256 list; WebCrypto has no
   incremental hash and buffering 50 MB to hash it is wasteful).
5. `POST .../post` with `attachment: { uploadId }` (or a bundle
   `attachments: [...]`, max 10) consumes the upload exactly once;
   quota commits. Deleting the message refunds quota once.
6. `GET .../attachment-stream?ref=` — HTTP Range streaming over the
   chunks (206 + `Content-Range`, 416 when unsatisfiable), so video
   plays before it fully downloads and seeking fetches only the
   needed chunks. `&download=1` forces a download filename. Name,
   size and type come from server-side `attmeta`, never client
   params. Membership is required, same as history.

Bot/agent API (v1.2.81) rides the same machinery: `POST
/api/v1/conversations/{id}/uploads` (init/resume), binary
`…/uploads/{uploadId}/chunks/{index}` with `X-Chunk-Sha256`,
status/complete/abort, then the idempotent `POST …/files` with
`{ uploadId, caption }` consumes it once. Bot scope, membership and
can-post are gated at every step; chunk writes have their own
900/minute per-bot budget. Full contract in docs/API.md.

Open uploads expire after 24 h (chunks deleted, quota released, via
the room alarm). The client keeps the `uploadId` for a file
(room + name + size + lastModified) so re-picking it after a reload
resumes; pause/resume/cancel live on the sending bubble, and a
failed upload's Retry resumes from the chunks already held.

## Queue / known limits

- No R2: chunks live in the room DO. If storage grows past the Free
  caps, R2 (or Workers Paid) is the upgrade path; the chunk/ref model
  maps onto it without protocol changes.
- MKV/AVI poster capture depends on the browser; without a poster the
  video still uploads and streams.
- Quota refund happens on explicit message delete; history prune and
  clear-history do not refund committed bytes (daily cap still
  resets). The 1 GB total cap is the backstop.
