import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, FileUp } from 'lucide-react';

interface ConnectionImportButtonProps {
  onSharedFile: () => void;
  onGaleonExport: () => void;
}

/** A disclosure with ordinary, tabbable buttons; selecting a source does not read any file. */
export function ConnectionImportButton({ onSharedFile, onGaleonExport }: ConnectionImportButtonProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [open]);

  function choose(action: () => void) {
    setOpen(false);
    // Give the dialog/file picker a stable element to restore focus to. Keep
    // the picker call synchronous with the user's click (browser activation).
    trigger.current?.focus();
    action();
  }

  return (
    <div ref={root} className="sm:relative"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
          trigger.current?.focus();
        }
      }}>
      <button ref={trigger} type="button" aria-label="Import connection" aria-expanded={open} aria-controls={panelId}
        onClick={() => setOpen((wasOpen) => !wasOpen)}
        className="inline-flex items-center gap-2 rounded-lg border border-zinc-200 px-3 py-2.5 text-sm font-medium text-zinc-600 hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-teal-500 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800">
        <FileUp size={15} aria-hidden="true" /><span>Import<span className="hidden sm:inline"> connection</span></span><ChevronDown size={14} aria-hidden="true" />
      </button>
      <div id={panelId} hidden={!open} role="group" aria-label="Import source"
        className="absolute inset-x-0 top-full z-40 mt-1 rounded-lg border border-zinc-200 bg-white p-1 shadow-lg sm:left-auto sm:right-0 sm:w-52 dark:border-zinc-700 dark:bg-zinc-900">
        <button type="button" onClick={() => choose(onSharedFile)} className={optionClass}>Shared connection file</button>
        <button type="button" onClick={() => choose(onGaleonExport)} className={optionClass}>Galeon export</button>
      </div>
    </div>
  );
}

const optionClass = 'block w-full rounded-md px-3 py-2.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-teal-500 dark:text-zinc-200 dark:hover:bg-zinc-800';
