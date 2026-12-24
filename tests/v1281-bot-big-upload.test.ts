import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import worker from '../worker/index.ts';

// v1.2.85: bot API chunked/resumable big-file uploads. Same limits
// and checks as the app (video 50 MB / other 25 MB cloud, encrypted
// rooms refuse), scope gated at every step, idempotent final send,
// old 3 MB inline path unchanged. Real worker router + both DOs.

let seq = 0;
function harness() {
  seq += 1;
  const suffix = String(seq);
  const rooms = new Map<string, RoomDurableObject>();
  const env: Record<string, unknown> = {
    ACCOUNTS: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (r: Request) => auth.fetch(r) }),
    },
    ROOMS: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        fetch: (r: Request) => {
          if (!rooms.has(id)) rooms.set(id, new RoomDurableObject(fakeState().state as never, env));
          return rooms.get(id)!.fetch(r);
        },
      }),
    },
  };
  const auth = new AuthDurableObject(fakeState().state as never, env as never);
  const call = (path: string, opts: {
    method?: string; body?: unknown; rawBody?: Uint8Array; token?: string;
    headers?: Record<string, string>;
  } = {}) => worker.fetch(new Request(`https://voidchat.test${path}`, {
    method: opts.method || (opts.body || opts.rawBody ? 'POST' : 'GET'),
    headers: {
      ...(opts.rawBody ? { 'Content-Type': 'application/octet-stream' } : { 'Content-Type': 'application/json' }),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers || {}),
    },
    body: opts.rawBody ? (opts.rawBody as BodyInit)
      : opts.body ? JSON.stringify(opts.body) : undefined,
  }), env as never);
  const signup = async (name: string) => {
    const username = `${name}${suffix}`;
    const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
    return { username, token: ((await res.json()) as { token: string }).token };
  };
  const personal = async (me: { token: string }, other: string) => {
    const res = await call('/api/personal', { token: me.token, body: { other } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { roomCode: string }).roomCode;
  };
  const createBot = async (owner: { token: string }, conversations: string[]) => {
    const res = await call('/api/bots', { token: owner.token, body: { name: 'Agent', conversations } });
    expect(res.status).toBe(201);
    return ((await res.json()) as { token: string }).token;
  };
  return { call, signup, personal, createBot, rooms, env };
}

function makeVideo(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0, 0, 0, 24], 0);
  bytes.set([...'ftypisom'].map((c) => c.charCodeAt(0)), 4);
  for (let i = 16; i < size; i += 1) bytes[i] = (i * 31 + (i >> 8)) % 251;
  return bytes;
}
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const CHUNK = 1024 * 1024;

