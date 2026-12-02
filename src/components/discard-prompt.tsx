"use client";

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useDiscardPrompt } from "@/stores/discard-prompt";

/** Confirms before leaving would discard unsaved work. */
export function DiscardPrompt() {
  const answer = useDiscardPrompt((s) => s.answer);
  const box = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Escape cancels, Tab cycles inside the dialog, and focus is restored on close.
  useEffect(() => {
    if (!answer) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") answer(false);
      if (e.key !== "Tab") return;
      const items = Array.from(box.current?.querySelectorAll<HTMLElement>("button") ?? []);
      if (items.length === 0) return;
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (at <= 0 ? items.length - 1 : at - 1) : at === items.length - 1 ? 0 : at + 1;
      e.preventDefault();
      items[next].focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus();
    };
  }, [answer]);
  if (!answer) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-start justify-center p-4 pt-[22vh]"
      style={{ background: "var(--scrim)" }}
      role="alertdialog"
      aria-modal="true"
      aria-label="Discard unsaved changes?"
      onClick={() => answer(false)}
    >
      <div ref={box} className="os-window w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-col gap-3 p-4">
          <p className="text-[13.5px] text-ink">Discard unsaved changes?</p>
          <div className="flex items-center gap-3">
            <button type="button" className="os-btn-danger" onClick={() => answer(true)}>
              Discard
            </button>
            <button ref={cancelRef} type="button" className="os-btn-quiet" onClick={() => answer(false)}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
