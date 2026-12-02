"use client";

/**
 * Right-click menus. Usage, one hook per surface:
 *   const ctx = useCtxMenu();
 *   onContextMenu={(e) => ctx.open(e, items)}
 * and render {ctx.element} once in that component. A menu button calls
 * ctx.openFrom(button, items) instead.
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface CtxItem {
  label: string;
  onSelect?: () => void;
  /** Renders as a link (external when http). */
  href?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Draw a separator above this item. */
  sep?: boolean;
}

interface CtxState {
  x: number;
  y: number;
  items: CtxItem[];
  /** The button that opened the menu. It takes focus back on close. */
  from?: HTMLElement;
}

export function useCtxMenu() {
  const [state, setState] = useState<CtxState | null>(null);

  const open = (e: React.MouseEvent, items: CtxItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setState({ x: e.clientX, y: e.clientY, items });
  };
  /** Opens the menu below a button, with focus on the first item. */
  const openFrom = (button: HTMLElement, items: CtxItem[]) => {
    const r = button.getBoundingClientRect();
    setState({ x: r.left, y: r.bottom + 4, items, from: button });
  };
  const close = () => setState(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  // A menu opened from a button takes focus, and gives it back on close.
  useEffect(() => {
    if (!state?.from) return;
    const from = state.from;
    menuRef.current?.querySelector<HTMLElement>(".os-menu-item:not(:disabled)")?.focus();
    return () => {
      // An item that moved focus elsewhere, like Reply to the composer, keeps it.
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost && from.isConnected) from.focus();
    };
  }, [state]);
  /** Arrow keys move between items, and Tab leaves the menu. */
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") {
      // Tab closes the menu. Focus goes back to the opener first, so Tab
      // carries on from there.
      state?.from?.focus();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(".os-menu-item:not(:disabled)"));
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    items[(at + step + items.length) % items.length].focus();
  };

  /** Once the menu has a size, clamp it inside the viewport. */
  const placeMenu = (el: HTMLDivElement | null) => {
    menuRef.current = el;
    if (!el || !state) return;
    const r = el.getBoundingClientRect();
    const maxLeft = window.innerWidth - r.width - 8;
    const maxTop = window.innerHeight - r.height - 8;
    el.style.left = `${Math.max(8, Math.min(state.x, maxLeft))}px`;
    el.style.top = `${Math.max(8, Math.min(state.y, maxTop))}px`;
  };

  // Escape closes the menu.
  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setState(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state]);

  // Portal to the body. Each window is its own stacking context, so a menu
  // rendered inside one would sit below any window above it.
  const element = state ? createPortal(
    <div
      /* pointer-events-auto because this can render inside a
         pointer-events-none layer, like the desktop icon layer. */
      className="pointer-events-auto fixed inset-0 z-[90]"
      onClick={close}
      onContextMenu={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div
        role="menu"
        className="os-ctx"
        ref={placeMenu}
        style={{
          // Rough clamp to keep the menu on screen. placeMenu corrects it
          // once the real size is known.
          left: Math.max(8, Math.min(state.x, (typeof window !== "undefined" ? window.innerWidth : 1200) - 240)),
          top: Math.max(8, Math.min(state.y, (typeof window !== "undefined" ? window.innerHeight : 800) - state.items.length * 34 - 16)),
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onMenuKey}
      >
        {state.items.map((item, i) => (
          <div key={i} className="contents">
            {item.sep && <div className="os-menu-sep" aria-hidden />}
            {item.href ? (
              <a
                className="os-menu-item"
                href={item.href}
                target="_blank"
                rel="noreferrer"
                onClick={close}
                onKeyDown={(e) => {
                  // Menu items activate with Space too. Buttons already do.
                  if (e.key !== " ") return;
                  e.preventDefault();
                  e.currentTarget.click();
                }}
              >
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{item.label}</span>
              </a>
            ) : (
              <button
                type="button"
                className={`os-menu-item ${item.danger ? "!text-red" : ""}`}
                disabled={item.disabled}
                onClick={() => {
                  close();
                  item.onSelect?.();
                }}
              >
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{item.label}</span>
              </button>
            )}
          </div>
        ))}
      </div>
    </div>,
    document.body,
  ) : null;

  return { open, openFrom, close, element };
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard not available, e.g. no permission. Callers can check the result.
    return false;
  }
}
