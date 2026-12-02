"use client";

/**
 * Icon or list view for browsing windows (a space's collections, the
 * drive's volumes). The user's choice is stored in localStorage per window
 * kind. Without a stored choice, the window width decides: narrow windows
 * open as a list, wide ones as icons. Resizing does not change a stored
 * choice.
 */

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export type ViewMode = "icons" | "list";
export type ViewKind = "space" | "drive";

/** Below this width the grid has one or two columns, so a list is used. */
export const LIST_BELOW = 560;

export function defaultViewFor(width: number): ViewMode {
  return width < LIST_BELOW ? "list" : "icons";
}

function storageKey(kind: ViewKind) {
  return `os-view:${kind}`;
}

export function readStoredView(kind: ViewKind): ViewMode | null {
  try {
    const raw = localStorage.getItem(storageKey(kind));
    return raw === "icons" || raw === "list" ? raw : null;
  } catch {
    return null;
  }
}

export function writeStoredView(kind: ViewKind, mode: ViewMode) {
  try {
    localStorage.setItem(storageKey(kind), mode);
  } catch {
    // Storage unavailable. The choice lasts until the window closes.
  }
}

export function useViewMode(
  kind: ViewKind,
  contentRef: RefObject<HTMLElement | null>,
): { mode: ViewMode; setMode: (m: ViewMode) => void; chosen: boolean } {
  /** null until read. Storage is browser-only, so it is read in an effect. */
  const [stored, setStored] = useState<ViewMode | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  const watched = useRef<{ el: HTMLElement; ro: ResizeObserver } | null>(null);

  useLayoutEffect(() => {
    setStored(readStoredView(kind));
  }, [kind]);

  // The content element can mount and unmount with window state (a space
  // window shows a notice until access is known). So this runs every render
  // and re-observes only when the element changes. It is a layout effect so
  // a narrow window paints as a list from the first frame.
  useLayoutEffect(() => {
    const el = contentRef.current;
    if (el === (watched.current?.el ?? null)) return;
    watched.current?.ro.disconnect();
    watched.current = null;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    watched.current = { el, ro };
  });
  useEffect(
    () => () => {
      watched.current?.ro.disconnect();
      watched.current = null;
    },
    [],
  );

  const setMode = (m: ViewMode) => {
    setStored(m);
    writeStoredView(kind, m);
  };

  const mode = stored ?? (width === null ? "icons" : defaultViewFor(width));
  return { mode, setMode, chosen: stored !== null };
}
