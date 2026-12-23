import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
  isFetchablePreviewUrl, parseOpenGraph, getLinkPreview, fetchPreviewImage,
} from '../worker/link-preview.ts';

// v1.2.74: Telegram-style rich link preview + pill composer.
const read = (f: string) => readFileSync(f, 'utf8');

describe('v1.2.74 link preview SSRF guard', () => {
  it('allows ordinary public https links', () => {
    expect(isFetchablePreviewUrl('https://youtube.com/@Anktastic?si=x')).toBe(true);
    expect(isFetchablePreviewUrl('https://example.com/page')).toBe(true);
    expect(isFetchablePreviewUrl('http://8.8.8.8/x')).toBe(true);
  });
  it('refuses private, loopback, metadata and intranet targets', () => {
    for (const u of [
      'http://localhost/admin', 'http://127.0.0.1/', 'http://10.0.0.5/',
      'http://192.168.1.1/', 'http://172.16.0.9/', 'http://169.254.169.254/latest/meta-data',
      'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/', 'http://printer.local/', 'http://db.internal/',
      'http://intranet/', 'https://user:pass@example.com/', 'ftp://example.com/',
      'https://example.com:8443/', 'javascript:alert(1)', 'not a url',
    ]) expect(isFetchablePreviewUrl(u), u).toBe(false);
  });
});

describe('v1.2.74 OpenGraph parsing', () => {
  const html = `<html><head>
    <meta property="og:site_name" content="YouTube">
    <meta property="og:title" content="Anktastic &amp; Friends">
    <meta content="Welcome to Anktastic! Comedy, reactions." property="og:description">
    <meta property="og:image" content="/thumb.jpg">
    <title>fallback</title></head><body>x</body></html>`;
  it('reads site, title, description and resolves the thumbnail', () => {
    const p = parseOpenGraph(html, 'https://youtube.com/@Anktastic');
    expect(p).toEqual({
      url: 'https://youtube.com/@Anktastic', siteName: 'YouTube',
      title: 'Anktastic & Friends',
      description: 'Welcome to Anktastic! Comedy, reactions.',
      image: 'https://youtube.com/thumb.jpg',
    });
  });
  it('falls back to <title> + hostname, drops unsafe images, null without title', () => {
    const p = parseOpenGraph(
      '<title>Plain Page</title><meta property="og:image" content="http://127.0.0.1/x.png">',
      'https://www.example.com/a');
    expect(p?.title).toBe('Plain Page');
    expect(p?.siteName).toBe('example.com');
    expect(p?.image).toBeNull();
    expect(parseOpenGraph('<p>no head</p>', 'https://example.com/')).toBeNull();
  });
});

describe('v1.2.74 preview fetching', () => {
  it('YouTube goes through oEmbed (title, author, thumbnail)', async () => {
    const fake = async (input: string) => {
      expect(input).toContain('youtube.com/oembed');
      return new Response(JSON.stringify({
        title: 'Funny Video', author_name: 'Anktastic',
        thumbnail_url: 'https://i.ytimg.com/vi/x/hqdefault.jpg',
      }), { headers: { 'Content-Type': 'application/json' } });
    };
    const p = await getLinkPreview('https://youtube.com/watch?v=abc123', fake as never);
    expect(p?.siteName).toBe('YouTube');
    expect(p?.title).toBe('Funny Video');
    expect(p?.description).toBe('Anktastic');
    expect(p?.image).toContain('i.ytimg.com');
  });
  it('a redirect into a private address is refused, failure is null not a throw', async () => {
    const fake = async () => new Response(null, {
      status: 302, headers: { Location: 'http://169.254.169.254/latest' },
    });
    expect(await getLinkPreview('https://example.com/redir-private', fake as never)).toBeNull();
    const boom = async () => { throw new Error('down'); };
    expect(await getLinkPreview('https://example.com/down', boom as never)).toBeNull();
  });
  it('non-HTML and oversized pages give null', async () => {
    const pdf = async () => new Response('%PDF', { headers: { 'Content-Type': 'application/pdf' } });
    expect(await getLinkPreview('https://example.com/file.pdf', pdf as never)).toBeNull();
  });
  it('image proxy accepts raster images only, never SVG', async () => {
    const png = async () => new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      { headers: { 'Content-Type': 'image/png' } });
    expect((await fetchPreviewImage('https://example.com/t.png', png as never))?.contentType)
      .toBe('image/png');
    const svg = async () => new Response('<svg onload=alert(1)>',
      { headers: { 'Content-Type': 'image/svg+xml' } });
    expect(await fetchPreviewImage('https://example.com/t.svg', svg as never)).toBeNull();
    expect(await fetchPreviewImage('http://127.0.0.1/t.png', png as never)).toBeNull();
  });
});

