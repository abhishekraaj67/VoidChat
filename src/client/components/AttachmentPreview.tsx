import React, { useMemo, useState } from 'react';
import { Eye } from 'lucide-react';
import type { EncryptedFileAttachment } from '../../types/protocol.ts';
import { fileExt } from '../../utils/file-types.ts';
import { decodeTextDataUrl } from '../../utils/long-text.ts';
import { parseMarkdown, type MdBlock, type MdInline } from '../../utils/markdown.ts';
import { shouldCollapse } from '../../utils/collapse.ts';

/**
 * In-chat file preview (v1.2.61). Everything renders through React
 * elements built from the safe Markdown AST or plain text nodes —
 * raw HTML/JS from a file is shown as text, never executed, and
 * there is no raw-HTML sink in this path.
 */

const TEXT_PREVIEW_EXTS = new Set([
  'txt', 'csv', 'json', 'xml', 'yaml', 'yml', 'html', 'css', 'js', 'ts',
  'py', 'sql', 'log',
]);
const RENDERABLE_IMAGE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml',
]);

function renderInline(nodes: MdInline[], keyPrefix: string): React.ReactNode {
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (node.kind) {
      case 'text': return <React.Fragment key={key}>{node.text}</React.Fragment>;
      case 'code':
        return (
          <code key={key} className="px-1 py-0.5 rounded bg-[#0E1621] border border-[#242F3D] font-mono text-[11px] text-cyan-300 break-words">
            {node.text}
          </code>
        );
      case 'strong': return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case 'em': return <em key={key}>{renderInline(node.children, key)}</em>;
      case 'strike': return <s key={key}>{renderInline(node.children, key)}</s>;
      case 'link':
        return (
          <a key={key} href={node.href} target="_blank" rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="text-[#6AB3F3] underline underline-offset-2 break-all">
            {renderInline(node.children, key)}
          </a>
        );
      default: return null;
    }
  });
}

const HEADING_CLASS = [
  'text-[17px] font-bold leading-snug mt-2 first:mt-0',
  'text-[15px] font-bold leading-snug mt-2 first:mt-0',
  'text-[14px] font-semibold leading-snug mt-1.5 first:mt-0',
  'text-[13px] font-semibold leading-snug mt-1.5 first:mt-0',
  'text-[13px] font-semibold leading-snug mt-1 first:mt-0',
  'text-[12px] font-semibold leading-snug mt-1 first:mt-0',
];

