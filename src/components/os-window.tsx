"use client";

/**
 * Window frame with a title bar (drag to move, double-click to maximize),
 * close button, resize handle and focus ordering. On small screens windows
 * fill the desktop.
 */

import { useEffect, useRef, useState } from "react";
import { MIN_SIZE, useWindows, type OsWindowKind } from "@/stores/windows";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import { copyText, useCtxMenu, type CtxItem } from "./context-menu";
import { CopyButton } from "./copy-button";
import { CloseIcon, ExternalIcon, FolderIcon, MaximizeIcon, MinusIcon } from "./icons";

/**
 * Returns an action that opens the record's folder with it selected, when
 * the window's URI names a record in a space. App views of notes or events
 * use this too. Spaces and domains have no folder, so they return null.
 */
function revealFor(uri: string | undefined): (() => void) | null {
  if (!uri) return null;
  const parsed = parseAtIdentifier(uri);
  if (parsed.kind !== "space-record") return null;
  return () =>
    useWindows.getState().revealRecord(parsed.space, parsed.author.raw, parsed.collection, parsed.rkey);
}

/**
 * Color of a window's top edge line: RGB for explorer levels (space,
 * collection, record) and the accent for apps. Drawn as the top border so
 * it follows the rounded corners.
 */
function levelColor(level: "space" | "folder" | "record" | "app", front: boolean): string {
  const base =
    level === "space"
      ? "var(--red)"
      : level === "folder"
        ? "var(--green)"
        : level === "record"
          ? "var(--blue)"
          : "var(--c)";
  return `color-mix(in srgb, ${base} ${front ? "85%" : "40%"}, transparent)`;
}

