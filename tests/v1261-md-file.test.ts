import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeState, req } from './do-fake.ts';
import { AuthDurableObject } from '../worker/auth-do.ts';
import { RoomDurableObject } from '../worker/room-do.ts';
import { validateStoredAttachment } from '../worker/validation.ts';
import { validateFileType } from '../src/utils/file-types.ts';
import { MAX_MESSAGE_UNITS } from '../src/utils/message-text.ts';
import { MAX_TEXT_LENGTH } from '../src/hooks/payload-sanitize.ts';
import {
  isOverTextLimit, suggestSummary, markdownFileName,
  buildMarkdownAttachment, decodeTextDataUrl,
} from '../src/utils/long-text.ts';
import { parseMarkdown, parseMdInline, safeMdHref, inlineText } from '../src/utils/markdown.ts';

// v1.2.69 Batch B: the 2000-char message limit stays exactly as it
// is (owner decision 23 Dec 2026). Long text sends one-tap as a .md
// file with a summary caption; .md previews render safely (raw
// HTML/JS is literal text, never executed).

const report10k = (): string => {
  const head = '# Weekly Report\n\nSummary line for the caption.\n\n';
  const body = Array.from({ length: 120 }, (_, i) =>
    `## Section ${i + 1}\n\n- point one ${i}\n- point two\n\n| Metric | Value |\n| --- | ---: |\n| Users | ${100 + i} |\n\n\`\`\`js\nconst x = ${i};\n\`\`\`\n\nSee [docs](https://example.com/docs) for detail. Padding text to reach length. Lorem ipsum dolor sit amet.\n`).join('\n');
  return (head + body).slice(0, 10_000).padEnd(10_000, 'x');
};

