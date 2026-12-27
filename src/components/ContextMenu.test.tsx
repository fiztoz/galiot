import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { Folder } from 'lucide-react';
import { act, createRef } from 'react';
import type { MenuAction } from '../lib/objectActions';
import { ContextMenu, type MenuPoint } from './ContextMenu';

const MENU = { width: 180, height: 200 };

interface Harness {
  window: Window;
  list: HTMLElement;
  ran: string[];
  closed: () => number;
  open: (at?: Partial<MenuPoint>, focusFirst?: boolean) => Promise<void>;
  menu: () => HTMLElement | null;
  focused: () => string | null | undefined;
  key: (key: string, init?: object) => Promise<Event>;
}

async function withMenu(run: (harness: Harness) => Promise<void>) {
  const window = new Window({ url: 'https://example.com', width: 1000, height: 800 });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  // happy-dom has no layout, so the menu gets a fixed size.
  Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => MENU.width });
  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => MENU.height });
  const { createRoot } = await import('react-dom/client');
  const list = document.createElement('div');
  list.tabIndex = 0;
  const container = document.createElement('div');
  document.body.append(list, container);
  const scrollRef = createRef<HTMLElement>() as { current: HTMLElement | null };
  scrollRef.current = list;
  const root = createRoot(container);
  const ran: string[] = [];
  let closed = 0;
  let opening = 0;
  const act1 = (id: string, label: string, group: number, extra: Partial<MenuAction> = {}): MenuAction =>
    ({ id, label, icon: Folder, group, disabled: false,
      // Records where focus is when the action runs: it must be back on the list by then.
      run: () => ran.push(`${id}:${document.activeElement === list ? 'list' : 'elsewhere'}`), ...extra });
  const items = [
    act1('open', 'Open', 0), act1('open-tab', 'Open in new tab', 0, { href: '#/folder/docs/', run: undefined }),
    act1('download', 'Download', 1, { disabled: true }), act1('delete', 'Delete…', 2),
  ];
  const open: Harness['open'] = (at = {}, focusFirst = true) => act(async () => root.render(
    <ContextMenu key={++opening} label="Actions for docs" items={items} at={{ x: 100, y: 100, ...at }} focusFirst={focusFirst}
      scrollRef={scrollRef} returnFocus={() => list.focus()} onClose={() => { closed++; root.render(null); }} />));
  try {
    await run({
      window, list, ran, open, closed: () => closed,
      menu: () => container.querySelector<HTMLElement>('[role="menu"]'),
      focused: () => document.activeElement?.textContent || document.activeElement?.getAttribute('role'),
      key: async (key, init = {}) => {
        const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }) as unknown as Event;
        await act(async () => { document.activeElement!.dispatchEvent(event); });
        return event;
      },
    });
  } finally {
    await act(async () => root.unmount());
    for (const key of Object.keys(globalThis)) {
      if (!(key in previous)) delete (globalThis as Record<string, unknown>)[key];
    }
    Object.defineProperties(globalThis, previous);
    await window.happyDOM.close();
  }
}

test('arrows wrap, Home and End jump, and a letter finds the next match', async () => {
  await withMenu(async ({ open, key, focused, menu }) => {
    await open();
    expect(menu()!.getAttribute('aria-label')).toBe('Actions for docs');
    expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(2);
    expect(focused()).toBe('Open');
    await key('ArrowUp');
    expect(focused()).toBe('Delete…');
    await key('ArrowDown');
    expect(focused()).toBe('Open');
    await key('End');
    expect(focused()).toBe('Delete…');
    await key('Home');
    expect(focused()).toBe('Open');
    await key('o');
    expect(focused()).toBe('Open in new tab');
    await key('d');
    expect(focused()).toBe('Download');
    await key('D');
    expect(focused()).toBe('Delete…');
  });
});

test('a menu opened by mouse highlights nothing until a key or the mouse moves', async () => {
  await withMenu(async ({ open, key, focused }) => {
    await open({}, false);
    expect(document.activeElement!.getAttribute('role')).toBe('menu');
    await key('ArrowUp');
    expect(focused()).toBe('Delete…');
    await open({}, false);
    await key('ArrowDown');
    expect(focused()).toBe('Open');
  });
});