describe('v1.2.85 bot chunked upload', () => {
  it('file over 3 MB uploads in chunks, resumes, completes, sends once', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const bot = await h.createBot(alice, [room]);
    const size = 5 * CHUNK + 12345; // > 3 MB inline cap, ragged tail
    const video = makeVideo(size);
    const uploadId = 'botup-test-0001';
    const init = () => h.call(`/api/v1/conversations/${room}/uploads`, {
      token: bot,
      body: {
        uploadId, name: 'film.mp4', size, type: 'video/mp4',
        headBase64: Buffer.from(video.subarray(0, 4096)).toString('base64'),
      },
    });
    const sendChunk = (index: number, hash?: string) => {
      const part = video.subarray(index * CHUNK, Math.min(size, (index + 1) * CHUNK));
      return h.call(`/api/v1/conversations/${room}/uploads/${uploadId}/chunks/${index}`, {
        token: bot, rawBody: part,
        headers: { 'X-Chunk-Sha256': hash ?? sha256(part) },
      });
    };

    const first = await init();
    expect(first.status).toBe(200);
    const firstData = (await first.json()) as any;
    expect(firstData).toMatchObject({ uploadId, chunkSize: CHUNK, chunks: 6, state: 'open' });
    expect(firstData.received).toEqual([false, false, false, false, false, false]);

    expect((await sendChunk(0)).status).toBe(200);
    expect((await sendChunk(1)).status).toBe(200);
    // Wrong checksum is refused, chunk not stored.
    const badHash = await sendChunk(2, '0'.repeat(64));
    expect(badHash.status).toBe(400);

    // Resume: same uploadId reports held chunks, quota not double-counted.
    const resumed = await init();
    expect(resumed.status).toBe(200);
    const resumedData = (await resumed.json()) as any;
    expect(resumedData.resumed).toBe(true);
    expect(resumedData.received).toEqual([true, true, false, false, false, false]);
    expect(resumedData.receivedBytes).toBe(2 * CHUNK);

    const status = await h.call(`/api/v1/conversations/${room}/uploads/${uploadId}`, { token: bot });
    expect(((await status.json()) as any).receivedBytes).toBe(2 * CHUNK);

    // Complete too early: 409 with the missing list.
    const early = await h.call(`/api/v1/conversations/${room}/uploads/${uploadId}/complete`, {
      token: bot, body: {},
    });
    expect(early.status).toBe(409);
    expect(((await early.json()) as any).missing).toEqual([2, 3, 4, 5]);

    for (const i of [2, 3, 4, 5]) expect((await sendChunk(i)).status).toBe(200);
    const manifest = sha256(new TextEncoder().encode(
      Array.from({ length: 6 }, (_, i) =>
        sha256(video.subarray(i * CHUNK, Math.min(size, (i + 1) * CHUNK)))).join('')));
    const complete = await h.call(`/api/v1/conversations/${room}/uploads/${uploadId}/complete`, {
      token: bot, body: { sha256: manifest },
    });
    expect(complete.status).toBe(200);
    const completeData = (await complete.json()) as any;
    expect(completeData.sha256).toBe(manifest);
    expect(completeData.attachment).toMatchObject({ name: 'film.mp4', size, type: 'video/mp4' });

    // Final send consumes the upload, idempotently.
    const send = (key: string) => h.call(`/api/v1/conversations/${room}/files`, {
      token: bot, headers: { 'Idempotency-Key': key },
      body: { uploadId, caption: 'badi film' },
    });
    const sent = await send('big-file-key-001');
    expect(sent.status).toBe(201);
    const sentData = (await sent.json()) as any;
    expect(sentData.message.attachment).toMatchObject({ name: 'film.mp4', size });
    const replay = await send('big-file-key-001');
    expect(replay.status).toBe(201);
    expect(replay.headers.get('Idempotent-Replay')).toBe('true');
    expect(((await replay.json()) as any).message.id).toBe(sentData.message.id);
    // A fresh key cannot re-send the consumed upload.
    const again = await send('big-file-key-002');
    expect(again.status).toBe(404);
    expect(((await again.json()) as any).error.code).toBe('upload_not_found');

    const read = await h.call(`/api/v1/conversations/${room}/messages`, { token: bot });
    const msgs = ((await read.json()) as any).messages;
    const filmMsgs = msgs.filter((m: any) => m.attachment?.name === 'film.mp4');
    expect(filmMsgs).toHaveLength(1);
    expect(filmMsgs[0].attachment.size).toBe(size);
  }, 60_000);

  it('scope gate at every step: unapproved conversation denied throughout', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const carol = await h.signup('carol');
    const approved = await h.personal(alice, bob.username);
    const other = await h.personal(alice, carol.username);
    const bot = await h.createBot(alice, [approved]);
    const video = makeVideo(CHUNK + 10);
    const uploadId = 'botup-scope-001';
    const steps = [
      h.call(`/api/v1/conversations/${other}/uploads`, {
        token: bot,
        body: {
          uploadId, name: 'film.mp4', size: video.length, type: 'video/mp4',
          headBase64: Buffer.from(video.subarray(0, 4096)).toString('base64'),
        },
      }),
      h.call(`/api/v1/conversations/${other}/uploads/${uploadId}/chunks/0`, {
        token: bot, rawBody: video.subarray(0, CHUNK),
      }),
      h.call(`/api/v1/conversations/${other}/uploads/${uploadId}`, { token: bot }),
      h.call(`/api/v1/conversations/${other}/uploads/${uploadId}/complete`, { token: bot, body: {} }),
      h.call(`/api/v1/conversations/${other}/uploads/${uploadId}/abort`, { token: bot, body: {} }),
      h.call(`/api/v1/conversations/${other}/files`, {
        token: bot, headers: { 'Idempotency-Key': 'scope-file-001' },
        body: { uploadId, caption: 'sneak' },
      }),
    ];
    for (const pending of steps) {
      const res = await pending;
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error.code).toBe('conversation_not_approved');
    }
  });

  it('wrong type, over-limit and encrypted room refused with real reason', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const bot = await h.createBot(alice, [room]);
    const init = (body: Record<string, unknown>) =>
      h.call(`/api/v1/conversations/${room}/uploads`, { token: bot, body });

    const fake = await init({
      uploadId: 'botup-fake-0001', name: 'movie.mp4', size: 5 * CHUNK, type: 'video/mp4',
      headBase64: Buffer.from([0x4d, 0x5a, 0x90, 0x00]).toString('base64'),
    });
    expect(fake.status).toBe(400);
    expect(((await fake.json()) as any).error.message).toContain('signature');

    const head = Buffer.from(makeVideo(4096)).toString('base64');
    const tooBigVideo = await init({
      uploadId: 'botup-big-00001', name: 'huge.mp4', size: 51 * CHUNK, type: 'video/mp4', headBase64: head,
    });
    expect(tooBigVideo.status).toBe(413);
    const tooBigData = (await tooBigVideo.json()) as any;
    expect(tooBigData.error.code).toBe('file_too_large');
    expect(tooBigData.error.message).toContain('50 MB limit');

    const tooBigZip = await init({
      uploadId: 'botup-big-00002', name: 'a.zip', size: 26 * CHUNK, type: 'application/zip',
      headBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64'),
    });
    expect(tooBigZip.status).toBe(413);
    expect(((await tooBigZip.json()) as any).error.message).toContain('25 MB limit');

    // Encrypted ad-hoc room: chunked upload refused, 3 MB inline stays.
    const adhoc = new RoomDurableObject(fakeState().state as never, h.env);
    h.rooms.set('E2EBOTROOM1', adhoc);
    await adhoc.fetch(req('/init', { body: { roomCode: 'E2EBOTROOM1', mode: 'private' } }));
    const e2eBot = await h.createBot(alice, ['E2EBOTROOM1']);
    const e2e = await h.call('/api/v1/conversations/E2EBOTROOM1/uploads', {
      token: e2eBot,
      body: {
        uploadId: 'botup-e2e-00001', name: 'film.mp4', size: 5 * CHUNK, type: 'video/mp4', headBase64: head,
      },
    });
    expect(e2e.status).toBe(400);
    expect(((await e2e.json()) as any).error.message).toContain('cloud chat');
  });

  it('abort frees the upload; inline 3 MB path still works', async () => {
    const h = harness();
    const alice = await h.signup('alice');
    const bob = await h.signup('bob');
    const room = await h.personal(alice, bob.username);
    const bot = await h.createBot(alice, [room]);
    const video = makeVideo(CHUNK + 10);
    const uploadId = 'botup-abort-001';
    expect((await h.call(`/api/v1/conversations/${room}/uploads`, {
      token: bot,
      body: {
        uploadId, name: 'film.mp4', size: video.length, type: 'video/mp4',
        headBase64: Buffer.from(video.subarray(0, 4096)).toString('base64'),
      },
    })).status).toBe(200);
    expect((await h.call(`/api/v1/conversations/${room}/uploads/${uploadId}/chunks/0`, {
      token: bot, rawBody: video.subarray(0, CHUNK),
    })).status).toBe(200);
    const abort = await h.call(`/api/v1/conversations/${room}/uploads/${uploadId}/abort`, {
      token: bot, body: {},
    });
    expect(abort.status).toBe(200);
    const status = await h.call(`/api/v1/conversations/${room}/uploads/${uploadId}`, { token: bot });
    expect(status.status).toBe(404);
    expect(((await status.json()) as any).error.code).toBe('upload_not_found');

    const content = Buffer.from('# Report\ninline ab bhi chalta hai\n');
    const inline = await h.call(`/api/v1/conversations/${room}/files`, {
      token: bot, headers: { 'Idempotency-Key': 'inline-key-0001' },
      body: {
        name: 'report.md', type: 'text/markdown', size: content.length,
        dataBase64: content.toString('base64'), caption: 'inline',
      },
    });
    expect(inline.status).toBe(201);
  });

  it('docs cover chunked upload; version is 1.2.86 everywhere', () => {
    const api = readFileSync('docs/API.md', 'utf8');
    for (const needle of [
      '/uploads', 'chunks/{index}', 'X-Chunk-Sha256', 'upload_not_found',
      'file_too_large', '50 MB', '1.2.86',
    ]) expect(api).toContain(needle);
    const uploads = readFileSync('docs/UPLOADS.md', 'utf8');
    expect(uploads).toContain('Bot/agent API (chunked)');
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.86'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.86"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.86');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8')).toContain("version: '1.2.86'");
  });
});
