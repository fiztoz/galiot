import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

// A shared object grants access to one file. Relative links cannot resolve
// sibling objects, and embedded images must not contact third parties on open.
const components: Components = {
  a: ({ href, children }) => href && /^(https?:\/\/|mailto:)/i.test(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <>{children}</>,
  img: ({ src, alt }) => typeof src === 'string' && /^https?:\/\//i.test(src)
    ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || 'View image'}</a>
    : <>{alt}</>,
};

export function MarkdownPreview({ text }: { text: string }) {
  return (
    <article aria-label="Markdown preview" className="markdown-preview mx-auto max-w-3xl px-5 py-6 sm:px-8">
      <Markdown remarkPlugins={[remarkGfm]} components={components}>{text}</Markdown>
    </article>
  );
}