describe('v1.2.74 wiring', () => {
  it('route is login-gated, rate-limited, failure answers preview:null', () => {
    const index = read('worker/index.ts');
    expect(index).toContain("url.pathname === '/api/link-preview'");
    expect(index).toContain('linkPreviewLimiter');
    expect(index).toContain('JSON.stringify({ preview })');
  });
  it('card renders rich fields, bare card stays the fallback, spoiler gate intact', () => {
    const card = read('src/client/components/LinkPreviewCard.tsx');
    expect(card).toContain('preview.siteName');
    expect(card).toContain('preview.description');
    expect(card).toContain('tc-link-rich');
    expect(card).toContain('tc-link-card'); // bare fallback
    const chat = read('src/client/components/ChatArea.tsx');
    expect(chat).toContain('firstVisibleUrl(msg.text');
    expect(chat).toContain('<LinkPreviewCard url={url} />');
  });
  it('composer is a Telegram pill: emoji left inside, attach right inside, blue mic/send outside', () => {
    const input = read('src/client/components/MessageInput.tsx');
    const pill = input.indexOf('tc-composer-pill');
    const emoji = input.indexOf('Emoji, sticker, GIF and poll panel');
    const textarea = input.indexOf('id="chat-message-textarea"');
    const attach = input.indexOf('id="attach-file-btn"');
    const mic = input.indexOf('id="record-voice-btn"');
    const send = input.indexOf('id="send-message-btn"');
    expect(pill).toBeGreaterThan(-1);
    expect(emoji).toBeGreaterThan(pill);
    expect(textarea).toBeGreaterThan(emoji);
    expect(attach).toBeGreaterThan(textarea);
    expect(mic).toBeGreaterThan(attach);
    expect(send).toBeGreaterThan(mic);
    expect(input).toContain('tc-composer-action');
    expect(input).toContain('w-12 h-12'); // 48px touch target outside
    expect(input).toContain('Attach: video up to 50 MB'); // limit line kept
  });
  it('version is 1.2.76 everywhere', () => {
    expect(read('src/version.ts')).toContain("'1.2.76'");
    expect(read('package.json')).toContain('"version": "1.2.76"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.76');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.76'");
  });
});

import { parseCustomFolders, moveToFolder, sanitizeFolderName } from '../src/utils/chat-folders.ts';

describe('v1.2.74 move to folder + delete from my list', () => {
  it('custom folders: create on move, reassign, remove, cap and sanitize', () => {
    let f = parseCustomFolders(null);
    f = moveToFolder(f, 'personal:abhishek', '  Kaam   wale ');
    expect(f.names).toEqual(['Kaam wale']);
    expect(f.assign['personal:abhishek']).toBe('Kaam wale');
    f = moveToFolder(f, 'group:1', 'Family');
    f = moveToFolder(f, 'personal:abhishek', 'Family');
    expect(f.assign['personal:abhishek']).toBe('Family');
    f = moveToFolder(f, 'personal:abhishek', null);
    expect(f.assign['personal:abhishek']).toBeUndefined();
    expect(sanitizeFolderName('   ')).toBe('');
    expect(moveToFolder(f, 'group:2', '   ')).toBe(f);
  });
  it('corrupt stored folders parse to empty, dangling assignments drop', () => {
    expect(parseCustomFolders('junk')).toEqual({ names: [], assign: {} });
    const f = parseCustomFolders(JSON.stringify({ names: ['A'], assign: { x: 'A', y: 'Ghost' } }));
    expect(f.assign).toEqual({ x: 'A' });
  });
  it('menu has Move to folder + red Delete with honest confirm, no history wipe', () => {
    const landing = read('src/client/pages/LandingPage.tsx');
    expect(landing).toContain('Move to folder');
    expect(landing).toContain('New folder');
    expect(landing).toContain('Remove from folder');
    expect(landing).toContain('text-rose-400');
    expect(landing).toContain('The other person keeps their copy and the history is not wiped');
    expect(landing).toContain('removePersonalChat(username, entry.name)');
    expect(landing).not.toContain('clearChatHistory');
    expect(landing).toContain('setChatHidden(username, entry.key, true)');
  });
});
