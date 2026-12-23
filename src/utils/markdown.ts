/**
 * Safe Markdown subset parser (v1.2.61) for in-chat .md previews.
 *
 * Security contract: the parser NEVER produces raw-HTML nodes. Every
 * byte of the source becomes either a typed block/inline node or a
 * plain text node, and the renderer turns those into React elements
 * (no raw-HTML sink anywhere). A `<script>` tag, an
 * `onerror=` attribute or a `javascript:` link in a .md file is
 * therefore shown as literal text and can never execute. Links only
 * become anchors for http/https; images are never loaded (a remote
 * image would leak the reader's IP to the sender's server), they
 * render as their alt text plus a plain link when the URL is safe.
 */

export type MdInline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: MdInline[] }
  | { kind: 'em'; children: MdInline[] }
  | { kind: 'strike'; children: MdInline[] }
  | { kind: 'link'; href: string; children: MdInline[] };

export type MdBlock =
  | { kind: 'heading'; level: number; children: MdInline[] }
  | { kind: 'paragraph'; children: MdInline[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'quote'; blocks: MdBlock[] }
  | { kind: 'list'; ordered: boolean; start: number; items: MdListItem[] }
  | { kind: 'table'; head: MdInline[][]; align: Array<'left' | 'center' | 'right' | null>; rows: MdInline[][][] }
  | { kind: 'hr' };

export interface MdListItem {
  children: MdInline[];
  checked: boolean | null; // task list state, null = plain item
  sub: MdBlock[]; // nested list blocks
}

/** Only http/https ever become clickable. Everything else is text. */
export function safeMdHref(url: string): string | null {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\/[^\s<>"']+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

// Fresh regex per call: parseMdInline recurses for link labels and
// emphasis, and a shared global regex would have its lastIndex reset
// by the inner call, looping the outer scan forever.
// Bounded label/target lengths keep pathological '[' floods linear.
const inlineToken = () =>
  /(`[^`\n]+`)|(!?\[[^\]\n]{0,300}\]\([^)\s]{1,2048}(?:\s+"[^"]{0,300}")?\))|(\*\*[^*\n]+?\*\*|__[^_\n]+?__)|(~~[^~\n]+?~~)|(\*[^*\n]+?\*|_[^_\n]+?_)|(https?:\/\/[^\s<>"'`]+)/g;

/** Parse inline formatting. Raw HTML stays a text node, always. */
export function parseMdInline(text: string): MdInline[] {
  const out: MdInline[] = [];
  let last = 0;
  const token = inlineToken();
  let m: RegExpExecArray | null;
  while ((m = token.exec(text)) !== null) {
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) });
    const [whole, code, link, strong, strike, em, bareUrl] = m;
    if (code) {
      out.push({ kind: 'code', text: code.slice(1, -1) });
    } else if (link) {
      const isImage = link.startsWith('!');
      const inner = link.slice(isImage ? 2 : 1);
      const close = inner.indexOf('](');
      const label = inner.slice(0, close);
      const target = inner.slice(close + 2, -1).replace(/\s+"[^"]*"$/, '');
      const href = safeMdHref(target);
      if (isImage) {
        // Never load remote images from a chat file (tracking/IP leak).
        const alt = label.trim() || 'image';
        if (href) out.push({ kind: 'link', href, children: [{ kind: 'text', text: `🖼 ${alt}` }] });
        else out.push({ kind: 'text', text: `🖼 ${alt}` });
      } else if (href) {
        out.push({ kind: 'link', href, children: parseMdInline(label || href) });
      } else {
        // javascript:/data:/relative targets: literal text, no anchor.
        out.push({ kind: 'text', text: whole });
      }
    } else if (strong) {
      out.push({ kind: 'strong', children: parseMdInline(strong.slice(2, -2)) });
    } else if (strike) {
      out.push({ kind: 'strike', children: parseMdInline(strike.slice(2, -2)) });
    } else if (em) {
      out.push({ kind: 'em', children: parseMdInline(em.slice(1, -1)) });
    } else if (bareUrl) {
      const trailing = bareUrl.match(/[.,;:!?)\]}"'>]+$/)?.[0] || '';
      const url = trailing ? bareUrl.slice(0, -trailing.length) : bareUrl;
      const href = safeMdHref(url);
      if (href) out.push({ kind: 'link', href, children: [{ kind: 'text', text: url }] });
      else out.push({ kind: 'text', text: url });
      if (trailing) out.push({ kind: 'text', text: trailing });
    }
    last = m.index + whole.length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out.length ? out : [{ kind: 'text', text: '' }];
}

