/**
 * Rich link previews (v1.2.71) — Telegram-style card data.
 *
 * The worker fetches OpenGraph metadata server-side so the viewer's
 * browser never talks to the linked site (no IP leak, CSP stays
 * img-src 'self': thumbnails come back through our own proxy route).
 *
 * SSRF posture: only http/https, no credentials, standard ports only,
 * localhost / *.local / *.internal and every private, loopback,
 * link-local, CGNAT, documentation and reserved IP literal (v4 + v6)
 * are refused, and every redirect hop is re-validated. A public name
 * that resolves to a private address (DNS rebinding) cannot be pinned
 * from a Worker fetch; Cloudflare's edge fetch does not route into
 * our own account internals, and the response is only ever parsed as
 * capped HTML / image bytes — never executed, never reflected raw.
 */

export interface LinkPreview {
  url: string;
  siteName: string;
  title: string;
  description: string;
  /** Absolute https/http image URL on the origin site, or null.
   *  Clients must load it via /api/link-preview/image, never direct. */
  image: string | null;
}

const FETCH_TIMEOUT_MS = 4_000;
const HTML_CAP_BYTES = 256 * 1024;
const IMAGE_CAP_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function ipv4Blocked(host: string): boolean | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((p) => Number(p) > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true; // this-net, private, loopback
  if (a === 169 && b === 254) return true; // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0) return true; // IETF special / TEST-NET-1-ish
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function ipv6Blocked(rawHost: string): boolean | null {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host.includes(':')) return null;
  if (host === '::' || host === '::1') return true;
  // IPv4-mapped / compatible tail, e.g. ::ffff:127.0.0.1
  const tail = host.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (tail && ipv4Blocked(tail[1])) return true;
  // URL parsing normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1.
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const hi = parseInt(mapped[1], 16); const lo = parseInt(mapped[2], 16);
    const v4 = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    if (ipv4Blocked(v4)) return true;
  }
  // Translation/embedding prefixes can carry a private IPv4 inside a
  // public-looking v6 literal (NAT64, local NAT64, 6to4, Teredo,
  // v4-translated) — refuse the prefix, previews never need them.
  if (host.startsWith('64:ff9b:') || host.startsWith('2002:') ||
      host.startsWith('2001:0:') || host.startsWith('::ffff:0:')) return true;
  const first = host.split(':')[0];
  const head = parseInt(first || '0', 16);
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((head & 0xff00) === 0xff00) return true; // multicast
  if (host.startsWith('2001:db8:') || host === '2001:db8::') return true; // documentation
  return false;
}

/** True only for a public http/https URL we may fetch server-side. */
export function isFetchablePreviewUrl(raw: string): boolean {
  if (raw.length > 2048) return false;
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '80' && u.port !== '443') return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return false;
  if (!host.includes('.') && !host.includes(':')) return false; // bare intranet name
  const v4 = ipv4Blocked(host);
  if (v4 !== null) return !v4;
  const v6 = ipv6Blocked(host);
  if (v6 !== null) return !v6;
  return true;
}

function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  };
  // One pass: "&amp;#60;" stays the literal text "&#60;", and an
  // out-of-range or surrogate numeric entity becomes U+FFFD instead
  // of throwing RangeError and 500-ing the whole preview route.
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff ||
          (cp >= 0xd800 && cp <= 0xdfff)) return '\uFFFD';
      return String.fromCodePoint(cp);
    }
    return named[body.toLowerCase()] ?? whole;
  });
}

function clean(s: string | undefined, cap: number): string {
  if (!s) return '';
  return decodeEntities(s).replace(/\s+/g, ' ').trim().slice(0, cap);
}

function metaContent(html: string, keys: string[]): string {
  for (const key of keys) {
    // <meta property="og:title" content="..."> in either attr order.
    const re = new RegExp(
      `<meta[^>]+(?:property|name)\\s*=\\s*["']${key.replace(/[:]/g, '\\:')}["'][^>]*>`, 'i');
    const tag = html.match(re)?.[0];
    const content = tag?.match(/content\s*=\s*["']([^"']*)["']/i)?.[1]
      ?? tag?.match(/content\s*=\s*([^\s>]+)/i)?.[1];
    if (content) return content;
  }
  return '';
}

/** Parse OG/Twitter/title metadata out of capped HTML. Pure; tested. */
export function parseOpenGraph(html: string, pageUrl: string): LinkPreview | null {
  const head = html.slice(0, HTML_CAP_BYTES);
  const title = clean(metaContent(head, ['og:title', 'twitter:title']), 200)
    || clean(head.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1], 200);
  if (!title) return null;
  const description = clean(
    metaContent(head, ['og:description', 'twitter:description', 'description']), 300);
  let siteName = clean(metaContent(head, ['og:site_name']), 80);
  if (!siteName) {
    try { siteName = new URL(pageUrl).hostname.replace(/^www\./, ''); } catch { siteName = ''; }
  }
  let image: string | null = null;
  const rawImage = clean(metaContent(head, ['og:image', 'og:image:url', 'twitter:image']), 2048);
  if (rawImage) {
    try {
      const resolved = new URL(rawImage, pageUrl).toString();
      if (isFetchablePreviewUrl(resolved)) image = resolved;
    } catch { image = null; }
  }
  return { url: pageUrl, siteName, title, description, image };
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Fetch following redirects manually so every hop is SSRF-checked. */
async function fetchGuarded(
  startUrl: string, fetchFn: FetchFn, accept: string,
): Promise<Response | null> {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isFetchablePreviewUrl(current)) return null;
    let res: Response;
    try {
      res = await fetchFn(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: accept,
          'User-Agent': 'VoidChat-LinkPreview/1.0 (+https://voidchat.bholu12.workers.dev)',
        },
      });
    } catch { return null; }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('Location');
      await res.body?.cancel().catch(() => undefined);
      if (!loc) return null;
      try { current = new URL(loc, current).toString(); } catch { return null; }
      continue;
    }
    return res;
  }
  return null;
}

