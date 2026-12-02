"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { nextInCycle } from "@/lib/focus-cycle";

/** Tab stops. A roving group, like radio chips, has one stop and the rest at tabindex -1. */
const FOCUSABLE = ["a[href]", "button:not([disabled])", "input:not([disabled])", "select:not([disabled])", "textarea:not([disabled])", "[tabindex]"]
  .map((sel) => `${sel}:not([tabindex="-1"])`)
  .join(", ");

/**
 * A blocking dialog over the desktop. While open, the desktop shell is
 * inert, Tab stays inside `box`, and Escape closes. On close, focus goes
 * back to what had it, or to the front window if that is gone.
 */
export function useModal(open: boolean, box: RefObject<HTMLElement | null>, onClose: () => void): void {
  // Read the opener while rendering the open, since a field in the dialog
  // can take focus with autoFocus before any effect runs.
  const focused = () =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const [opener, setOpener] = useState<HTMLElement | null>(() => (open ? focused() : null));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setOpener(open ? focused() : null);
  }
  const openerRef = useRef(opener);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    openerRef.current = opener;
    closeRef.current = onClose;
  });
  useEffect(() => {
    if (!open) return;
    const before = openerRef.current;
    const shell = document.querySelector<HTMLElement>("[data-shell]");
    const wasInert = shell?.inert ?? false;
    if (shell) shell.inert = true;
    if (box.current && !box.current.contains(document.activeElement)) {
      box.current.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      // A prompt opened over this dialog handles its own keys.
      if (document.querySelector('[role="alertdialog"]')) return;
      // A field that used Escape itself, like closing suggestions, keeps it.
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        closeRef.current();
        return;
      }
      // A field that used Tab itself, like a completion, keeps it.
      if (e.key !== "Tab" || e.defaultPrevented || !box.current) return;
      const items = Array.from(box.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null,
      );
      const next = nextInCycle(items.length, items.indexOf(document.activeElement as HTMLElement), e.shiftKey);
      if (next < 0) return;
      e.preventDefault();
      items[next].focus();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (shell) shell.inert = wasInert;
      const back =
        before?.isConnected && !before.closest("[inert]")
          ? before
          : document.querySelector<HTMLElement>('.os-window[data-front="true"]');
      back?.focus({ preventScroll: true });
    };
  }, [open, box]);
}
