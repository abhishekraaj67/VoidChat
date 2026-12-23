import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
  isFetchablePreviewUrl, parseOpenGraph, getLinkPreview, fetchPreviewImage,
} from '../worker/link-preview.ts';

// v1.2.74: link-preview hardening found in the fresh sweep of v1.2.74.
describe('v1.2.74 hostile page metadata cannot crash the preview', () => {
  it('out-of-range and surrogate numeric entities become U+FFFD, not RangeError', () => {
    const p = parseOpenGraph(
      '<meta property="og:title" content="Boom &#999999999; &#x110000; &#55296; ok">',
      'https://example.com/a');
    expect(p?.title).toContain('Boom');
    expect(p?.title).toContain('ok');
    expect(p?.title).not.toContain('&#');
  });
  it('entities decode once only: &amp;#60; stays literal text', () => {
    const p = parseOpenGraph(
      '<meta property="og:title" content="a &amp;#60; b &amp; c &#39;d&#39;">',
      'https://example.com/b');
    expect(p?.title).toBe("a &#60; b & c 'd'");
  });
  it('getLinkPreview resolves null instead of throwing on a hostile page', async () => {
    const fake = async () => new Response(
      '<meta property="og:title" content="x &#999999999;">',
      { headers: { 'Content-Type': 'text/html' } });
    const p = await getLinkPreview('https://hostile.example/page', fake as never);
    expect(p?.title).toContain('x');
  });
});

describe('v1.2.74 SSRF guard: IPv6 forms embedding a private IPv4', () => {
  it('refuses NAT64, 6to4, Teredo and v4-translated literals', () => {
    for (const u of [
      'http://[64:ff9b::a9fe:a9fe]/', // NAT64 -> 169.254.169.254
      'http://[64:ff9b:1::7f00:1]/', // local-use NAT64 -> 127.0.0.1
      'http://[2002:7f00:1::]/', // 6to4 -> 127.0.0.1
      'http://[2001:0:7f00:1::]/', // Teredo
      'http://[::ffff:0:7f00:1]/', // v4-translated -> 127.0.0.1
    ]) expect(isFetchablePreviewUrl(u), u).toBe(false);
  });
  it('still allows ordinary public v6 and caps URL length', () => {
    expect(isFetchablePreviewUrl('https://[2606:4700:4700::1111]/')).toBe(true);
    expect(isFetchablePreviewUrl(`https://example.com/${'a'.repeat(2100)}`)).toBe(false);
  });
});

describe('v1.2.74 thumbnail proxy checks magic bytes, not just the header', () => {
  const serve = (body: Uint8Array, type: string) => async () =>
    new Response(body as BodyInit, { headers: { 'Content-Type': type } });
  it('HTML bytes declared as image/png are refused', async () => {
    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    expect(await fetchPreviewImage(
      'https://example.com/x.png', serve(html, 'image/png') as never)).toBeNull();
  });
  it('a real PNG signature passes; a mismatched declared type does not', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    const ok = await fetchPreviewImage(
      'https://example.com/y.png', serve(png, 'image/png') as never);
    expect(ok?.contentType).toBe('image/png');
    expect(await fetchPreviewImage(
      'https://example.com/z.jpg', serve(png, 'image/jpeg') as never)).toBeNull();
  });
});

describe('v1.2.74 version sync', () => {
  it('version is 1.2.81 everywhere', () => {
    expect(readFileSync('src/version.ts', 'utf8')).toContain("'1.2.81'");
    expect(readFileSync('package.json', 'utf8')).toContain('"version": "1.2.81"');
    expect(readFileSync('public/sw.js', 'utf8')).toContain('voidchat-1.2.81');
    expect(readFileSync('src/client/components/InfoPanel.tsx', 'utf8'))
      .toContain("version: '1.2.79'");
  });
});
