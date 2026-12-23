import React, { useEffect, useState } from 'react';
import { getLinkPreview, getLinkPreviewImage, type LinkPreviewData } from '../../services/api.ts';

/**
 * Telegram-style rich link preview (v1.2.71): site name, title,
 * short description and a right-side thumbnail under the message
 * text. Metadata comes from our worker (never the linked site
 * directly). While loading — and forever, if the fetch fails — the
 * old bare host+URL card shows, so a message is never blocked or
 * blank waiting on a preview. Only ever rendered for a URL that
 * firstVisibleUrl approved, so spoiler/code links get no card.
 */
export const LinkPreviewCard: React.FC<{ url: string }> = ({ url }) => {
  const [preview, setPreview] = useState<LinkPreviewData | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    setPreview(null);
    setThumb(null);
    void getLinkPreview(url).then(async (p) => {
      if (!alive || !p) return;
      setPreview(p);
      if (p.image) {
        const blobUrl = await getLinkPreviewImage(p.image);
        if (!alive) {
          if (blobUrl) URL.revokeObjectURL(blobUrl);
          return;
        }
        objectUrl = blobUrl;
        setThumb(blobUrl);
      }
    });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);

  let host = url;
  try { host = new URL(url).hostname; } catch { /* keep raw */ }

  if (!preview) {
    return (
      <a href={url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
        className="mt-2 flex gap-2.5 max-w-full overflow-hidden rounded-md bg-white/10 border-l-[3px] border-l-[#3390EC] px-2.5 py-2 hover:bg-white/15 tc-link-card">
        {/* flex-1 + min-w-0 (same as the rich card): without flex-1 the
            nowrap URL's full width became the card's width and the card
            spilled out of the bubble past the screen edge (v1.2.79). */}
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold text-[#6AB3F3] truncate">{host}</span>
          <span className="block text-[13px] text-white/85 truncate" title={url}>{url}</span>
        </span>
      </a>
    );
  }

  return (
    <a href={url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
      aria-label={`${preview.siteName || host}: ${preview.title}`}
      className="mt-2 flex gap-3 max-w-full overflow-hidden rounded-md bg-white/10 border-l-[3px] border-l-[#3390EC] px-2.5 py-2 hover:bg-white/15 tc-link-card tc-link-rich">
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-semibold text-[#6AB3F3] truncate">
          {preview.siteName || host}
        </span>
        <span className="block text-[13px] font-semibold text-white leading-snug [overflow-wrap:anywhere]">
          {preview.title}
        </span>
        {preview.description && (
          <span className="mt-0.5 block text-[13px] text-white/75 leading-snug line-clamp-3 [overflow-wrap:anywhere]">
            {preview.description}
          </span>
        )}
      </span>
      {thumb && (
        <img src={thumb} alt="" loading="lazy"
          className="w-14 h-14 sm:w-16 sm:h-16 rounded-md object-cover shrink-0 self-start" />
      )}
    </a>
  );
};