function renderBlocks(blocks: MdBlock[], keyPrefix: string): React.ReactNode {
  return blocks.map((block, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (block.kind) {
      case 'heading': {
        const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        return <Tag key={key} className={HEADING_CLASS[block.level - 1]}>{renderInline(block.children, key)}</Tag>;
      }
      case 'paragraph':
        return (
          <p key={key} className="my-1 first:mt-0 last:mb-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {renderInline(block.children, key)}
          </p>
        );
      case 'code':
        return (
          <pre key={key} className="my-1.5 rounded-lg bg-[#0E1621] border border-[#242F3D] p-2.5 overflow-x-auto text-[11px] leading-relaxed font-mono text-[#D6E4F0] whitespace-pre">
            {block.lang ? <span className="block text-[10px] uppercase tracking-wide text-[#8B9BAB] mb-1">{block.lang}</span> : null}
            <code>{block.text}</code>
          </pre>
        );
      case 'quote':
        return (
          <blockquote key={key} className="my-1.5 border-l-[3px] border-[#3390EC]/60 pl-2.5 text-white/85">
            {renderBlocks(block.blocks, key)}
          </blockquote>
        );
      case 'hr':
        return <hr key={key} className="my-2 border-[#242F3D]" />;
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag key={key} start={block.ordered ? block.start : undefined}
            className={`my-1 pl-5 space-y-0.5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
            {block.items.map((item, j) => (
              <li key={`${key}-${j}`} className="[overflow-wrap:anywhere]">
                {item.checked !== null && (
                  <input type="checkbox" checked={item.checked} disabled readOnly
                    aria-label={item.checked ? 'Done' : 'Not done'} className="mr-1.5 align-middle" />
                )}
                {renderInline(item.children, `${key}-${j}`)}
                {item.sub.length > 0 && renderBlocks(item.sub, `${key}-${j}-sub`)}
              </li>
            ))}
          </Tag>
        );
      }
      case 'table':
        // Wide tables scroll sideways inside their own box instead of
        // crushing columns to fit the bubble: the table sizes to its
        // content (w-max, at least the box width), every column keeps
        // a readable minimum, and words wrap at spaces only — never
        // letter-by-letter (overflow-wrap:anywhere split Hindi words
        // like कथावाचक into कथावा/चक on phones).
        return (
          <div key={key} className="my-1.5 max-w-full overflow-x-auto overscroll-x-contain rounded-lg border border-[#242F3D]">
            <table className="w-max min-w-full text-[12px] border-collapse">
              <thead>
                <tr className="bg-[#0E1621]">
                  {block.head.map((cell, j) => (
                    <th key={j} style={{ textAlign: block.align[j] || 'left' }}
                      className="min-w-[5.5rem] max-w-[13rem] px-2.5 py-1.5 font-semibold border-b border-[#242F3D] [word-break:normal] [overflow-wrap:break-word]">
                      {renderInline(cell, `${key}-h${j}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r} className={r % 2 ? 'bg-white/[0.03]' : ''}>
                    {row.map((cell, j) => (
                      <td key={j} style={{ textAlign: block.align[j] || 'left' }}
                        className="min-w-[5.5rem] max-w-[13rem] align-top px-2.5 py-1.5 border-b border-[#242F3D]/50 [word-break:normal] [overflow-wrap:break-word]">
                        {renderInline(cell, `${key}-r${r}c${j}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default: return null;
    }
  });
}

/** Rendered Markdown document. Exported for tests/story use. */
export const MarkdownView: React.FC<{ source: string }> = ({ source }) => {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <div className="min-w-0 max-w-full text-[13px] leading-relaxed text-white">{renderBlocks(blocks, 'md')}</div>;
};

const previewBox = 'mt-2.5 max-w-full rounded-lg border border-[#242F3D] bg-[#0E1621]/60 p-2.5';
const partialNote = (
  <div className="mt-1.5 text-[11px] text-[#8B9BAB]">Preview shows the start of the file — download for the full content.</div>
);

/**
 * Long file previews start collapsed (Abhishek, 23 Dec 2026: the
 * preview filled the whole screen) — a short peek with a fade and
 * Show more / Show less, same behaviour as long messages. Short
 * previews render exactly as before, no button.
 */
const CollapsiblePreview: React.FC<{
  text: string;
  md?: boolean;
  children: React.ReactNode;
}> = ({ text, md, children }) => {
  const [expanded, setExpanded] = useState(false);
  const long = shouldCollapse(text);
  const collapsed = long && !expanded;
  return (
    <div className="min-w-0 max-w-full">
      <div
        className={`${previewBox} relative ${collapsed ? 'max-h-36 overflow-hidden' : 'max-h-80 overflow-y-auto overflow-x-hidden'}`}
        {...(md ? { 'data-md-preview': 'true' } : {})}
      >
        {children}
        {collapsed && (
          <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[#0E1621] to-transparent pointer-events-none" />
        )}
      </div>
      {long && (
        <button
          type="button"
          aria-expanded={expanded}
          data-no-longpress="true"
          onClick={(e) => { e.stopPropagation(); setExpanded((v) => !v); }}
          className="min-h-11 px-1 text-xs font-medium text-[#6AB3F3] hover:underline cursor-pointer"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
};

/**
 * Preview area under the file header. Filename + size + Download
 * stay in the card header (ChatArea), always visible before any
 * download; this adds the readable preview per type.
 */
export const AttachmentPreview: React.FC<{ attachment: EncryptedFileAttachment }> = ({ attachment }) => {
  const [mediaFailed, setMediaFailed] = useState(false);
  const ext = fileExt(attachment.name);
  const type = attachment.type || '';
  // Chunked uploads stream from the server (Range); inline files use
  // their dataUrl. Own in-flight blob has neither yet: poster only.
  const src = attachment.streamUrl || attachment.dataUrl;

  const decoded = useMemo(() => {
    if (ext === 'md' || TEXT_PREVIEW_EXTS.has(ext)) return decodeTextDataUrl(attachment.dataUrl);
    return null;
  }, [attachment.dataUrl, ext]);

  if (type.startsWith('image/')) {
    if (!RENDERABLE_IMAGE_TYPES.has(type) || mediaFailed) {
      return (
        <div className="mt-2.5 text-[11px] text-[#8B9BAB]">
          {ext.toUpperCase() || 'Image'} preview is not supported in this browser — download to view it.
        </div>
      );
    }
    return (
      <div className="mt-2.5 rounded-lg overflow-hidden border border-[#242F3D] bg-[#0E1621] max-h-56 flex items-center justify-center">
        <img loading="lazy" src={src} alt={attachment.name}
          referrerPolicy="no-referrer" onError={() => setMediaFailed(true)}
          className="max-h-56 max-w-full object-contain rounded-md" />
      </div>
    );
  }

  if (type.startsWith('video/')) {
    return (
      <>
        {src ? (<video controls preload="metadata" src={src} poster={attachment.posterDataUrl}
          aria-label={`Play video ${attachment.name}`}
          onError={() => setMediaFailed(true)}
          className="mt-2.5 w-full max-h-60 rounded-lg border border-[#242F3D] bg-black" />
        ) : attachment.posterDataUrl ? (
          <img src={attachment.posterDataUrl} alt="" className="mt-2.5 w-full max-h-60 object-cover rounded-lg border border-[#242F3D] bg-black" />
        ) : null}
        {mediaFailed && (
          <div className="mt-1.5 text-[11px] text-[#8B9BAB]">
            This browser cannot play {ext.toUpperCase() || 'this video'} here — download to watch it.
          </div>
        )}
      </>
    );
  }

  if (type.startsWith('audio/')) {
    return (
      <>
        <audio controls preload="metadata" src={src}
          aria-label={`Play audio ${attachment.name}`}
          onError={() => setMediaFailed(true)}
          className="mt-2.5 w-full" />
        {mediaFailed && (
          <div className="mt-1.5 text-[11px] text-[#8B9BAB]">
            This browser cannot play {ext.toUpperCase() || 'this audio'} here — download to listen.
          </div>
        )}
      </>
    );
  }

  if (ext === 'md' && decoded) {
    return (
      <CollapsiblePreview text={decoded.text} md>
        <MarkdownView source={decoded.text} />
        {decoded.truncated && partialNote}
      </CollapsiblePreview>
    );
  }

  if (TEXT_PREVIEW_EXTS.has(ext) && decoded) {
    return (
      <CollapsiblePreview text={decoded.text}>
        {ext === 'html' && (
          <div className="mb-1.5 text-[11px] text-[#8B9BAB]">HTML file shown as plain text — it never runs in chat.</div>
        )}
        <pre className="text-[11px] leading-relaxed font-mono text-[#D6E4F0] whitespace-pre-wrap [overflow-wrap:anywhere]">{decoded.text}</pre>
        {decoded.truncated && partialNote}
      </CollapsiblePreview>
    );
  }

  if (ext === 'pdf') {
    const openPdf = () => {
      if (attachment.streamUrl) { window.open(attachment.streamUrl, '_blank', 'noopener,noreferrer'); return; }
      // Blob URL with a forced PDF type: the browser PDF viewer
      // opens it; nothing from the file runs in the chat page.
      const m = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/.exec(attachment.dataUrl);
      if (!m) return;
      const bin = atob(m[1]);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      window.open(url, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    };
    return (
      <button type="button" onClick={openPdf}
        className="mt-2.5 min-h-11 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-[#242F3D] hover:bg-[#2B3A4D] border border-[#3390EC]/30 text-xs text-[#3390EC] cursor-pointer">
        <Eye className="w-3.5 h-3.5" /> Preview PDF
      </button>
    );
  }

  // DOCX/XLSX/PPTX/ZIP/RAR/7Z/TAR/GZ/RTF/ODT and anything else:
  // no honest in-chat renderer without heavy libraries — say so
  // plainly instead of a dead card. (Queue note: office preview.)
  return (
    <div className="mt-2.5 text-[11px] text-[#8B9BAB]">
      {attachment.streamUrl && (ext === 'md' || TEXT_PREVIEW_EXTS.has(ext))
        ? 'This file is too large to preview in chat \u2014 download to read it.'
        : `No in-chat preview for ${ext ? `.${ext.toUpperCase()}` : 'this file'} \u2014 download to open it.`}
    </div>
  );
};