const splitRow = (line: string): string[] => {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
};
const isTableSep = (line: string): boolean =>
  /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes('-') &&
  splitRow(line).every((c) => /^:?-{1,}:?$/.test(c));

interface RawListLine { indent: number; ordered: boolean; start: number; text: string }
const listLine = (line: string): RawListLine | null => {
  const m = line.match(/^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/);
  if (!m) return null;
  return {
    indent: m[1].replace(/\t/g, '  ').length,
    ordered: m[3] !== undefined,
    start: m[3] !== undefined ? Number(m[3]) : 1,
    text: m[4],
  };
};

function parseList(lines: string[], startAt: number, depth = 0): { block: MdBlock; next: number } {
  const first = listLine(lines[startAt])!;
  const items: MdListItem[] = [];
  let i = startAt;
  while (i < lines.length) {
    const cur = listLine(lines[i]);
    if (!cur || cur.indent < first.indent) break;
    if (cur.indent > first.indent && depth < 10) {
      // Nested list belongs to the previous item.
      if (!items.length) break;
      const nested = parseList(lines, i, depth + 1);
      items[items.length - 1].sub.push(nested.block);
      i = nested.next;
      continue;
    }
    if (cur.ordered !== first.ordered) break;
    let text = cur.text;
    let checked: boolean | null = null;
    const task = text.match(/^\[([ xX])\]\s+(.*)$/);
    if (task) { checked = task[1].toLowerCase() === 'x'; text = task[2]; }
    items.push({ children: parseMdInline(text), checked, sub: [] });
    i += 1;
    // Continuation lines indented under the item join its text.
    while (i < lines.length && lines[i].trim() && !listLine(lines[i]) &&
           /^\s{2,}/.test(lines[i]) && !/^\s*(#{1,6}\s|```|~~~|>)/.test(lines[i])) {
      const item = items[items.length - 1];
      item.children = parseMdInline(
        `${inlineText(item.children)} ${lines[i].trim()}`);
      i += 1;
    }
  }
  return { block: { kind: 'list', ordered: first.ordered, start: first.start, items }, next: i };
}

/** Plain text of inline nodes (for summaries/tests). */
export function inlineText(nodes: MdInline[]): string {
  return nodes.map((n) => (n.kind === 'text' || n.kind === 'code' ? n.text : inlineText(n.children))).join('');
}

/** Parse a Markdown document into safe blocks. Line-capped by caller. */
export function parseMarkdown(source: string, depth = 0): MdBlock[] {
  const lines = (source || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
    if (fence) {
      const marker = fence[1][0];
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^\\s*${marker === '`' ? '```' : '~~~'}`).test(lines[i])) {
        body.push(lines[i]); i += 1;
      }
      i += 1; // closing fence (or EOF)
      blocks.push({ kind: 'code', lang: fence[2] || '', text: body.join('\n') });
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, children: parseMdInline(heading[2]) });
      i += 1;
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push({ kind: 'hr' }); i += 1; continue; }

    if (/^\s{0,3}>/.test(line) && depth < 8) {
      const inner: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        inner.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'quote', blocks: parseMarkdown(inner.join('\n'), depth + 1) });
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headCells = splitRow(line);
      const sepCells = splitRow(lines[i + 1]);
      if (headCells.length === sepCells.length && headCells.length > 0) {
        const align = sepCells.map((c) =>
          c.startsWith(':') && c.endsWith(':') ? 'center' as const
          : c.endsWith(':') ? 'right' as const
          : c.startsWith(':') ? 'left' as const : null);
        const rows: MdInline[][][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const cells = splitRow(lines[i]);
          while (cells.length < headCells.length) cells.push('');
          rows.push(cells.slice(0, headCells.length).map((c) => parseMdInline(c)));
          i += 1;
        }
        blocks.push({ kind: 'table', head: headCells.map((c) => parseMdInline(c)), align, rows });
        continue;
      }
    }

    if (listLine(line)) {
      const parsed = parseList(lines, i);
      blocks.push(parsed.block);
      i = parsed.next;
      continue;
    }

    // Setext heading (text underlined with === or ---).
    if (i + 1 < lines.length && /^\s{0,3}(=+|-+)\s*$/.test(lines[i + 1]) && line.trim()) {
      blocks.push({
        kind: 'heading',
        level: lines[i + 1].trim().startsWith('=') ? 1 : 2,
        children: parseMdInline(line.trim()),
      });
      i += 2;
      continue;
    }

    const para: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i].trim() &&
           !/^\s{0,3}(#{1,6}\s|```|~~~|>)/.test(lines[i]) &&
           !listLine(lines[i]) &&
           !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))) {
      para.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ kind: 'paragraph', children: parseMdInline(para.join('\n')) });
  }
  return blocks;
}
