"use client";

/**
 * A single-line field that wraps long values instead of scrolling. Typed or
 * pasted line breaks become spaces. Enter submits the form like an input,
 * unless onEnter is given. A hidden copy of the text in the same grid cell
 * sets the height.
 */

import type { KeyboardEvent, Ref, TextareaHTMLAttributes } from "react";

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange" | "rows"> & {
  ref?: Ref<HTMLTextAreaElement>;
  value: string;
  onValue: (value: string) => void;
  /** Called on Enter instead of submitting the form. */
  onEnter?: () => void;
  /** Classes for the wrapper, for layout in a row (flex-1, min-w-0). */
  boxClassName?: string;
};

export function LineField({
  ref,
  value,
  onValue,
  onEnter,
  onKeyDown,
  className = "",
  boxClassName = "",
  placeholder,
  ...rest
}: Props) {
  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (onEnter) onEnter();
    else e.currentTarget.form?.requestSubmit();
  };
  return (
    <div className={`grid grid-cols-[minmax(0,1fr)] ${boxClassName}`}>
      <span
        aria-hidden
        className={`${className} os-field-measure invisible col-start-1 row-start-1 whitespace-pre-wrap [overflow-wrap:anywhere]`}
      >
        {/* Empty fields match the placeholder height. The trailing space keeps an empty last line's height. */}
        {value || placeholder}{" "}
      </span>
      <textarea
        {...rest}
        ref={ref}
        rows={1}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onValue(e.target.value.replace(/[\r\n]+/g, " "))}
        onKeyDown={keyDown}
        className={`${className} col-start-1 row-start-1 resize-none overflow-hidden [overflow-wrap:anywhere]`}
      />
    </div>
  );
}
