import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownPreview } from './MarkdownPreview';

function render(text: string): string {
  return renderToStaticMarkup(<MarkdownPreview text={text} />);
}

test('GitHub Flavored Markdown still renders (tables, strikethrough, task lists, footnotes, autolinks)', () => {
  const html = render([
    '| a | b |', '| --- | :-: |', '| 1 | 2 |', '',
    '~~struck~~ and www.example.com', '',
    '- [x] done', '- [ ] todo', '',
    'note[^n]', '', '[^n]: the note',
  ].join('\n'));
  expect(html).toContain('<table>');
  expect(html).toContain('<del>struck</del>');
  expect(html).toContain('href="http://www.example.com"');
  expect(html).toContain('type="checkbox"');
  expect(html).toContain('class="footnotes"');
});

test('YAML frontmatter is stripped, not rendered', () => {
  const html = render('---\ntitle: Secret\nauthor: Dummy\ntags: [a, b]\n---\n\n# Heading');
  expect(html).not.toContain('Secret');
  expect(html).not.toContain('title:');
  expect(html).not.toContain('tags:');
  expect(html).toContain('<h1 id="heading">Heading</h1>');
  expect(html.startsWith('<article aria-label="Markdown preview"')).toBe(true);
});

test('==highlighted== renders as <mark>; lone == stays literal', () => {
  const html = render('a ==highlighted== b, **bold***italic*`code`~~strike~~==mark==, a == b');
  expect(html).toContain('<mark>highlighted</mark>');
  expect(html).toContain('<mark>mark</mark>');
  expect(html).toContain('<del>strike</del>');
  expect(html).toContain('a == b');
  expect(html).not.toContain('==highlighted==');
  expect(html).not.toContain('==mark==');
});

test('GitHub-style alert callouts render; unknown markers stay blockquotes', () => {
  for (const [marker, kind] of [['NOTE', 'note'], ['TIP', 'tip'], ['IMPORTANT', 'important'], ['WARNING', 'warning'], ['CAUTION', 'caution']]) {
    const html = render(`> [!${marker}]\n> body *text*`);
    expect(html).toContain(`markdown-alert markdown-alert-${kind}`);
    expect(html).toContain('markdown-alert-title');
    expect(html).not.toContain(`[!${marker}]`);
    expect(html).toContain('<em>text</em>');
  }
  const plain = render('> [!UNKNOWN]\n> hi');
  expect(plain).toContain('<blockquote>');
  expect(plain).toContain('[!UNKNOWN]');
});

test('headings get ids and in-page #anchors link without opening a new tab', () => {
  const html = render('# The Cartographer of Broken Lighthouses\n\n## 1. Headings\n\n[top](#the-cartographer-of-broken-lighthouses) [list](#1-headings)');
  expect(html).toContain('id="the-cartographer-of-broken-lighthouses"');
  expect(html).toContain('id="1-headings"');
  expect(html).toContain('<a href="#the-cartographer-of-broken-lighthouses">top</a>');
  expect(html).toContain('<a href="#1-headings">list</a>');
});

test('security invariants hold: no raw HTML, no embedded images, no dangerous URLs, no relative links', () => {
  const html = render([
    '<script>alert(1)</script>', '<iframe src="/"></iframe>', '<kbd>Ctrl</kbd>', '<div>html</div>', '',
    '<span style="color:red">x</span>', '',
    '[click](javascript:alert(1))', '[data](data:text/html,<script>alert(1)</script>)', '[rel](./other.md)', '[sib](/api/s3/media/x)', '',
    '![img](https://example.com/x.png)', '![rel](./x.png)', '![bad](javascript:alert(1))', '',
    '<img src=x onerror=alert(1)>',
  ].join('\n'));
  expect(html).not.toContain('<script');
  expect(html).not.toContain('<iframe');
  expect(html).not.toContain('<kbd');
  expect(html).not.toContain('<div>html');
  expect(html).not.toContain('<span style');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('javascript:');
  expect(html).not.toContain('data:text/html');
  expect(html).not.toContain('href="./other.md"');
  expect(html).not.toContain('href="/api/s3/media/x"');
  // images are never embedded; remote ones become explicit links, nothing contacts third parties on open
  expect(html).toContain('<a href="https://example.com/x.png" target="_blank" rel="noopener noreferrer">img</a>');
  // external links open in a new tab without referrer/opener access
  expect(html).not.toContain('[click]');
});

test('external http(s)/mailto links open in a new tab; relative and empty links are not links', () => {
  const html = render('[a](https://example.com) [m](mailto:x@example.com) [r](foo) [e]()');
  expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">a</a>');
  expect(html).toContain('<a href="mailto:x@example.com" target="_blank" rel="noopener noreferrer">m</a>');
  expect(html).not.toContain('href="foo"');
  expect(html).not.toContain('href=""');
  expect(html).toContain('r e</p>');
});
