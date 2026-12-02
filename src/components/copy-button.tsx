"use client";

/**
 * Copy button for identifiers. Shows a check briefly after copying.
 */

import { useEffect, useState } from "react";
import { copyText } from "./context-menu";
import { CheckIcon, CopyIcon } from "./icons";

export function CopyButton({
  value,
  label = "Copy",
  size = 11,
  className = "",
}: {
  value: string;
  label?: string;
  size?: number;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <button
      type="button"
      className={`os-icon-btn !p-1 shrink-0 ${copied ? "text-green" : ""} ${className}`}
      title={copied ? "Copied" : label}
      aria-label={copied ? "Copied" : label}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(value).then((ok) => ok && setCopied(true));
      }}
    >
      {copied ? <CheckIcon size={size} /> : <CopyIcon size={size} />}
    </button>
  );
}