export function OsWindowFrame({
  id,
  x,
  y,
  z,
  front,
  width,
  height,
  max,
  label,
  title,
  uri,
  level,
  icon,
  onClose,
  children,
}: {
  id: string;
  x: number;
  y: number;
  z: number;
  front: boolean;
  width: number;
  height: number;
  max: boolean;
  label: string;
  title: React.ReactNode;
  /** The window's canonical identifier, shown in a bottom strip. Click to copy. */
  uri?: { value: string; href?: string };
  /**
   * Hierarchy level, shown as a colored top line in RGB order: space = red,
   * folder = green, record = blue. Apps (Notes, Contacts, Chat) get the
   * accent line and their icon in the title bar instead. Auxiliary windows
   * (info, domain, lexicon.store) pass nothing.
   */
  level?: "space" | "folder" | "record" | "app";
  /** App icon shown before the title. Apps only. */
  icon?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const focus = useWindows((s) => s.focus);
  const move = useWindows((s) => s.move);
  const resize = useWindows((s) => s.resize);
  const toggleMax = useWindows((s) => s.toggleMax);
  const minimize = useWindows((s) => s.minimize);
  const rootRef = useRef<HTMLDivElement>(null);
  const kind: OsWindowKind = id.split(":")[0] as OsWindowKind;
  const min = MIN_SIZE[kind] ?? { w: 360, h: 280 };
  /** The move in progress, with the last pointer position. */
  const drag = useRef<{
    startX: number;
    startY: number;
    baseX: number;
    baseY: number;
    last: { x: number; y: number } | null;
  } | null>(null);
  const sizing = useRef<{
    startX: number;
    startY: number;
    baseW: number;
    baseH: number;
    last: { w: number; h: number } | null;
  } | null>(null);

  const isDesktop = () =>
    typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches;

  // On phones windows fill the desktop, so only the front one takes focus and taps.
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const sync = () => setNarrow(!mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // A window that comes to the front takes keyboard focus, unless focus is
  // already inside it. This covers opening, raising and the window above closing.
  useEffect(() => {
    const root = rootRef.current;
    if (!front || !root || root.contains(document.activeElement)) return;
    root.focus({ preventScroll: true });
  }, [front]);

  // ---- context menu -------------------------------------------------------
  // Replace the browser menu inside windows. Children with their own menu
  // stop the event first, and text fields keep the native menu (paste,
  // spellcheck).
  const ctx = useCtxMenu();
  const reveal = revealFor(uri?.value);
  const onFrameContextMenu = (e: React.MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('input, textarea, [contenteditable="true"]')) return;
    const items: CtxItem[] = [
      // Phones have no dock to restore a minimized window from.
      ...(isDesktop() ? [{ label: "Minimize", onSelect: () => minimize(id) }] : []),
      { label: max ? "Restore" : "Maximize", onSelect: () => toggleMax(id) },
      { label: "Close", onSelect: onClose },
      ...(uri
        ? [
            { label: "Copy URI", sep: true, onSelect: () => void copyText(uri.value) },
            ...(reveal ? [{ label: "Show in folder", onSelect: reveal }] : []),
            ...(uri.href ? [{ label: "Inspect in Taproot", href: uri.href }] : []),
          ]
        : []),
    ];
    ctx.open(e, items);
  };

  // ---- keep windows on screen --------------------------------------------
  /**
   * The desktop element the window is positioned in. Not parentElement,
   * because a window may be inside a display:contents wrapper (minimized
   * windows are), which has no box and reports zero size.
   */
  const desktopBox = () => {
    const box = rootRef.current?.offsetParent as HTMLElement | null;
    return box && box.clientWidth > 0 ? box : null;
  };
  /**
   * Clamps the position so the controls (top left) and part of the title
   * bar on the right stay on screen. A window wider than the desktop can
   * extend off the left so its right side stays reachable.
   */
  const clampPos = (nx: number, ny: number): { x: number; y: number } => {
    const box = desktopBox();
    const pw = box?.clientWidth ?? window.innerWidth;
    const ph = box?.clientHeight ?? window.innerHeight;
    return {
      x: Math.min(Math.max(nx, Math.min(0, pw - width)), pw - 120),
      y: Math.min(Math.max(ny, 0), ph - 48),
    };
  };
  // Pull back windows left off screen, e.g. after the desktop shrank.
  useEffect(() => {
    if (max || !isDesktop()) return;
    const check = () => {
      // Skip if the desktop isn't laid out yet.
      if ((desktopBox()?.clientWidth ?? 0) < 320) return;
      const c = clampPos(x, y);
      if (c.x !== x || c.y !== y) move(id, c.x, c.y);
    };
    check();
    window.addEventListener("resize", check);
    // A minimized window is display:none and can't be measured. Restoring
    // it triggers a resize, which re-clamps.
    const box = rootRef.current;
    const ro = box && typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    if (ro && box) ro.observe(box);
    return () => {
      window.removeEventListener("resize", check);
      ro?.disconnect();
    };
    // clampPos reads width from props and the parent from the DOM.
  }, [id, x, y, width, max, move]);

  // ---- drag to move -------------------------------------------------------
  const onTitlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, a, input, select")) return;
    if (!isDesktop() || max) return;
    // Prevent native selection and drag-and-drop, which would select text in
    // other windows and cancel the pointer mid-move.
    e.preventDefault();
    drag.current = { startX: e.clientX, startY: e.clientY, baseX: x, baseY: y, last: null };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onTitlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current || !rootRef.current) return;
    // Clamp during the move, not only on release, so the title bar can't go
    // under the menu bar or past the desktop's edges.
    const c = clampPos(
      drag.current.baseX + (e.clientX - drag.current.startX),
      drag.current.baseY + (e.clientY - drag.current.startY),
    );
    drag.current.last = c;
    rootRef.current.style.left = `${c.x}px`;
    rootRef.current.style.top = `${c.y}px`;
  };
  /** Final position: the release point, or the last move position. */
  const endDrag = (at: { x: number; y: number } | null) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    const to = at ?? d.last;
    if (to) {
      const c = clampPos(to.x, to.y);
      // The DOM was moved directly during the drag. Set it to the clamped
      // position now, because if that equals the stored position React
      // won't re-render and the window would stay where it was dropped.
      if (rootRef.current) {
        rootRef.current.style.left = `${c.x}px`;
        rootRef.current.style.top = `${c.y}px`;
      }
      move(id, c.x, c.y);
    } else if (rootRef.current) {
      rootRef.current.style.left = `${x}px`;
      rootRef.current.style.top = `${y}px`;
    }
  };
  const onTitlePointerUp = (e: React.PointerEvent<HTMLDivElement>) =>
    endDrag(
      drag.current
        ? {
            x: drag.current.baseX + (e.clientX - drag.current.startX),
            y: drag.current.baseY + (e.clientY - drag.current.startY),
          }
        : null,
    );
  /**
   * The pointer was cancelled or capture ended before release (browsers
   * differ on the order). Cancel events have no usable coordinates, so keep
   * the last move position, or the original one if it never moved.
   */
  const onTitlePointerCancel = () => endDrag(null);

  // ---- resize handle ------------------------------------------------------
  const onSizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDesktop() || max) return;
    e.preventDefault();
    sizing.current = { startX: e.clientX, startY: e.clientY, baseW: width, baseH: height, last: null };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onSizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!sizing.current || !rootRef.current) return;
    const w = Math.max(min.w, sizing.current.baseW + (e.clientX - sizing.current.startX));
    const h = Math.max(min.h, sizing.current.baseH + (e.clientY - sizing.current.startY));
    sizing.current.last = { w, h };
    rootRef.current.style.width = `${w}px`;
    rootRef.current.style.height = `${h}px`;
  };
  const endSize = (at: { w: number; h: number } | null) => {
    const sz = sizing.current;
    if (!sz) return;
    sizing.current = null;
    const to = at ?? sz.last;
    if (to) {
      // As with moving, the store clamps to the minimum size, and an
      // unchanged store would leave the directly set DOM size in place.
      if (rootRef.current) {
        rootRef.current.style.width = `${Math.max(min.w, to.w)}px`;
        rootRef.current.style.height = `${Math.max(min.h, to.h)}px`;
      }
      resize(id, to.w, to.h);
    } else if (rootRef.current) {
      rootRef.current.style.width = `${width}px`;
      rootRef.current.style.height = `${height}px`;
    }
  };
  const onSizePointerUp = (e: React.PointerEvent<HTMLDivElement>) =>
    endSize(
      sizing.current
        ? {
            w: sizing.current.baseW + (e.clientX - sizing.current.startX),
            h: sizing.current.baseH + (e.clientY - sizing.current.startY),
          }
        : null,
    );
  const onSizePointerCancel = () => endSize(null);

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label={label}
      data-front={front}
      data-app={level === "app" ? "true" : undefined}
      data-level={level}
      className={`os-window os-window-abs absolute ${max ? "os-window-max" : ""}`}
      style={{
        ...(max
          ? { zIndex: z }
          : { left: x, top: y, zIndex: z, width, height, maxWidth: "calc(100vw - 16px)" }),
        ...(level ? { "--level": levelColor(level, front) } : {}),
      }}
      tabIndex={-1}
      inert={narrow && !front}
      onPointerDownCapture={() => focus(id)}
      onFocusCapture={() => {
        if (!front) focus(id);
      }}
      onContextMenu={onFrameContextMenu}
    >
      <div
        className="os-titlebar"
        onPointerDown={onTitlePointerDown}
        onPointerMove={onTitlePointerMove}
        onPointerUp={onTitlePointerUp}
        onPointerCancel={onTitlePointerCancel}
        onLostPointerCapture={onTitlePointerCancel}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest("button, a, input, select")) return;
          if (isDesktop()) toggleMax(id);
        }}
      >
        <button type="button" className="os-wbtn" aria-label={`Close ${label}`} onClick={onClose}>
          <CloseIcon size={7} strokeWidth={3} />
        </button>
        <button
          type="button"
          className="os-wbtn hidden md:inline-flex"
          aria-label={`Minimize ${label}`}
          title="Minimize"
          onClick={() => minimize(id)}
        >
          <MinusIcon size={7} strokeWidth={3} />
        </button>
        <button
          type="button"
          className="os-wbtn hidden md:inline-flex"
          aria-label={max ? "Restore window size" : "Maximize window"}
          title={max ? "Restore" : "Maximize"}
          onClick={() => toggleMax(id)}
        >
          <MaximizeIcon size={7} strokeWidth={3} />
        </button>
        {icon && (
          <span className="ml-0.5 inline-flex shrink-0 text-accent" aria-hidden>
            {icon}
          </span>
        )}
        {title}
      </div>
      <div className="@container relative flex min-h-0 flex-1 flex-col">{children}</div>
      {uri && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line bg-panel px-3 py-1">
          <button
            type="button"
            className="identifier min-w-0 flex-1 cursor-pointer text-left text-[9.5px] leading-snug text-faint hover:text-mut"
            onClick={() => void copyText(uri.value)}
          >
            {uri.value}
          </button>
          <CopyButton value={uri.value} label="Copy URI" size={10} />
          {reveal && (
            <button
              type="button"
              className="os-icon-btn !p-1"
              onClick={reveal}
              title="Show in folder"
              aria-label="Show this record in its folder"
            >
              <FolderIcon size={11} />
            </button>
          )}
          {uri.href && (
            <a
              className="os-icon-btn !p-1"
              href={uri.href}
              target="_blank"
              rel="noreferrer"
              title="Inspect in Taproot"
              aria-label="Inspect in Taproot"
            >
              <ExternalIcon size={11} />
            </a>
          )}
        </div>
      )}
      {!max && (
        <div
          className="absolute bottom-0 right-0 z-10 hidden size-4 cursor-nwse-resize md:block"
          aria-hidden
          onPointerDown={onSizePointerDown}
          onPointerMove={onSizePointerMove}
          onPointerUp={onSizePointerUp}
          onPointerCancel={onSizePointerCancel}
          onLostPointerCapture={onSizePointerCancel}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" className="text-line-strong">
            <path d="M14 6L6 14M14 10l-4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </div>
      )}
      {ctx.element}
    </div>
  );
}
