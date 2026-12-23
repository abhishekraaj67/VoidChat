/**
 * Single source of truth for attachment file types (client, server,
 * inbound sanitize). Validation is extension + declared MIME +
 * file signature: browser MIME alone is unreliable (a VP9 WEBM
 * reports video/webm, an .md often reports ''), so the signature
 * of the actual bytes decides, and the error names the real reason.
 */

export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024; // 3 MB

/** ext -> canonical MIME stored with the attachment. */
export const FILE_TYPE_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', svg: 'image/svg+xml', heic: 'image/heic',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  aac: 'audio/aac', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv', rtf: 'application/rtf',
  odt: 'application/vnd.oasis.opendocument.text',
  json: 'application/json', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml',
  html: 'text/html', css: 'text/css', js: 'text/javascript', ts: 'text/typescript',
  py: 'text/x-python', sql: 'application/sql', log: 'text/plain',
  zip: 'application/zip', rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed', tar: 'application/x-tar', gz: 'application/gzip',
};

/** Extra declared MIMEs browsers/OSes legitimately report per ext. */
const MIME_ALIASES: Record<string, string[]> = {
  wav: ['audio/x-wav', 'audio/wave'],
  m4a: ['audio/x-m4a', 'audio/m4a', 'video/mp4'],
  mp4: ['audio/mp4', 'application/mp4'],
  mov: ['video/mp4'],
  ogg: ['application/ogg', 'video/ogg'],
  webm: ['audio/webm'],
  md: ['text/plain', 'text/x-markdown'],
  csv: ['application/vnd.ms-excel', 'text/plain'],
  json: ['text/json', 'text/plain'],
  xml: ['text/xml', 'text/plain'],
  yaml: ['application/x-yaml', 'text/x-yaml', 'text/plain'],
  yml: ['application/x-yaml', 'text/x-yaml', 'text/plain'],
  html: ['text/plain'],
  js: ['application/javascript', 'text/plain'],
  ts: ['video/mp2t', 'text/plain'],
  py: ['text/x-script.python', 'text/plain'],
  sql: ['text/x-sql', 'text/plain'],
  log: ['text/x-log'],
  zip: ['application/x-zip-compressed'],
  rar: ['application/x-rar-compressed'],
  gz: ['application/x-gzip'],
  tar: ['application/x-gtar'],
  rtf: ['text/rtf'],
  aac: ['audio/x-aac'],
  flac: ['audio/x-flac'],
  mkv: ['video/x-mkv'],
  avi: ['video/avi'],
};

export const ALLOWED_ATTACHMENT_MIME_TYPES: string[] = [
  ...new Set([
    ...Object.values(FILE_TYPE_BY_EXT),
    ...Object.values(MIME_ALIASES).flat(),
    'audio/webm', 'video/ogg',
  ]),
];

export const SUPPORTED_FORMATS_LABEL =
  'Images (JPG, PNG, WEBP, GIF, SVG, HEIC), audio (MP3, WAV, OGG, M4A, AAC, FLAC), ' +
  'video (MP4, WEBM, MOV, MKV, AVI), documents (PDF, TXT, MD, DOCX, XLSX, PPTX, CSV, RTF, ODT), ' +
  'data/code (JSON, XML, YAML, HTML, CSS, JS, TS, PY, SQL, LOG), archives (ZIP, RAR, 7Z, TAR, GZ). Max 3 MB.';

export function fileExt(name: string): string {
  const base = name.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

const startsWith = (b: Uint8Array, sig: number[], off = 0) =>
  sig.every((v, i) => b[off + i] === v);
const ascii = (b: Uint8Array, s: string, off = 0) =>
  [...s].every((c, i) => b[off + i] === c.charCodeAt(0));

const TEXT_EXTS = new Set(['txt', 'md', 'csv', 'json', 'xml', 'yaml', 'yml', 'html', 'css', 'js', 'ts', 'py', 'sql', 'log', 'svg', 'rtf']);

/** Signature check on the first bytes. Text types: no NUL bytes. */
export function signatureMatches(ext: string, b: Uint8Array): boolean {
  if (b.length === 0) return false;
  switch (ext) {
    case 'jpg': case 'jpeg': return startsWith(b, [0xff, 0xd8, 0xff]);
    case 'png': return startsWith(b, [0x89, 0x50, 0x4e, 0x47]);
    case 'gif': return ascii(b, 'GIF8');
    case 'webp': return ascii(b, 'RIFF') && ascii(b, 'WEBP', 8);
    case 'wav': return ascii(b, 'RIFF') && ascii(b, 'WAVE', 8);
    case 'avi': return ascii(b, 'RIFF') && ascii(b, 'AVI ', 8);
    case 'pdf': return ascii(b, '%PDF');
    case 'mp3': return ascii(b, 'ID3') || startsWith(b, [0xff, 0xfb]) || startsWith(b, [0xff, 0xf3]) || startsWith(b, [0xff, 0xf2]);
    case 'ogg': return ascii(b, 'OggS');
    case 'flac': return ascii(b, 'fLaC');
    case 'aac': return startsWith(b, [0xff, 0xf1]) || startsWith(b, [0xff, 0xf9]) || ascii(b, 'ADIF');
    case 'webm': case 'mkv': return startsWith(b, [0x1a, 0x45, 0xdf, 0xa3]); // EBML (VP8/VP9/AV1)
    case 'mp4': case 'm4a': case 'mov': case 'heic': return ascii(b, 'ftyp', 4);
    case 'zip': case 'docx': case 'xlsx': case 'pptx': case 'odt':
      return startsWith(b, [0x50, 0x4b, 0x03, 0x04]) || startsWith(b, [0x50, 0x4b, 0x05, 0x06]);
    case 'gz': return startsWith(b, [0x1f, 0x8b]);
    case 'rar': return startsWith(b, [0x52, 0x61, 0x72, 0x21]);
    case '7z': return startsWith(b, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
    case 'tar': return ascii(b, 'ustar', 257) || b.length > 512;
    default:
      if (TEXT_EXTS.has(ext)) return !b.subarray(0, 4096).includes(0);
      return false;
  }
}

export type FileTypeVerdict =
  | { ok: true; ext: string; mime: string }
  | { ok: false; error: string };

/**
 * Validate by extension + declared MIME + signature. Declared MIME
 * may be empty (common for .md/.py) — signature then decides. A
 * declared MIME that contradicts the extension is named in the error.
 */
export function validateFileType(name: string, declaredMime: string, head: Uint8Array): FileTypeVerdict {
  const ext = fileExt(name);
  const canonical = FILE_TYPE_BY_EXT[ext];
  if (!canonical) {
    return { ok: false, error: `".${ext || '?'}" files are not supported. Supported: ${SUPPORTED_FORMATS_LABEL}` };
  }
  const declared = (declaredMime || '').split(';')[0].trim().toLowerCase();
  const mimeOk = !declared || declared === 'application/octet-stream' ||
    declared === canonical || (MIME_ALIASES[ext] || []).includes(declared);
  if (!mimeOk) {
    return { ok: false, error: `File type mismatch: "${name}" is .${ext} but the browser reports ${declared}. Rename it correctly or convert it first.` };
  }
  if (!signatureMatches(ext, head)) {
    return { ok: false, error: `"${name}" does not look like a real .${ext} file (signature check failed). It may be corrupt or renamed from another format.` };
  }
  // Voice-note WEBM is audio; keep audio/webm when declared so.
  const mime = ext === 'webm' && declared === 'audio/webm' ? 'audio/webm' : canonical;
  return { ok: true, ext, mime };
}
