"use client";

/** Confirms before a link joins or opens someone else's space. */

import { useEffect, useRef } from "react";
import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { sharedSpaceOf } from "@/lib/spaces/shared";
import { nameableUnasked } from "@/lib/spaces/invitations";
import { breakAtDots } from "./registry";

export function JoinLinkDialog({
  kind,
  space,
  owner,
  onJoin,
  onCancel,
}: {
  kind: "chat" | "shared" | "open";
  space: string;
  owner: string;
  onJoin: () => void;
  onCancel: () => void;
}) {
  // A did:web document is served by the owner's own host, so show the DID
  // until the user confirms.
  const handles = useResolvedHandles(nameableUnasked(owner) ? [owner] : []);
  const handle = handles.data?.[owner];
  const who = handle && handle !== owner ? `@${handle}` : owner;
  const what = kind === "chat" ? "chat" : kind === "open" ? "space" : (sharedSpaceOf(space)?.kind ?? "space");
  const verb = kind === "open" ? "Open" : "Join";

  const box = useRef<HTMLDivElement>(null);

  const cancel = useRef(onCancel);
  useEffect(() => {
    cancel.current = onCancel;
  });

  // Escape cancels and Tab is trapped inside. Registered once so desktop
  // re-renders don't move focus.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel.current();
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
  }, []);

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center p-4 pt-[22vh]"
      style={{ background: "var(--scrim)" }}
      role="dialog"
      aria-modal="true"
      aria-label={`${verb} ${what}`}
      onClick={onCancel}
    >
      <div ref={box} className="os-window w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-col gap-3 p-4">
          <p className="text-[13px] leading-snug text-ink [overflow-wrap:anywhere]">
            {kind === "chat" ? "Join chat with " : `${verb} ${what} from `}
            {breakAtDots(who)}?
          </p>
          <div className="flex items-center gap-3">
            <button type="button" className="os-btn" autoFocus onClick={onJoin}>
              {verb}
            </button>
            <button type="button" className="os-btn-quiet" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
