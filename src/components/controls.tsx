"use client";

/**
 * Shared vayumandala controls: chip choices (used instead of a native
 * select) and a typeahead line with inline completion (used instead of a
 * dropdown).
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon } from "./icons";
import { LineField } from "./line-field";

export function ChipChoice<T extends string>({
  value,
  options,
  onChange,
  captions,
  label,
  disabled = false,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  /** One-line caption shown under the row for the active choice. */
  captions?: Partial<Record<T, string>>;
  /** The group's name for assistive technology. */
  label: string;
  /** Shows the choice without letting it change. */
  disabled?: boolean;
}) {
  const captionId = useId();
  const rowRef = useRef<HTMLDivElement>(null);
  /** Arrow keys move the choice, as in a radio group. */
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Start from the focused chip. With no choice made, that is the first.
    const radios = Array.from(rowRef.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []);
    const focused = radios.indexOf(document.activeElement as HTMLElement);
    const at = focused >= 0 ? focused : Math.max(0, options.findIndex((o) => o.value === value));
    const step =
      e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    const to = e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : step ? (at + step + options.length) % options.length : -1;
    if (to < 0) return;
    e.preventDefault();
    // Focus follows the choice once it changes. A choice that is refused,
    // like one made while busy, leaves focus where it is.
    followRef.current = true;
    onChange(options[to].value);
  };
  const followRef = useRef(false);
  useEffect(() => {
    if (!followRef.current) return;
    followRef.current = false;
    rowRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [value]);
  const caption = captions?.[value];
  return (
    <div className="flex flex-col gap-1.5">
      <div
        ref={rowRef}
        role="radiogroup"
        aria-label={label}
        aria-disabled={disabled || undefined}
        aria-describedby={caption ? captionId : undefined}
        className="flex flex-wrap items-center gap-1.5"
        onKeyDown={onKey}
        onBlur={() => (followRef.current = false)}
      >
        {options.map((o, i) => {
          const on = value === o.value;
          // With no choice made, the first chip takes the tab stop.
          const stop = on || (i === 0 && !options.some((x) => x.value === value));
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={stop ? 0 : -1}
              className={`os-chip ${on ? "on" : ""}`}
              disabled={disabled}
              onClick={() => onChange(o.value)}
            >
              {on && <CheckIcon size={10} aria-hidden />}
              {o.label}
            </button>
          );
        })}
      </div>
      {caption && (
        <p id={captionId} className="font-mono text-[9.5px] leading-relaxed text-faint">
          {caption}
        </p>
      )}
    </div>
  );
}

export interface TypeaheadItem {
  /** The value the input completes to (mono, e.g. an NSID). */
  value: string;
  /** Optional human name, searched too and shown on the hint line. */
  name?: string | null;
  /** Small extra on the hint line (e.g. "3 collections"). */
  detail?: string;
}

/**
 * Text field with inline autocomplete. The best prefix match shows as
 * faint text after the caret, and Tab or the right arrow accepts it. Other
 * matches are listed on a hint line below, with a count of the rest. Long
 * values wrap onto more lines.
 */
