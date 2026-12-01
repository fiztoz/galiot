import { useEffect, useState, useSyncExternalStore } from 'react';
import { markdownGrantPath } from '../s3/markdownShare';
import { MAX_EDITOR_BYTES, readEditorText } from '../s3/remote';
import { MarkdownPreview } from './MarkdownPreview';

function subscribeToLink(change: () => void) {
  window.addEventListener('hashchange', change);
  return () => window.removeEventListener('hashchange', change);
}

function SharedDocument({ path }: { path: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(path, {
          signal: controller.signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error(response.status === 404
            ? 'This link has expired, was revoked, or the file is unavailable.'
            : `Could not open the shared file (HTTP ${response.status}).`);
        }
        const document = await readEditorText(response, MAX_EDITOR_BYTES);
        if (!controller.signal.aborted) setText(document.text);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not open the shared file.');
      }
    }
    void load();
    return () => controller.abort();
  }, [path]);

  return (
    <>
      <header className="border-b border-zinc-200 dark:border-zinc-800">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-5 py-3 sm:px-8">
          <span className="text-sm font-medium">Markdown preview</span>
          <a href={path} download="document.md" className="text-sm text-teal-700 underline dark:text-teal-400">Download original</a>
        </div>
      </header>
      {error ? <p role="alert" className="mx-auto max-w-3xl p-6">{error}</p>
        : text === null ? <p role="status" className="mx-auto max-w-3xl p-6">Loading Markdown…</p>
        : <MarkdownPreview text={text} />}
    </>
  );
}

export function SharedMarkdown() {
  const path = useSyncExternalStore(subscribeToLink, () => markdownGrantPath(window.location.hash));
  return (
    <main className="min-h-screen bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      {path ? <SharedDocument key={path} path={path} />
        : <p role="alert" className="mx-auto max-w-3xl p-6">This Markdown preview link is incomplete or invalid.</p>}
    </main>
  );
}
