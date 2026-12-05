import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, StrictMode } from 'react';
import { transfersAreActive, UpdateNotice } from './UpdateNotice';

const a = 'a'.repeat(64);
const b = 'b'.repeat(64);

test('transfer gate fails closed and recognizes owner and execution locks', async () => {
  await expect(transfersAreActive(undefined)).rejects.toThrow();
  const locks = (name: string) => ({ query: async () => ({ held: [{ name }] }) }) as unknown as LockManager;
  expect(await transfersAreActive(locks('galiot-task-owner-123'))).toBe(true);
  expect(await transfersAreActive(locks('galiot-task-abcd-1234'))).toBe(true);
  expect(await transfersAreActive(locks('unrelated'))).toBe(false);
});

async function noticeHarness(probe: (signal: AbortSignal) => Promise<Response>, build?: string, heldLock = 'galiot-task-owner-123') {
  const window = new Window({ url: 'https://example.com/path#part' });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  let now = 1_000;
  const originalNow = Date.now;
  Date.now = () => now;
  let tick: (() => void) | undefined;
  type Timer = ReturnType<typeof window.setTimeout>;
  window.setInterval = callback => { tick = () => callback(); return {} as Timer; };
  window.clearInterval = () => { tick = undefined; };
  const timeouts = new Map<Timer, { callback: () => void; delay: number }>();
  window.setTimeout = (callback, delay = 0) => {
    const id = {} as Timer;
    timeouts.set(id, { callback: () => callback(), delay });
    return id;
  };
  window.clearTimeout = id => { if (id !== undefined) timeouts.delete(id); };
  const signals: AbortSignal[] = [];
  const globals = { window, document: window.document, navigator: window.navigator, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string, options: RequestInit) => {
      expect(url).toBe('/app-version.json');
      expect(options.cache).toBe('no-store');
      expect(options.credentials).toBe('same-origin');
      expect(options.redirect).toBe('error');
      expect(options.referrerPolicy).toBe('no-referrer');
      signals.push(options.signal!);
      return probe(options.signal!);
    },
  };
  Object.assign(globalThis, globals);
  Object.defineProperty(window.navigator, 'locks', { value: { query: async () => ({ held: heldLock ? [{ name: heldLock }] : [] }) } });
  if (build !== undefined) {
    const meta = document.createElement('meta');
    meta.name = 'galiot-build'; meta.content = build; document.head.append(meta);
  }
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    await act(async () => root.unmount());
    unmounted = true;
  };
  return {
    window, signals, container, timeouts, unmount,
    hasInterval: () => !!tick,
    render: (node = <UpdateNotice />) => act(async () => root.render(node)),
    click: (label: string) => act(async () => {
      [...container.querySelectorAll('button')].find(button => button.textContent === label)!.click();
    }),
    focus: (elapsed = 30_000) => act(async () => {
      now += elapsed;
      window.dispatchEvent(new window.Event('focus'));
    }),
    interval: () => act(async () => { now += 300_000; tick?.(); }),
    async close() {
      try {
        await unmount();
        await window.happyDOM.close();
      } finally {
        Date.now = originalNow;
        for (const key of Object.keys(globals)) {
          if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

test.each([undefined, 'invalid'])('missing or invalid local marker disables polling (%s)', async build => {
  const ui = await noticeHarness(async () => Response.json({ build: b }), build);
  try {
    await ui.render();
    await ui.focus();
    expect(ui.signals).toHaveLength(0);
    expect(ui.hasInterval()).toBe(false);
  } finally {
    await ui.close();
  }
});

test('only valid markers reconcile the notice; rollback clears it and later updates recover', async () => {
  const responses = [
    () => Response.json({ build: a }),
    () => Response.json({ build: b }, { status: 503 }),
    () => new Response(JSON.stringify({ build: b }), { headers: { 'content-type': 'text/html' } }),
    () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    () => Response.json({ build: 'invalid' }),
    () => { throw new TypeError('Offline'); },
    () => Response.json({ build: b }),
    () => { throw new TypeError('Offline'); },
    () => Response.json({ build: b }),
    () => Response.json({ build: 'c'.repeat(64) }),
    () => Response.json({ build: a }),
    () => Response.json({ build: b }),
  ];
  const ui = await noticeHarness(async () => responses.shift()!(), a);
  const notice = () => ui.container.textContent.includes('Update available');
  try {
    await ui.render();
    expect(notice()).toBe(false);
    await ui.focus(0);
    expect(ui.signals).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      await ui.focus();
      expect(notice()).toBe(false);
    }
    await ui.interval();
    expect(notice()).toBe(true);
    await ui.click('Refresh to update');
    expect(ui.container.textContent).toContain('Pause or finish active transfers');
    await ui.focus(); // Offline doesn't hide an announced update.
    expect(notice()).toBe(true);
    await ui.click('Dismiss');
    expect(notice()).toBe(false);
    await ui.focus(); // Repeated marker stays dismissed.
    expect(notice()).toBe(false);
    await ui.focus(); // A different deployment gets its own notice.
    expect(notice()).toBe(true);
    await ui.focus(); // Rollback clears even a visible notice and resets dismissal.
    expect(notice()).toBe(false);
    await ui.focus();
    expect(notice()).toBe(true);
    expect(responses).toHaveLength(0);
    await ui.unmount();
    expect(ui.hasInterval()).toBe(false);
    expect(ui.timeouts.size).toBe(0);
    await ui.focus();
    expect(ui.signals).toHaveLength(12);
  } finally {
    await ui.close();
  }
});

test('a stalled response body times out, releases the probe, and permits a later success', async () => {
  let attempts = 0;
  const ui = await noticeHarness(async signal => {
    if (++attempts > 1) return Response.json({ build: b });
    const response = Response.json(null);
    response.json = () => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return response;
  }, a);
  try {
    await ui.render();
    await ui.focus();
    expect(ui.signals).toHaveLength(1);
    const timeout = [...ui.timeouts.values()][0]!;
    expect(timeout.delay).toBe(10_000);
    await act(async () => timeout.callback());
    expect(ui.signals[0]?.aborted).toBe(true);
    expect(ui.timeouts.size).toBe(0);
    expect(ui.container.textContent).not.toContain('Update available');
    await ui.focus();
    expect(ui.signals).toHaveLength(2);
    expect(ui.signals[1]?.aborted).toBe(false);
    expect(ui.container.textContent).toContain('Update available');
  } finally {
    await ui.close();
  }
});

test('effect teardown cancels pending probes and ignores a late response from the old effect', async () => {
  const stale = Promise.withResolvers<Response>();
  const pending = Promise.withResolvers<Response>();
  let attempts = 0;
  const ui = await noticeHarness(async () => ++attempts === 1 ? stale.promise : pending.promise, a);
  try {
    await ui.render(<StrictMode><UpdateNotice /></StrictMode>);
    expect(ui.signals.map(signal => signal.aborted)).toEqual([true, false]);
    expect(ui.timeouts.size).toBe(1);
    await act(async () => stale.resolve(Response.json({ build: b })));
    expect(ui.container.textContent).not.toContain('Update available');
    await ui.unmount();
    expect(ui.signals[1]?.aborted).toBe(true);
    expect(ui.timeouts.size).toBe(0);
    await act(async () => pending.resolve(Response.json({ build: b })));
    await ui.focus();
    expect(ui.signals).toHaveLength(2);
  } finally {
    await ui.close();
  }
});

test('Refresh waits while a download is still being handed to the browser', async () => {
  const ui = await noticeHarness(async () => Response.json({ build: b }), a, '');
  let reloads = 0;
  Object.defineProperty(ui.window.location, 'reload', { configurable: true, value: () => { reloads++; } });
  try {
    await ui.render();
    await ui.focus(0);
    expect(ui.container.textContent).toContain('Update available');
    const key = 'galiot-staging-deadline-00000000-0000-4000-8000-000000000001';
    ui.window.localStorage.setItem(key, String(Date.now() + 30_000));
    await ui.click('Refresh to update');
    expect(ui.container.textContent).toContain('A download is still being handed to the browser. Try again in a few seconds.');
    expect(reloads).toBe(0);
    ui.window.localStorage.setItem(key, String(Date.now() - 1));
    await ui.click('Refresh to update');
    expect(reloads).toBe(1);
  } finally {
    await ui.close();
  }
});
