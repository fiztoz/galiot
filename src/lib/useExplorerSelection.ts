import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { ObjectRow } from '../db/client';
import type { ObjectFilters } from '../db/queries';

export interface LassoState {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ExplorerSelectionOptions {
  rows: ObjectRow[];
  rowHeight: number;
  viewMode: 'list' | 'grid';
  virtualizer: Pick<Virtualizer<HTMLDivElement, Element>, 'scrollToIndex'>;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** A changed search or filter drops the selection, then runs `onFiltersChanged`. */
  filters: ObjectFilters;
  onFiltersChanged: () => void;
  /** A refresh replaces the loaded pages, so a new generation drops the selection. */
  listingGeneration: string | undefined;
}

/** Selection, anchor and lasso state of the object table, with the handlers that change it. */
export function useExplorerSelection({
  rows, rowHeight, viewMode, virtualizer, scrollRef, filters, onFiltersChanged, listingGeneration,
}: ExplorerSelectionOptions) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [lasso, setLasso] = useState<LassoState | null>(null);
  const anchorKeyRef = useRef<string | null>(null);
  const lassoOriginRef = useRef<{ x: number; y: number } | null>(null);

  // A changed search or filter invalidates selection even within the same folder,
  // so the selection never contains rows the filters hide.
  useEffect(() => {
    setSelected(current => current.size ? new Set() : current);
    anchorKeyRef.current = null;
    lassoOriginRef.current = null;
    setLasso(null);
    onFiltersChanged();
  }, [filters, onFiltersChanged]);

  // A refresh replaces the loaded pages, including a refresh from another tab.
  // Drop implicit selection, but leave an already reviewed delete plan alone.
  useLayoutEffect(() => {
    setSelected(current => current.size ? new Set() : current);
    anchorKeyRef.current = null;
    lassoOriginRef.current = null;
    setLasso(null);
  }, [listingGeneration]);

  const handleRowClick = useCallback(
    (event: ReactMouseEvent, row: ObjectRow, index: number) => {
      if (event.shiftKey && anchorKeyRef.current) {
        const anchorIndex = rows.findIndex((r) => r.key === anchorKeyRef.current);
        if (anchorIndex !== -1) {
          const start = Math.min(anchorIndex, index);
          const end = Math.max(anchorIndex, index);
          setSelected(new Set(rows.slice(start, end + 1).map((r) => r.key)));
          return;
        }
      }

      if (event.metaKey || event.ctrlKey) {
        const next = new Set(selected);
        if (next.has(row.key)) {
          next.delete(row.key);
        } else {
          next.add(row.key);
        }
        anchorKeyRef.current = row.key;
        setSelected(next);
        return;
      }

      anchorKeyRef.current = row.key;
      setSelected(new Set([row.key]));
    },
    [rows, selected],
  );

  /** Arrow-key selection over the visible rows; shift extends from the anchor. */
  const moveSelection = useCallback(
    (delta: number, extend: boolean) => {
      if (rows.length === 0) return;
      const current = [...selected].pop() ?? null;
      const currentIdx = current ? rows.findIndex((row) => row.key === current) : -1;
      const from = currentIdx === -1 ? (delta > 0 ? -1 : 0) : currentIdx;
      const nextIdx = Math.min(rows.length - 1, Math.max(0, from + delta));
      const nextKey = rows[nextIdx]?.key;
      if (!nextKey) return;
      if (extend) {
        const anchor = anchorKeyRef.current ?? nextKey;
        anchorKeyRef.current = anchor;
        const anchorIdx = rows.findIndex((row) => row.key === anchor);
        const [lo, hi] = anchorIdx <= nextIdx ? [anchorIdx, nextIdx] : [nextIdx, anchorIdx];
        setSelected(new Set(rows.slice(lo, hi + 1).map((row) => row.key)));
      } else {
        anchorKeyRef.current = nextKey;
        setSelected(new Set([nextKey]));
      }
      if (viewMode === 'list') virtualizer.scrollToIndex(nextIdx, { align: 'auto' });
    },
    [rows, selected, viewMode, virtualizer],
  );

  /** The most recently selected row, which arrow keys move from. */
  const activeOptionIndex = useMemo(() => {
    const last = [...selected].at(-1);
    return last === undefined ? -1 : rows.findIndex((row) => row.key === last);
  }, [rows, selected]);

  // Lasso selection (list view): drag on empty space to rubber-band rows.
  const handleLassoStart = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || viewMode !== 'list') return;
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    lassoOriginRef.current = { x: event.clientX, y: event.clientY };
    setLasso({ left: 0, top: 0, width: 0, height: 0 });
  }, [viewMode]);

  const handleLassoMove = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const origin = lassoOriginRef.current;
    const el = scrollRef.current;
    if (!origin || !el) return;

    const rect = el.getBoundingClientRect();
    const left = Math.min(origin.x, event.clientX) - rect.left;
    const top = Math.min(origin.y, event.clientY) - rect.top + el.scrollTop;

    setLasso({
      left,
      top,
      width: Math.abs(event.clientX - origin.x),
      height: Math.abs(event.clientY - origin.y),
    });
  }, [scrollRef]);

  const handleLassoEnd = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const origin = lassoOriginRef.current;
      const el = scrollRef.current;
      lassoOriginRef.current = null;
      setLasso(null);
      if (!origin || !el) return;

      const rect = el.getBoundingClientRect();
      const top = Math.min(origin.y, event.clientY) - rect.top + el.scrollTop;
      const bottom = Math.max(origin.y, event.clientY) - rect.top + el.scrollTop;
      if (bottom <= top) return;

      const first = Math.max(0, Math.floor(top / rowHeight));
      const last = Math.min(rows.length - 1, Math.ceil(bottom / rowHeight) - 1);
      if (last < first) return;

      const picked = rows.slice(first, last + 1);
      if (picked.length === 0) return;

      setSelected((current) => {
        if (!(event.metaKey || event.ctrlKey)) {
          return new Set(picked.map((r) => r.key));
        }
        const next = new Set(current);
        for (const row of picked) next.add(row.key);
        return next;
      });
      anchorKeyRef.current = picked[picked.length - 1]?.key ?? null;
    },
    [rows, rowHeight, scrollRef],
  );

  /** Opening a menu ends a lasso: on a Mac, Ctrl + click starts one and opens the menu together. */
  const cancelLasso = useCallback(() => {
    lassoOriginRef.current = null;
    setLasso(null);
  }, []);

  /**
   * The selection a right-click on `row` acts on: the current one when the row
   * is part of it, else that row alone.
   */
  const selectForMenu = useCallback((row: ObjectRow): ReadonlySet<string> => {
    if (selected.has(row.key)) return selected;
    const only = new Set([row.key]);
    anchorKeyRef.current = row.key;
    setSelected(only);
    return only;
  }, [selected]);

  const selectedRows = useMemo(() => rows.filter((r) => selected.has(r.key)), [rows, selected]);

  return {
    selected, setSelected, selectedRows, anchorKeyRef, lasso, activeOptionIndex,
    handleRowClick, moveSelection, handleLassoStart, handleLassoMove, handleLassoEnd,
    cancelLasso, selectForMenu,
  };
}
