import type { ReactNode } from 'react';

const URL_REGEX = /https?:\/\/[^\s<>"'`\u0080-\uffff]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/;

/** 将纯文本中的 http(s) 链接渲染为可点击外链，保留其余文本原样。 */
export function renderTextWithLinks(text: string): ReactNode {
  if (!text) return null;

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  URL_REGEX.lastIndex = 0;

  while ((match = URL_REGEX.exec(text)) !== null) {
    const rawUrl = match[0];
    const start = match.index;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }

    const trailing = rawUrl.match(TRAILING_PUNCT_RE)?.[0] ?? '';
    const cleanUrl = trailing ? rawUrl.slice(0, rawUrl.length - trailing.length) : rawUrl;

    if (cleanUrl) {
      nodes.push(
        <a
          key={`${start}-${cleanUrl}`}
          href={cleanUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="text-emerald-400 hover:underline break-all"
        >
          {cleanUrl}
        </a>,
      );
      if (trailing) {
        nodes.push(trailing);
      }
    } else {
      nodes.push(rawUrl);
    }

    lastIndex = start + rawUrl.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes.length > 0 ? nodes : text;
}
