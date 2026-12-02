"use client";

/**
 * Opens a space by URI. Spaces aren't listed until mounted, so a new member
 * needs the URI to open one the first time.
 */

import { useEffect, useRef, useState } from "react";
import { identifierFromPasted, parseAtIdentifier } from "@/lib/spaces/uri";
import { CloseIcon } from "./icons";
import { LineField } from "./line-field";
import { useModal } from "./use-modal";

export function MountDialog({
  open,
  onClose,
  onOpen,
}: {
  open: boolean;
  onClose: () => void;
  /** Opens a space or record identifier the way a deep link does. */
  onOpen: (identifier: string) => boolean;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useModal(open, boxRef, onClose);

  useEffect(() => {
    if (open) {
      setError(null);
      inputRef.current?.focus();
    }
  }, [open]);

  if (!open) return null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    // Enter submits even while the mount button is disabled.
    if (!value.trim()) return;
    const identifier = identifierFromPasted(value);
    const parsed = parseAtIdentifier(identifier);
    if (parsed.kind === "space" || parsed.kind === "space-record") {
      if (!onOpen(identifier)) return;
      setValue("");
      onClose();
    } else if (parsed.kind === "at-uri") {
      setError(
        "Not a space address. Use the form at:space/owner/type/key.",
      );
    } else {
      setError(parsed.reason);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center p-4 pt-[22vh]"
      style={{ background: "var(--scrim)" }}
      role="dialog"
      aria-modal="true"
      aria-label="Mount a space"
      onClick={onClose}
    >
      <div ref={boxRef} className="os-window w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="os-titlebar !cursor-default">
          <button type="button" className="os-wbtn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={7} strokeWidth={3} />
          </button>
          <span className="text-[12px] font-semibold text-ink">Mount a space</span>
        </div>
        <form onSubmit={submit} className="flex flex-col gap-3 p-4">
          <LineField
            ref={inputRef}
            value={value}
            onValue={(next) => {
              setValue(next);
              // Clear the error when the input changes, since it refers to the old value.
              setError(null);
            }}
            placeholder="paste a space or record link"
            spellCheck={false}
            autoCapitalize="none"
            className="os-line-input w-full"
          />
          {error && <p className="text-[12px] leading-relaxed text-red [overflow-wrap:anywhere]">{error}</p>}
          <div className="flex items-center gap-3">
            <button type="submit" className="os-btn" disabled={value.trim().length === 0}>
              mount
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