test('Enter, Space and a click run an entry once focus is back on the list', async () => {
  await withMenu(async ({ open, key, ran, menu, closed }) => {
    await open();
    await key('Enter');
    expect(menu()).toBeNull();
    await open();
    await key('End');
    await key(' ');
    await open();
    await act(async () => menu()!.querySelector<HTMLElement>('button')!.click());
    expect(ran).toEqual(['open:list', 'delete:list', 'open:list']);
    expect(closed()).toBe(3);
  });
});

test('an unavailable entry can be reached but does nothing', async () => {
  await withMenu(async ({ open, key, ran, menu, focused, closed }) => {
    await open();
    await key('d');
    expect(focused()).toBe('Download');
    expect(document.activeElement!.getAttribute('aria-disabled')).toBe('true');
    await key('Enter');
    await key(' ');
    await act(async () => (document.activeElement as HTMLElement).click());
    expect(ran).toEqual([]);
    expect(closed()).toBe(0);
    expect(menu()).not.toBeNull();
  });
});

test('Open in new tab is a real link', async () => {
  await withMenu(async ({ open, menu, window }) => {
    await open();
    const link = menu()!.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('#/folder/docs/');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    // The link keeps the browser's own menu; the rest of our menu has none.
    const rightClick = async (on: Element) => {
      const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }) as unknown as Event;
      await act(async () => { on.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await rightClick(link)).toBe(false);
    expect(await rightClick(menu()!.querySelector('button')!)).toBe(true);
    await act(async () => { link.dispatchEvent(new window.MouseEvent('auxclick', { bubbles: true, button: 1 }) as unknown as Event); });
    expect(menu()).toBeNull();
  });
});

test('Escape and Tab close it, give focus back and stay out of the page behind', async () => {
  await withMenu(async ({ open, key, menu, list }) => {
    const seen: string[] = [];
    const listen = (event: Event) => seen.push((event as KeyboardEvent).key);
    window.addEventListener('keydown', listen);
    for (const name of ['Escape', 'Tab']) {
      await open();
      expect((await key(name)).defaultPrevented).toBe(true);
      expect(menu()).toBeNull();
      expect(document.activeElement === list).toBe(true);
    }
    await open();
    await key('ArrowDown');
    await key('Enter');
    expect(seen).toEqual([]);
  });
});

test('a click outside, a scroll of the list and a resize close it', async () => {
  await withMenu(async ({ open, menu, list, window }) => {
    const fire = (target: EventTarget, type: string) =>
      act(async () => { target.dispatchEvent(new window.MouseEvent(type, { bubbles: true }) as unknown as Event); });
    await open();
    await fire(menu()!.querySelector('button')!, 'mousedown');
    expect(menu()).not.toBeNull();
    await fire(document.body, 'mousedown');
    expect(menu()).toBeNull();
    expect(document.activeElement === list).toBe(true);

    await open();
    // A late report of the scroll that came before the menu is not a new one.
    await fire(list, 'scroll');
    expect(menu()).not.toBeNull();
    list.scrollTop = 40;
    await fire(list, 'scroll');
    expect(menu()).toBeNull();

    await open();
    await fire(globalThis.window, 'resize');
    expect(menu()).toBeNull();
  });
});

test('it stays inside the window, opening upward near the bottom', async () => {
  await withMenu(async ({ open, menu }) => {
    const at = () => [menu()!.style.left, menu()!.style.top];
    await open({ x: 300, y: 250 });
    expect(at()).toEqual(['300px', '250px']);
    await open({ x: 990, y: 250 });
    expect(at()).toEqual([`${1000 - MENU.width - 8}px`, '250px']);
    await open({ x: 300, y: 790 });
    expect(at()).toEqual(['300px', `${790 - MENU.height}px`]);
    // By keyboard it ends above the row, so the row stays visible.
    await open({ x: 300, y: 790, above: 754 });
    expect(at()).toEqual(['300px', `${754 - MENU.height}px`]);
  });
});
