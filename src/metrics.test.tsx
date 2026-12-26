import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { VaultSettings } from './components/VaultSettings';
import type { AppDB } from './db/client';
import { readServerMetricsOn, SERVER_METRICS_ON } from './metrics';
import { injectMetricsNotice } from './server/metrics';

function readFrom(html: string): boolean {
  const window = new Window();
  window.document.write(html);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.assign(globalThis, { document: window.document });
  try {
    return readServerMetricsOn();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}

describe('the metrics notice', () => {
  const shell = '<html><head></head><body></body></html>';

  test('is read from the tag the server adds, and is off without it', () => {
    expect(SERVER_METRICS_ON).toBe(false);
    expect(readFrom(shell)).toBe(false);
    expect(readFrom(injectMetricsNotice(shell))).toBe(true);
  });

  test('shows in the vault settings only when metrics are on', () => {
    const settings = (on?: boolean) =>
      renderToStaticMarkup(<VaultSettings db={{} as AppDB} onLocked={() => {}} serverMetricsOn={on} />);
    expect(settings(true)).toContain('This server counts total traffic and active sessions.');
    expect(settings(false)).not.toContain('counts total traffic');
    expect(settings()).not.toContain('counts total traffic');
  });
});