async function readCapped(res: Response, cap: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get('Content-Length') || 0);
  if (Number.isFinite(declared) && declared > cap) return null;
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
  return merged;
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be',
]);

/** YouTube via oEmbed: reliable title/author/thumbnail without the
 *  consent-wall HTML YouTube serves to datacenter fetches. Channel
 *  URLs oEmbed cannot describe fall through to plain OG parsing. */
async function fetchYouTubePreview(url: string, fetchFn: FetchFn): Promise<LinkPreview | null> {
  const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
  let res: Response | null;
  try {
    res = await fetchFn(endpoint, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: 'application/json' },
    });
  } catch { return null; }
  if (!res || !res.ok) return null;
  const body = await readCapped(res, 64 * 1024);
  if (!body) return null;
  let data: { title?: unknown; author_name?: unknown; thumbnail_url?: unknown };
  try { data = JSON.parse(new TextDecoder().decode(body)); } catch { return null; }
  const title = clean(typeof data.title === 'string' ? data.title : '', 200);
  if (!title) return null;
  const author = clean(typeof data.author_name === 'string' ? data.author_name : '', 120);
  const thumb = typeof data.thumbnail_url === 'string' ? data.thumbnail_url : '';
  return {
    url,
    siteName: 'YouTube',
    title,
    description: author,
    image: thumb && isFetchablePreviewUrl(thumb) ? thumb : null,
  };
}

// Per-isolate cache: previews are public page metadata, shared across
// users is fine and keeps repeat links instant. Failures cache short
// so a transient outage does not pin the bare card for hours.
const cache = new Map<string, { at: number; value: LinkPreview | null }>();
const CACHE_OK_MS = 6 * 60 * 60 * 1000;
const CACHE_FAIL_MS = 10 * 60 * 1000;
const CACHE_MAX = 500;

export async function getLinkPreview(
  rawUrl: string, fetchFn: FetchFn = fetch, now: number = Date.now(),
): Promise<LinkPreview | null> {
  if (!isFetchablePreviewUrl(rawUrl)) return null;
  const hit = cache.get(rawUrl);
  if (hit && now - hit.at < (hit.value ? CACHE_OK_MS : CACHE_FAIL_MS)) return hit.value;

  let value: LinkPreview | null = null;
  try {
  let host = '';
  try { host = new URL(rawUrl).hostname.toLowerCase(); } catch { /* guarded above */ }
  if (YOUTUBE_HOSTS.has(host)) value = await fetchYouTubePreview(rawUrl, fetchFn);
  if (!value) {
    const res = await fetchGuarded(rawUrl, fetchFn, 'text/html,application/xhtml+xml');
    if (res && res.ok) {
      const type = (res.headers.get('Content-Type') || '').toLowerCase();
      if (type.includes('text/html') || type.includes('application/xhtml+xml')) {
        const body = await readCapped(res, HTML_CAP_BYTES);
        if (body) value = parseOpenGraph(new TextDecoder().decode(body), rawUrl);
      }
    }
  }
  } catch { value = null; }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(rawUrl, { at: now, value });
  return value;
}

const IMAGE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif',
]);

/** Thumbnail proxy bytes. SVG deliberately excluded (scriptable). */
export async function fetchPreviewImage(
  rawUrl: string, fetchFn: FetchFn = fetch,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  const res = await fetchGuarded(rawUrl, fetchFn, 'image/*');
  if (!res || !res.ok) return null;
  const contentType = (res.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.has(contentType)) return null;
  const bytes = await readCapped(res, IMAGE_CAP_BYTES);
  if (!bytes || bytes.byteLength === 0) return null;
  if (!imageMagicMatches(bytes, contentType)) return null;
  return { bytes, contentType };
}

/** Declared type must match the actual bytes — a hostile origin
 *  cannot get HTML/script bytes served from our origin as an image. */
function imageMagicMatches(b: Uint8Array, type: string): boolean {
  const at = (i: number) => b[i] ?? -1;
  const ascii = (from: number, text: string) =>
    [...text].every((c, i) => at(from + i) === c.charCodeAt(0));
  switch (type) {
    case 'image/jpeg': return at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
    case 'image/png':
      return at(0) === 0x89 && ascii(1, 'PNG') && at(4) === 0x0d && at(5) === 0x0a;
    case 'image/gif': return ascii(0, 'GIF87a') || ascii(0, 'GIF89a');
    case 'image/webp': return ascii(0, 'RIFF') && ascii(8, 'WEBP');
    case 'image/avif':
      return ascii(4, 'ftyp') && (ascii(8, 'avif') || ascii(8, 'avis') || ascii(8, 'mif1'));
    default: return false;
  }
}
