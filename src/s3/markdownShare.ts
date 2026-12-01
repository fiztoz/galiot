export const MARKDOWN_VIEW = '/?view=markdown';

/** Only accept a single read-grant token, never a URL supplied by a recipient. */
export function markdownGrantPath(fragment: string): string | null {
  const match = /^#([A-Za-z0-9_-]{32,128})$/.exec(fragment);
  return match ? `/api/s3/media/${match[1]}` : null;
}

export function isMarkdownView(url: URL): boolean {
  return url.pathname + url.search === MARKDOWN_VIEW;
}