describe('v1.2.69 limit unchanged, long text becomes a .md file', () => {
  it('2000 fits, 2001 does not — message limit untouched everywhere', () => {
    expect(MAX_MESSAGE_UNITS).toBe(2000);
    expect(MAX_TEXT_LENGTH).toBe(2000);
    expect(isOverTextLimit('x'.repeat(2000))).toBe(false);
    expect(isOverTextLimit('x'.repeat(2001))).toBe(true);
    expect(isOverTextLimit('x'.repeat(1990), true)).toBe(false);
    expect(isOverTextLimit('x'.repeat(1991), true)).toBe(true);
    const room = readFileSync('worker/room-do.ts', 'utf8');
    expect(room).toContain('Message too long (2000 characters max)');
    const input = readFileSync('src/client/components/MessageInput.tsx', 'utf8');
    expect(input).toContain('const MAX_CHAR_COUNT = 2000;');
    expect(input).toContain('Send as .md file');
    // Composer no longer truncates at 2000 (that silently ate reports).
    expect(input).not.toContain('truncateToBoundary(e.target.value, MAX_CHAR_COUNT)');
    expect(input).toContain('MAX_COMPOSER_UNITS');
  });

  it('10,000-char report: exact original bytes, valid .md, summary caption', () => {
    const text = report10k();
    expect(text).toHaveLength(10_000);
    const built = buildMarkdownAttachment(text, new Date(2026, 11, 23));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const att = built.attachment;
    expect(att.type).toBe('text/markdown');
    expect(att.name).toMatch(/\.md$/);
    expect(att.name).toContain('weekly-report');
    expect(att.name).toContain('2026-12-23');
    // Downloadable content is byte-for-byte the original text.
    const decoded = Buffer.from(att.dataUrl.split(',')[1], 'base64').toString('utf8');
    expect(decoded).toBe(text);
    expect(att.size).toBe(Buffer.byteLength(text, 'utf8'));
    // Passes the same gates a picked .md file passes.
    const head = new Uint8Array(Buffer.from(text.slice(0, 512), 'utf8'));
    expect(validateFileType(att.name, att.type, head).ok).toBe(true);
    expect(validateStoredAttachment({ ...att }).ok).toBe(true);
    // Caption suggestion is short and within the message limit.
    const caption = suggestSummary(text);
    expect(caption).toBe('Weekly Report');
    expect(caption.length).toBeLessThanOrEqual(2000);
    // Preview decode round-trips the start and flags truncation honestly.
    const preview = decodeTextDataUrl(att.dataUrl, 1024);
    expect(preview?.truncated).toBe(true);
    expect(text.startsWith(preview!.text.slice(0, 500))).toBe(true);
  });

  it('unicode report keeps exact bytes; filename stays safe', () => {
    const text = `# रिपोर्ट दिसंबर\n\n${'नमस्ते दुनिया। '.repeat(300)}`;
    const built = buildMarkdownAttachment(text, new Date(2026, 11, 23));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(Buffer.from(built.attachment.dataUrl.split(',')[1], 'base64').toString('utf8')).toBe(text);
    expect(built.attachment.name).not.toMatch(/[\\/]/);
    expect(markdownFileName('../../etc/passwd')).not.toContain('/');
    expect(suggestSummary('no heading here\nsecond line')).toBe('no heading here');
    expect(suggestSummary('')).toBe('Long message (Markdown file)');
  });

  it('over 3 MB text is refused with a split-it message (limit unchanged)', () => {
    const built = buildMarkdownAttachment('x'.repeat(3 * 1024 * 1024 + 1));
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.error).toContain('3 MB');
  });

  it('acceptance: 10k report posts to a stored chat and comes back exact', async () => {
    const auth = new AuthDurableObject(fakeState().state as never);
    const signup = async (username: string) => {
      const res = await auth.fetch(req('/signup', { body: { username, password: 'long-enough-password' } }));
      return ((await res.json()) as { token: string }).token;
    };
    await signup('alice'); await signup('bob');
    const env = { ACCOUNTS: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => auth.fetch(r) }) } };
    const room = new RoomDurableObject(fakeState().state as never, env);
    await room.fetch(req('/init', { body: { roomCode: 'MDREPORT01', mode: 'private', allowedUsers: ['alice', 'bob'], persistent: true } }));

    const text = report10k();
    const built = buildMarkdownAttachment(text, new Date(2026, 11, 23));
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const post = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'msg-md-0001', text: suggestSummary(text), attachment: built.attachment, timestamp: Date.now() },
    }));
    expect(post.status).toBe(200);

    // The same 10k as a plain message is still refused: limit unchanged.
    const plain = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'msg-md-0002', text, timestamp: Date.now() },
    }));
    expect(plain.status).toBe(413);
    const plain2001 = await room.fetch(req('/post', {
      headers: { 'X-Username': 'alice' },
      body: { messageId: 'msg-md-0003', text: 'y'.repeat(2001), timestamp: Date.now() },
    }));
    expect(plain2001.status).toBe(413);

    const history = await (await room.fetch(req('/history', { headers: { 'X-Username': 'bob' } }))).json() as {
      messages: Array<{ messageId: string; plainText: string; attachment?: { name: string; size: number; type: string; ref: string; chunks: number } }>;
    };
    const msg = history.messages.find((m) => m.messageId === 'msg-md-0001');
    expect(msg?.plainText).toBe('Weekly Report');
    expect(msg?.attachment?.name).toBe(built.attachment.name);
    expect(msg?.attachment?.type).toBe('text/markdown');
    expect(msg?.attachment?.size).toBe(built.attachment.size);

    // Receiver downloads the attachment: exact original content.
    const attRes = await room.fetch(req(
      `/attachment?ref=${encodeURIComponent(msg!.attachment!.ref)}&chunks=${msg!.attachment!.chunks}`,
      { headers: { 'X-Username': 'bob' } }));
    expect(attRes.status).toBe(200);
    const attJson = await attRes.json() as { dataUrl: string };
    expect(Buffer.from(attJson.dataUrl.split(',')[1], 'base64').toString('utf8')).toBe(text);
  });
});

