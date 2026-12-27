import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { MenuAction } from '../lib/objectActions';

export interface MenuPoint {
  x: number;
  /** Where the menu starts when it opens downward. */
  y: number;
  /** Where it ends when it opens upward: the top of the row for a menu opened by keyboard. */
  above?: number;
}

interface ContextMenuProps {
  label: string;
  items: readonly MenuAction[];
  at: MenuPoint;
  /** A menu opened by keyboard starts on its first entry; by mouse, no entry is highlighted yet. */
  focusFirst: boolean;
  /** Scrolling this element moves the rows away from the menu, so it closes. */
  scrollRef: RefObject<HTMLElement | null>;
  /** Gives focus back to whatever the menu was opened on. */
  returnFocus: () => void;
  onClose: () => void;
}

const EDGE = 8;

// The app draws a ring on whatever has keyboard focus (app.css). It goes inside the entry, and never round the whole menu.
const ITEM_CLASS =
  'w-full flex items-center gap-2 px-3 py-1.5 text-left cursor-default select-none outline-offset-[-2px]! aria-disabled:opacity-50';
const NORMAL_CLASS = 'text-zinc-700 dark:text-zinc-200 focus:bg-teal-50 dark:focus:bg-teal-950/60';
const DANGER_CLASS = 'text-red-600 dark:text-red-400 focus:bg-red-50 dark:focus:bg-red-950/40';

/**
 * Themed right-click menu. Focus lives on the entries: arrows wrap round,
 * Home/End jump, a printable character jumps to the next match, Enter/Space
 * run, Escape and Tab close. Unavailable entries can be reached, so a screen
 * reader announces them, but do nothing.
 *
 * Mount it with a new `key` for each opening: place and focus are set once.
 */
export function ContextMenu({ label, items, at, focusFirst, scrollRef, returnFocus, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const callbacks = useRef({ returnFocus, onClose });
  useLayoutEffect(() => { callbacks.current = { returnFocus, onClose }; });

  const entries = () => [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const focusEntry = (entry: HTMLElement | undefined) => entry?.focus({ preventScroll: true });

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { offsetWidth: width, offsetHeight: height } = menu;
    const lastLeft = window.innerWidth - width - EDGE;
    const lastTop = window.innerHeight - height - EDGE;
    const upward = (at.above ?? at.y) - height;
    setPlace({
      left: Math.max(EDGE, Math.min(at.x, lastLeft)),
      top: at.y <= lastTop ? at.y : Math.max(EDGE, upward >= EDGE ? upward : lastTop),
    });
    (focusFirst ? entries()[0] ?? menu : menu).focus({ preventScroll: true });
    return () => {
      // Closed from outside, by a refresh for example: focus must not drop to the page.
      if (menu.contains(document.activeElement)) callbacks.current.returnFocus();
    };
    // Place and first focus belong to this opening only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const close = () => callbacks.current.onClose();
    const onMouseDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) close();
    };
    const scroller = scrollRef.current;
    const scrolledTo = scroller?.scrollTop;
    // The scroll that brought the active row into view reports itself late; it is not a new one.
    const onScroll = () => { if (scroller?.scrollTop !== scrolledTo) close(); };
    document.addEventListener('mousedown', onMouseDown, true);
    scroller?.addEventListener('scroll', onScroll);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      scroller?.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', close);
    };
  }, [scrollRef]);

  /** Focus goes back first, so an action that opens a text box keeps the focus it takes. */
  const close = () => {
    returnFocus();
    onClose();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    // The list and the panels behind the menu have keys of their own.
    event.stopPropagation();
    const all = entries();
    const current = all.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusEntry(all[(current + 1) % all.length]);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusEntry(all[current <= 0 ? all.length - 1 : current - 1]);
        break;
      case 'Home':
        event.preventDefault();
        focusEntry(all[0]);
        break;
      case 'End':
        event.preventDefault();
        focusEntry(all.at(-1));
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (!event.repeat) all[current]?.click();
        break;
      case 'Escape':
      case 'Tab':
        event.preventDefault();
        close();
        break;
      default: {
        if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return;
        const char = event.key.toLowerCase();
        for (let step = 1; step <= all.length; step++) {
          const index = (current + step) % all.length;
          if (items[index]?.label.toLowerCase().startsWith(char)) {
            focusEntry(all[index]);
            break;
          }
        }
      }
    }
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => {
        // "Open in new tab" is a link, so it keeps the browser's own link menu.
        if (!(event.target as Element).closest('a[href]')) event.preventDefault();
      }}
      style={place ?? { left: 0, top: 0 }}
      className="fixed z-50 min-w-44 max-w-[calc(100vw-1rem)] max-h-[calc(100vh-1rem)] overflow-y-auto py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl text-xs outline-none!"
    >
      {items.map((item, index) => {
        const Icon = item.icon;
        const shared = {
          role: 'menuitem',
          tabIndex: -1,
          'aria-disabled': item.disabled || undefined,
          className: `${ITEM_CLASS} ${item.id === 'delete' ? DANGER_CLASS : NORMAL_CLASS}`,
          // Only a real movement highlights: the menu can appear under a resting mouse.
          onMouseMove: (event: React.MouseEvent<HTMLElement>) => {
            if ((event.movementX || event.movementY) && document.activeElement !== event.currentTarget) {
              focusEntry(event.currentTarget);
            }
          },
        };
        const content = <><Icon size={14} className="flex-none" aria-hidden="true" />{item.label}</>;
        return (
          <Fragment key={item.id}>
            {index > 0 && items[index - 1]?.group !== item.group && (
              <div role="separator" className="my-1 border-t border-zinc-200 dark:border-zinc-700" />
            )}
            {item.href !== undefined ? (
              <a {...shared} href={item.href} target="_blank" rel="noopener noreferrer"
                onClick={close} onAuxClick={(event) => { if (event.button === 1) close(); }}>
                {content}
              </a>
            ) : (
              <button {...shared} type="button" onClick={() => {
                if (item.disabled) return;
                close();
                item.run?.();
              }}>
                {content}
              </button>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
