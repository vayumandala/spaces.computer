"use client";

/**
 * Shows an error as one line saying what failed, an optional retry, and
 * a details toggle with the full technical message.
 */

import { useState } from "react";
import { Refusal, XrpcError } from "@/lib/spaces/errors";

/** A short description of what failed, plus the underlying error message. */
export interface Failure {
  text: string;
  detail?: string;
}

/**
 * Builds a Failure from a caught error. A Refusal uses its own message. An
 * expired session adds "Sign in again." Other errors keep their message as
 * the detail.
 */
export function failure(text: string, e: unknown): Failure {
  if (e instanceof Refusal) return { text: e.message };
  if (e instanceof XrpcError && e.error === "SessionExpired") return { text: `${text} Sign in again.` };
  return { text, detail: e instanceof Error ? e.message : String(e) };
}

export function ErrorLine({
  text,
  detail,
  onRetry,
  className = "",
}: {
  /** What failed, e.g. "Couldn't load your contacts." */
  text: string;
  /** Full error message, shown on request. Hidden if it matches text. */
  detail?: string;
  onRetry?: () => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const extra = detail && detail.trim() && detail.trim() !== text.trim() ? detail.trim() : null;
  return (
    <div className={`font-mono text-[10.5px] text-red [overflow-wrap:anywhere] ${className}`} role="alert">
      <span>{text}</span>
      {onRetry && (
        <button type="button" className="os-link ml-2 cursor-pointer" onClick={onRetry}>
          retry
        </button>
      )}
      {extra && (
        <button
          type="button"
          className="os-link ml-2 cursor-pointer"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? "hide details" : "details"}
        </button>
      )}
      {open && extra && <p className="identifier mt-1 whitespace-pre-wrap text-faint">{extra}</p>}
    </div>
  );
}