describe('v1.2.69 safe Markdown preview', () => {
  it('renders heading, list, table, code block, link, quote, task list', () => {
    const blocks = parseMarkdown([
      '# Title', '', 'Intro **bold** and *italic* and `code`.', '',
      '- one', '- [x] done', '  - nested', '', '1. first', '2. second', '',
      '| A | B |', '| :- | -: |', '| 1 | 2 |', '',
      '```js', 'const a = 1;', '```', '',
      '> quoted', '', '---', '', '[site](https://example.com) and https://example.org/x.',
    ].join('\n'));
    const kinds = blocks.map((b) => b.kind);
    expect(kinds).toEqual(['heading', 'paragraph', 'list', 'list', 'table', 'code', 'quote', 'hr', 'paragraph']);
    const table = blocks.find((b) => b.kind === 'table');
    expect(table?.kind === 'table' && table.align).toEqual(['left', 'right']);
    expect(table?.kind === 'table' && inlineText(table.rows[0][1])).toBe('2');
    const list = blocks.find((b) => b.kind === 'list');
    expect(list?.kind === 'list' && list.items[1].checked).toBe(true);
    expect(list?.kind === 'list' && list.items[1].sub[0]?.kind).toBe('list');
    const code = blocks.find((b) => b.kind === 'code');
    expect(code?.kind === 'code' && code.text).toBe('const a = 1;');
    const para = blocks[blocks.length - 1];
    expect(para.kind === 'paragraph' && para.children.some((n) => n.kind === 'link')).toBe(true);
  });

  it('script tag / onerror / javascript: link NEVER become markup', () => {
    const evil = [
      '# Hi', '',
      '<script>alert(1)</script>', '',
      '<img src=x onerror="alert(2)">', '',
      '[click](javascript:alert(3)) and [ok](https://example.com)', '',
      '![tracker](https://evil.example/pixel.png)', '',
      '<a href="https://example.com" onclick="alert(4)">raw</a>',
    ].join('\n');
    const blocks = parseMarkdown(evil);
    const json = JSON.stringify(blocks);
    // No node carries raw HTML; the tags survive only as text content.
    expect(json).toContain('<script>alert(1)</script>');
    const links: string[] = [];
    const walk = (nodes: ReturnType<typeof parseMdInline>) => {
      for (const n of nodes) {
        if (n.kind === 'link') links.push(n.href);
        if ('children' in n) walk(n.children);
      }
    };
    for (const b of blocks) {
      if ('children' in b && Array.isArray(b.children)) walk(b.children as never);
    }
    expect(links).not.toContain('javascript:alert(3)');
    expect(links.every((h) => h.startsWith('https://'))).toBe(true);
    // Image became a link+alt, never an <img> node (no IP leak).
    expect(json).not.toContain('"kind":"image"');
    expect(safeMdHref('javascript:alert(1)')).toBeNull();
    expect(safeMdHref('data:text/html,<script>')).toBeNull();
    expect(safeMdHref('//evil.example')).toBeNull();
    expect(safeMdHref('https://example.com')).toBe('https://example.com');
    // Renderer path has no raw-HTML sink at all.
    for (const f of ['src/client/components/AttachmentPreview.tsx', 'src/utils/markdown.ts', 'src/client/components/ChatArea.tsx']) {
      expect(readFileSync(f, 'utf8'), f).not.toContain('dangerouslySetInnerHTML');
    }
  });

  it('hostile nesting/floods cannot crash or hang the preview', () => {
    expect(() => parseMarkdown(`${'>'.repeat(5000)} hi`)).not.toThrow();
    expect(() => parseMarkdown(
      Array.from({ length: 2000 }, (_, i) => `${' '.repeat(i * 2)}- x`).join('\n'))).not.toThrow();
    const t0 = Date.now();
    parseMdInline(`${'['.repeat(30000)}${']('.repeat(30000)}`);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('work-file previews: filename visible, honest no-preview notes', () => {
    const chat = readFileSync('src/client/components/ChatArea.tsx', 'utf8');
    expect(chat).toContain('<AttachmentPreview attachment={attachment} />');
    // Filename one line, truncated, full name in title (compact
    // card since v1.2.77); download keeps the exact name.
    expect(chat).toContain('truncate" title={attachment.name}');
    expect(chat).toContain('download={attachment.name');
    const preview = readFileSync('src/client/components/AttachmentPreview.tsx', 'utf8');
    expect(preview).toContain('Preview PDF');
    expect(preview).toContain('No in-chat preview for');
    expect(preview).toContain('never runs in chat'); // .html as text
    expect(preview).toContain('cannot play'); // MKV/AVI/FLAC honesty
    expect(preview).toContain('data-md-preview');
  });
});