export function TypeaheadLine({
  value,
  onChange,
  items,
  placeholder,
  label,
  autoFocus,
  maxHints = 4,
}: {
  value: string;
  onChange: (v: string) => void;
  items: TypeaheadItem[];
  placeholder: string;
  /** The field's name for assistive technology. */
  label?: string;
  autoFocus?: boolean;
  maxHints?: number;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);

  /** Escape hides the completion and hints until the value changes. */
  const [dismissed, setDismissed] = useState(false);
  const [dismissedValue, setDismissedValue] = useState(value);
  if (dismissedValue !== value) {
    setDismissedValue(value);
    setDismissed(false);
  }

  const q = value.trim().toLowerCase();
  const ghost =
    !dismissed && q.length > 0
      ? (items.find((i) => i.value.toLowerCase().startsWith(q))?.value.slice(
          value.trim().length,
        ) ?? "")
      : "";

  // Only draw the completion when it fits in the field, so it isn't cut off
  // at the bottom. Tab accepts it either way.
  const [ghostFits, setGhostFits] = useState(true);
  useLayoutEffect(() => {
    const el = ghostRef.current;
    if (!el) return;
    const check = () => setGhostFits(el.scrollHeight <= el.clientHeight + 1);
    check();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [value, ghost, focused]);
  const matches =
    q.length > 0
      ? items
          .filter(
            (i) =>
              i.value.toLowerCase().includes(q) ||
              (i.name ?? "").toLowerCase().includes(q),
          )
          // Hide the hint when the field already holds the only match.
          .filter((i, _n, all) => !(all.length === 1 && i.value.toLowerCase() === q))
      : [];
  const hints = dismissed ? [] : matches.slice(0, maxHints);

  const accept = () => {
    if (!ghost) return false;
    onChange(value.trim() + ghost);
    return true;
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative">
        {/* The ghost layer sits behind the field with the same box, font
            and wrapping, so the completion lines up after the typed text. */}
        <div
          ref={ghostRef}
          aria-hidden
          className="os-line-input pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap border-transparent [overflow-wrap:anywhere]"
        >
          <span className="invisible">{value}</span>
          {focused && <span className={ghostFits ? "text-faint" : "invisible"}>{ghost}</span>}
        </div>
        <LineField
          ref={inputRef}
          value={value}
          onValue={onChange}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && (hints.length > 0 || ghost)) {
              e.preventDefault();
              e.stopPropagation();
              setDismissed(true);
              return;
            }
            if (e.key === "Tab") {
              // Complete the prefix match, or else take the first hint. Only
              // prevent default when the value changed, so Tab can still
              // move focus.
              if (accept()) {
                e.preventDefault();
              } else if (hints.length > 0 && hints[0].value !== value) {
                onChange(hints[0].value);
                e.preventDefault();
              }
            }
            if (
              e.key === "ArrowRight" &&
              ghost &&
              inputRef.current?.selectionStart === value.length
            ) {
              if (accept()) e.preventDefault();
            }
          }}
          placeholder={placeholder}
          aria-label={label}
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          autoFocus={autoFocus}
          className="os-line-input relative w-full bg-transparent"
        />
      </div>
      {hints.length > 0 && (
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-mono text-[10px] leading-relaxed text-faint">
          {hints.map((h) => (
            <button
              key={h.value}
              type="button"
              className="min-w-0 cursor-pointer text-left [overflow-wrap:anywhere] hover:text-ink"
              onClick={() => onChange(h.value)}
            >
              {h.name ? (
                <>
                  <span className="text-ink-2">{h.name}</span> {h.value}
                </>
              ) : (
                h.value
              )}
              {h.detail && <> · {h.detail}</>}
            </button>
          ))}
          {matches.length > hints.length && <span>{matches.length - hints.length} more</span>}
        </p>
      )}
    </div>
  );
}

export const POLICY_OPTIONS = [
  { value: "member-list", label: "member-list" },
  { value: "public", label: "public" },
  { value: "managing-app", label: "managing-app" },
] as const;

export const POLICY_CAPTIONS = {
  "member-list": "only members you add",
  public: "anyone",
  "managing-app": "an app you name decides who reads and writes",
} as const;

/** Only offered when a space is already personal, to keep it that way. */
export const ONLY_ME_OPTION = { value: "only-me", label: "only-me" } as const;
export const ONLY_ME_CAPTION = "only you";

/** Write policy options. managing-app is left out because an app sets both policies or neither. */
export const WRITE_POLICY_OPTIONS = [
  { value: "member-list", label: "member-list" },
  { value: "public", label: "public" },
] as const;

export const WRITE_POLICY_CAPTIONS = {
  "member-list": "only members you add",
  public: "anyone (expect spam)",
} as const;
