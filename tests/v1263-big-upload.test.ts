import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import worker from '../worker/index.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { fakeState, req } from './do-fake.ts';
import { uploadFileResumable, type UploadProgress } from '../src/utils/upload.ts';
import { ApiError } from '../src/services/api.ts';
import { parseRange } from '../worker/uploads.ts';
import { maxStoredBytes, overLimitError } from '../src/utils/file-types.ts';

// Acceptance (Batch D item 1): a 20 MB video uploads in chunks with
// progress, a network drop resumes instead of restarting from zero,
// playback streams via Range, and the download checksum matches.
function wired() {
  const auth = new AuthDurableObject(fakeState().state as never);
  const rooms = new Map<string, RoomDurableObject>();
  const env = {
    ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) },
    ROOMS: {
      idFromName: (n: string) => n,
      get: (code: string) => {
        if (!rooms.has(code)) {
          rooms.set(code, new RoomDurableObject(fakeState().state as never, { ACCOUNTS: env.ACCOUNTS }));
        }
        const room = rooms.get(code)!;
        return { fetch: (r: Request) => room.fetch(r) };
      },
    },
  };
  return { auth, env, rooms };
}
async function signup(auth: AuthDurableObject, username: string) {
  const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
  return (await res.json()) as { token: string };
}
function makeVideo(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  // ISO-BMFF ftyp box so the signature check sees a real MP4 head.
  bytes.set([0, 0, 0, 24], 0);
  bytes.set([...'ftypisom'].map((c) => c.charCodeAt(0)), 4);
  for (let i = 16; i < size; i += 1) bytes[i] = (i * 31 + (i >> 8)) % 251;
  return bytes;
}
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('v1.2.69 big video/file limits', () => {
  it('tiered limits: video 50 MB, other files 25 MB, error names real size', () => {
    expect(maxStoredBytes('v.mp4', 'video/mp4')).toBe(50 * 1024 * 1024);
    expect(maxStoredBytes('v.webm', 'audio/webm')).toBe(25 * 1024 * 1024);
    expect(maxStoredBytes('a.zip', 'application/zip')).toBe(25 * 1024 * 1024);
    expect(overLimitError('v.mp4', 51 * 1024 * 1024, 50 * 1024 * 1024)).toContain('51.0 MB');
    expect(overLimitError('v.mp4', 51 * 1024 * 1024, 50 * 1024 * 1024)).toContain('50 MB limit');
  });

  it('range parsing: open, closed, suffix, unsatisfiable', () => {
    expect(parseRange(null, 100)).toBe('full');
    expect(parseRange('bytes=10-', 100)).toEqual({ start: 10, end: 99 });
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 });
    expect(parseRange('bytes=-5', 100)).toEqual({ start: 95, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseRange('bytes=50-40', 100)).toBe('unsatisfiable');
  });

  it('20 MB video: progress upload, drop resumes, range stream, checksum match', async () => {
    const { auth, env } = wired();
    const alice = await signup(auth, 'alice');
    const created = await auth.fetch(req('/groups', { token: alice.token, body: { name: 'Videos' } }));
    const { group } = (await created.json()) as { group: { roomCode: string } };
    const api = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://voidchat.test${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${alice.token}`, ...(init.headers as Record<string, string> || {}) },
    }), env as never);
    expect((await api('/api/group-open', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomCode: group.roomCode }),
    })).status).toBe(200);

    const size = 20 * 1024 * 1024 + 12345; // 20 MB + ragged tail
    const video = makeVideo(size);
    const blob = new Blob([video as BlobPart], { type: 'video/mp4' });
    const uploadId = 'up-acceptance-20mb';

    // Fetch adapter: client manager -> worker router, with a
    // simulated network drop after 6 chunks on the first run.
    let chunkPosts = 0;
    let dropAfter = 6;
    const fetchFn = async (path: string, init: RequestInit) => {
      if (path.includes('/upload-chunk')) {
        chunkPosts += 1;
        if (chunkPosts > dropAfter) throw new ApiError('Network error during upload. Check connection.');
      }
      const res = await api(path, init);
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new ApiError(String(data.error || res.status), res.status);
      return data;
    };
    const progress: UploadProgress[] = [];
    await expect(uploadFileResumable({
      roomCode: group.roomCode, blob, name: 'long-video.mp4', type: 'video/mp4',
      uploadId, control: { paused: false, cancelled: false },
      onProgress: (p) => progress.push(p),
      fetchFn: fetchFn as never, sleepFn: async () => undefined, maxChunkRetries: 1,
    })).rejects.toThrow(/Network error/);
    const sentBeforeDrop = Math.max(...progress.map((p) => p.sentBytes));
    expect(sentBeforeDrop).toBe(6 * 1024 * 1024);

    // Resume: only the missing chunks travel again (not from zero).
    dropAfter = Number.POSITIVE_INFINITY;
    chunkPosts = 0;
    const progress2: UploadProgress[] = [];
    const result = await uploadFileResumable({
      roomCode: group.roomCode, blob, name: 'long-video.mp4', type: 'video/mp4',
      uploadId, control: { paused: false, cancelled: false },
      onProgress: (p) => progress2.push(p),
      fetchFn: fetchFn as never, sleepFn: async () => undefined,
    });
    const totalChunks = Math.ceil(size / (1024 * 1024));
    expect(chunkPosts).toBe(totalChunks - 6);
    expect(progress2[0].sentBytes).toBe(6 * 1024 * 1024); // resumed, not zero
    expect(progress2[progress2.length - 1].sentBytes).toBe(size);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Post it as a message with a caption.
    const post = await api(`/api/rooms/${group.roomCode}/post`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messageId: 'msg-acceptance-1', text: 'lambi video', attachment: { uploadId },
      }),
    });
    expect(post.status).toBe(200);
    const posted = (await post.json()) as { attachment: { ref: string; binary: boolean; size: number } };
    expect(posted.attachment.binary).toBe(true);
    expect(posted.attachment.size).toBe(size);
    const ref = posted.attachment.ref;

    // Streaming playback: a mid-file Range returns exactly those bytes.
    const rangeRes = await api(`/api/rooms/${group.roomCode}/attachment-stream?ref=${ref}`, {
      headers: { Range: 'bytes=1000000-1999999' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 1000000-1999999/${size}`);
    expect(rangeRes.headers.get('Accept-Ranges')).toBe('bytes');
    const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
    expect(rangeBytes.byteLength).toBe(1000000);
    expect(sha256(rangeBytes)).toBe(sha256(video.subarray(1000000, 2000000)));

    // Unsatisfiable range is a clean 416.
    const bad = await api(`/api/rooms/${group.roomCode}/attachment-stream?ref=${ref}`, {
      headers: { Range: `bytes=${size + 1}-` },
    });
    expect(bad.status).toBe(416);

    // Full download checksum matches the original file.
    const dl = await api(`/api/rooms/${group.roomCode}/attachment-stream?ref=${ref}&download=1`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('Content-Disposition')).toContain('attachment');
    const downloaded = new Uint8Array(await dl.arrayBuffer());
    expect(downloaded.byteLength).toBe(size);
    expect(sha256(downloaded)).toBe(sha256(video));

    // The same upload cannot be posted twice.
    const repost = await api(`/api/rooms/${group.roomCode}/post`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'msg-acceptance-2', text: '', attachment: { uploadId } }),
    });
    expect(repost.status).toBe(404);
  }, 60_000);

  it('over-limit and wrong-signature uploads are refused at init with real size', async () => {
    const { auth, env } = wired();
    const alice = await signup(auth, 'alice');
    const created = await auth.fetch(req('/groups', { token: alice.token, body: { name: 'G' } }));
    const { group } = (await created.json()) as { group: { roomCode: string } };
    const api = (path: string, body: unknown) => worker.fetch(new Request(`https://voidchat.test${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alice.token}` },
      body: JSON.stringify(body),
    }), env as never);
    await api('/api/group-open', { roomCode: group.roomCode });
    const head = Buffer.from(makeVideo(4096)).toString('base64');
    const tooBig = await api(`/api/rooms/${group.roomCode}/upload-init`, {
      uploadId: 'up-too-big-1', name: 'huge.mp4', size: 51 * 1024 * 1024,
      type: 'video/mp4', headBase64: head,
    });
    expect(tooBig.status).toBe(413);
    expect(((await tooBig.json()) as { error: string }).error).toContain('51.0 MB');
    const zipTooBig = await api(`/api/rooms/${group.roomCode}/upload-init`, {
      uploadId: 'up-too-big-2', name: 'a.zip', size: 26 * 1024 * 1024,
      type: 'application/zip', headBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64'),
    });
    expect(zipTooBig.status).toBe(413);
    const fake = await api(`/api/rooms/${group.roomCode}/upload-init`, {
      uploadId: 'up-fake-1', name: 'movie.mp4', size: 5 * 1024 * 1024,
      type: 'video/mp4', headBase64: Buffer.from([0x4d, 0x5a, 0x90, 0x00]).toString('base64'),
    });
    expect(fake.status).toBe(400);
    expect(((await fake.json()) as { error: string }).error).toContain('signature');
  });

  it('quota: reserve is idempotent, daily cap and release work', async () => {
    const { auth } = wired();
    const quota = (body: unknown) => auth.fetch(req('/quota', { body }));
    const big = 400 * 1024 * 1024;
    expect((await quota({ action: 'reserve', username: 'alice', uploadId: 'q1', bytes: big })).status).toBe(200);
    const dup = await quota({ action: 'reserve', username: 'alice', uploadId: 'q1', bytes: big });
    expect(dup.status).toBe(200);
    expect(((await dup.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    // 400 + 200 > 500 MB daily cap.
    expect((await quota({ action: 'reserve', username: 'alice', uploadId: 'q2', bytes: 200 * 1024 * 1024 })).status).toBe(413);
    await quota({ action: 'release', username: 'alice', uploadId: 'q1', bytes: big });
    expect((await quota({ action: 'reserve', username: 'alice', uploadId: 'q2', bytes: 200 * 1024 * 1024 })).status).toBe(200);
    await quota({ action: 'commit', username: 'alice', uploadId: 'q2', bytes: 200 * 1024 * 1024 });
    await quota({ action: 'refund', username: 'alice', uploadId: 'q2', bytes: 200 * 1024 * 1024 });
    const again = await quota({ action: 'refund', username: 'alice', uploadId: 'q2', bytes: 200 * 1024 * 1024 });
    expect(((await again.json()) as { committed: number }).committed).toBe(0);
  });

  it('encrypted ad-hoc rooms refuse chunked upload (3 MB E2E stays)', async () => {
    const room = new RoomDurableObject(fakeState().state as never, {});
    await room.fetch(req('/init', { body: { roomCode: 'E2EROOM1', mode: 'private' } }));
    const res = await room.fetch(req('/upload-init', {
      headers: { 'X-Username': 'alice' },
      body: { uploadId: 'up-e2e-1', name: 'v.mp4', size: 10 * 1024 * 1024, type: 'video/mp4', headBase64: Buffer.from(makeVideo(64)).toString('base64') },
    }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('cloud chat');
  });

  it('attach UI shows the tiered limit before picking; progress UI exists', () => {
    const input = readFileSync('src/client/components/MessageInput.tsx', 'utf8');
    expect(input).toContain('video up to 50 MB, other files up to 25 MB');
    expect(input).toContain('maximum 3 MB in encrypted rooms');
    const chat = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(chat).toContain('role="progressbar"');
    expect(chat).toContain("onControlUpload(msg.id, 'pause')");
    expect(chat).toContain("onControlUpload(msg.id, 'resume')");
    const preview = readFileSync('src/client/components/AttachmentPreview.tsx', 'utf8');
    expect(preview).toContain('poster={attachment.posterDataUrl}');
    expect(preview).toContain('attachment.streamUrl');
  });
});
