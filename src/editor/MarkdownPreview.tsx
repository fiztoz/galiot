import type { MouseEvent } from 'react';
import Markdown, { type Components } from 'react-markdown';
import rehypeSlug from 'rehype-slug';
import { remarkAlert } from 'remark-github-blockquote-alert';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import { remarkMark } from './remarkMark';

// A shared object grants access to one file. Relative links cannot resolve
// sibling objects, and embedded images must not contact third parties on open.
// In-page `#fragment` links are safe (no network, no sibling objects); heading
// ids come from rehype-slug. Raw HTML stays disabled (react-markdown default).
const components: Components = {
  a: ({ href, children }) => {
    if (!href) return <>{children}</>;
    // Same-document anchor: no external navigation. Scroll without rewriting
    // location.hash — in the shared view, `#` already holds the read grant,
    // so a native `href="#…"` jump would clobber it and break `markdownGrantPath`.
    if (href.startsWith('#')) return <a href={href} onClick={scrollToAnchor}>{children}</a>;
    if (/^(https?:\/\/|mailto:)/i.test(href))
      return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
    return <>{children}</>;
  },
  img: ({ src, alt }) => typeof src === 'string' && /^https?:\/\//i.test(src)
    ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || 'View image'}</a>
    : <>{alt}</>,
};

function scrollToAnchor(event: MouseEvent<HTMLAnchorElement>) {
  // Always cancel native `#…` navigation: in the shared view `location.hash`
  // holds the read grant token, so rewriting it would break `markdownGrantPath`.
  event.preventDefault();
  const id = (event.currentTarget.getAttribute('href') ?? '').slice(1);
  let decoded = id;
  try { decoded = decodeURIComponent(id); } catch { /* malformed %; use raw */ }
  const target = decoded ? document.getElementById(decoded) : null;
  target?.scrollIntoView?.();
}

// remark plugins: strip YAML frontmatter; GitHub Flavored Markdown; GitHub
// alert callouts (`> [!NOTE]`…); `==highlighted==`. rehype-slug adds heading ids.
const remarkPlugins = [remarkFrontmatter, remarkGfm, remarkAlert, remarkMark];

export function MarkdownPreview({ text }: { text: string }) {
  return (
    <article aria-label="Markdown preview" className="markdown-preview mx-auto max-w-3xl px-5 py-6 sm:px-8">
      <Markdown remarkPlugins={remarkPlugins} rehypePlugins={[rehypeSlug]} components={components}>{text}</Markdown>
    </article>
  );
}
