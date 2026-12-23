import React, { useState } from 'react';

/** Phase 3 spoiler: ||text|| hidden until tap. */
const Spoiler: React.FC<{ hidden: string; children: React.ReactNode }> = ({ hidden, children }) => {
  const [shown, setShown] = useState(false);
  if (shown) return <span>{children}</span>;
  const reveal = () => setShown(true);
  return (
    <span role="button" tabIndex={0} aria-expanded={false}
      aria-label="Spoiler, activate to reveal"
      onClick={(e) => { e.stopPropagation(); reveal(); }}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); reveal(); } }}
      className="bg-[#8B9BAB] text-transparent rounded px-0.5 cursor-pointer select-none"
      title="Tap to reveal spoiler"><span aria-hidden="true">{hidden}</span></span>
  );
};

/** Phase 3 formatting: **bold**, *italic*, ||spoiler|| (code handled earlier). */
function formatInline(text: string, query?: string, keyPrefix = 'fmt'): React.ReactNode {
  const pattern = /(\*\*[^*]+\*\*|\|\|[^|]+\|\||\*[^*\n]+\*)/g;
  const parts = text.split(pattern);
  if (parts.length === 1) return formatLinksAndText(text, query, keyPrefix);
  return (<>{parts.map((part, i) => {
    if (!part) return null;
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{formatLinksAndText(part.slice(2, -2), query, `${keyPrefix}-b${i}`)}</strong>;
    if (part.startsWith('||') && part.endsWith('||')) return <Spoiler key={i} hidden={part.slice(2, -2)}>{formatLinksAndText(part.slice(2, -2), query, `${keyPrefix}-s${i}`)}</Spoiler>;
    if (part.startsWith('*') && part.endsWith('*')) return <em key={i}>{formatLinksAndText(part.slice(1, -1), query, `${keyPrefix}-i${i}`)}</em>;
    return <React.Fragment key={i}>{formatLinksAndText(part, query, `${keyPrefix}-t${i}`)}</React.Fragment>;
  })}</>);
}

/**
 * Strips trailing punctuation from a matched URL.
 * E.g. "https://example.com." -> url: "https://example.com", trailing: "."
 * Handles: . , ; : ! ? ) ] } " ' >
 */
export function splitUrlAndTrailingPunctuation(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  let trailing = '';

  // Trailing punctuation characters that shouldn't be part of the URL unless matched with open brackets
  const trailingRegex = /[.,;:!?)}"'\]>]+$/;
  const match = url.match(trailingRegex);

  if (match) {
    const trailingCandidate = match[0];
    // Check balanced parentheses: if URL has an unclosed '(', keep ')'
    const openParens = (url.slice(0, -trailingCandidate.length).match(/\(/g) || []).length;
    const closeParens = (url.slice(0, -trailingCandidate.length).match(/\)/g) || []).length;

    if (trailingCandidate.endsWith(')') && openParens > closeParens) {
      // Parens might be part of the URL (e.g. Wikipedia URL)
      // Only trim if it's strictly trailing after parens are balanced
      const trimmed = trailingCandidate.slice(0, -1);
      url = url.slice(0, url.length - trimmed.length);
      trailing = trimmed;
    } else {
      url = url.slice(0, url.length - trailingCandidate.length);
      trailing = trailingCandidate;
    }
  }

  return { url, trailing };
}

/**
 * Validates whether a URL has a strictly safe web protocol (http or https).
 * Rejects javascript:, data:, vbscript:, file:, etc.
 */
export function isSafeWebUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Highlights search matches within a plain text string.
 */
function highlightText(text: string, query?: string, keyPrefix = 'txt'): React.ReactNode {
  if (!query || !query.trim() || !text) return text;
  const clean = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${clean})`, 'gi');
  const parts = text.split(regex);

  return (
    <>
      {parts.map((part, i) =>
        regex.test(part) ? (
          <mark key={`${keyPrefix}-mark-${i}`} className="bg-sky-500/30 text-sky-200 rounded px-0.5 font-medium">
            {part}
          </mark>
        ) : (
          part
        )
      )}
    </>
  );
}

/**
 * Parses normal text (outside inline code) for safe URLs.
 * Wraps URLs in <a target="_blank" rel="noopener noreferrer">.
 */
function formatLinksAndText(text: string, query?: string, keyPrefix = 'link-block'): React.ReactNode {
  if (!text) return null;

  // Regex to detect potential URLs starting with http:// or https://
  const urlPattern = /(https?:\/\/[^\s<>"'`]+)/g;
  const parts = text.split(urlPattern);

  return (
    <>
      {parts.map((part, index) => {
        if (!part) return null;

        if (urlPattern.test(part)) {
          // Reset lastIndex for regex testing
          urlPattern.lastIndex = 0;
          const { url, trailing } = splitUrlAndTrailingPunctuation(part);

          if (isSafeWebUrl(url)) {
            return (
              <React.Fragment key={`${keyPrefix}-${index}`}>
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="text-[#3390EC] hover:text-[#7dd3fc] underline underline-offset-2 decoration-[#3390EC]/40 hover:decoration-[#3390EC] transition-colors break-all"
                  title={`Open external link: ${url}`}
                >
                  {highlightText(url, query, `${keyPrefix}-url-${index}`)}
                </a>
                {trailing ? highlightText(trailing, query, `${keyPrefix}-tr-${index}`) : null}
              </React.Fragment>
            );
          }
        }

        return (
          <React.Fragment key={`${keyPrefix}-${index}`}>
            {highlightText(part, query, `${keyPrefix}-txt-${index}`)}
          </React.Fragment>
        );
      })}
    </>
  );
}

/**
 * Main Message Formatter:
 * 1. Parses inline code delimited by backticks (`code`)
 * 2. Parses safe clickable URLs (http/https) in text
 * 3. Applies search term highlights
 * 4. Strictly protects against XSS (no dangerouslySetInnerHTML, purely React JSX nodes)
 */
export function renderFormattedMessageText(text: string, query?: string): React.ReactNode {
  if (!text) return '';

  // Regex to split by backtick code: `...`
  // Matches text surrounded by single backticks that does not contain another backtick or newline
  const inlineCodePattern = /(`[^`\n]+`)/g;
  const segments = text.split(inlineCodePattern);

  return (
    <>
      {segments.map((segment, idx) => {
        if (!segment) return null;

        if (segment.startsWith('`') && segment.endsWith('`') && segment.length >= 2) {
          const codeContent = segment.slice(1, -1);
          return (
            <code
              key={`code-${idx}`}
              className="px-1.5 py-0.5 mx-0.5 rounded bg-[#202B36] border border-[#242F3D] font-mono text-[11px] sm:text-xs text-cyan-300 select-text break-words"
            >
              {highlightText(codeContent, query, `code-val-${idx}`)}
            </code>
          );
        }

        return (
          <React.Fragment key={`seg-${idx}`}>
            {formatInline(segment, query, `seg-links-${idx}`)}
          </React.Fragment>
        );
      })}
    </>
  );
}
