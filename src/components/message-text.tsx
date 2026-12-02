"use client";

/**
 * Renders a chat message with its facets. Web links become links, at:// URIs
 * become chips that open a window, and mentions become chips that open the
 * person. No link previews are fetched, because a fetch would tell the
 * link's sender that it was read, and from where.
 */

import type { MouseEvent, ReactNode } from "react";
import { emoticonsToEmoji } from "@/lib/emoji";
import { LINK, MENTION, segments, type Facet } from "@/lib/spaces/facets";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import { atprotoAtUrl } from "./registry";

/** Body font plus the platform emoji fonts, so emoji render in color. */
export const MESSAGE_FONT =
  "var(--font-inter), ui-sans-serif, system-ui, 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif";

/** Inline chip. On the reader's own tinted bubble its border uses the accent. */
const chipClass = (mine: boolean | undefined) =>
  `inline-flex max-w-full cursor-pointer items-baseline gap-1 rounded-[6px] border px-1.5 text-left align-baseline font-mono text-[10.5px] leading-[1.5] text-ink-2 hover:bg-hover hover:text-ink ${
    mine ? "border-[var(--c-border)]" : "border-line hover:border-line-strong"
  }`;

/** Link label: the full URL without its scheme. */
function linkLabel(uri: string): string {
  return uri.replace(/^https?:\/\//i, "");
}

/**
 * Whether this app can open an at:// URI (a space or a record in one).
 * Public repo URIs open in the explorer instead.
 */
function opensHere(uri: string): boolean {
  const kind = parseAtIdentifier(uri).kind;
  return kind === "space" || kind === "space-record";
}

/** Wrap every case-insensitive occurrence of `q` in a mark. */
function marked(text: string, q: string | undefined, keyBase: string): ReactNode {
  if (!q) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: ReactNode[] = [];
  let i = 0;
  let n = 0;
  for (;;) {
    const at = lower.indexOf(needle, i);
    if (at < 0) break;
    if (at > i) parts.push(text.slice(i, at));
    parts.push(
      <mark key={`${keyBase}-${n++}`} className="rounded-sm bg-accent-soft text-ink">
        {text.slice(at, at + q.length)}
      </mark>,
    );
    i = at + q.length;
  }
  if (parts.length === 0) return text;
  if (i < text.length) parts.push(text.slice(i));
  return parts;
}

export interface MessageTextProps {
  text: string;
  facets?: Facet[] | null;
  /** Sent by the reader, so the bubble is accent-tinted. */
  mine?: boolean;
  /** Emoji-only message, shown large with no bubble. */
  big?: boolean;
  /** Search term to highlight. */
  highlight?: string;
  onOpenAt?: (uri: string, e: MouseEvent) => void;
  onOpenContact?: (did: string, e: MouseEvent) => void;
}

export function MessageText({
  text,
  facets,
  mine,
  big,
  highlight,
  onOpenAt,
  onOpenContact,
}: MessageTextProps) {
  const runs = segments(text, facets);
  const q = highlight?.trim() || undefined;
  const chip = chipClass(mine);
  return (
    <p
      className={`whitespace-pre-wrap break-words text-ink ${
        big ? "text-[26px] leading-tight" : "text-[13px] leading-relaxed"
      }`}
      style={{ fontFamily: MESSAGE_FONT }}
    >
      {runs.map((run, i) => {
        const f = run.feature;
        if (f?.$type === LINK && /^https?:\/\//i.test(f.uri)) {
          return (
            <a
              key={i}
              href={f.uri}
              target="_blank"
              rel="noreferrer noopener"
              className="os-link break-all"
            >
              {marked(linkLabel(f.uri), q, `l${i}`)}
            </a>
          );
        }
        if (f?.$type === LINK && /^at:(\/\/|space\/)/.test(f.uri)) {
          // The chip shows the full URI, wrapped.
          if (!opensHere(f.uri)) {
            // Public network data opens in Taproot.
            return (
              <a
                key={i}
                href={atprotoAtUrl(f.uri)}
                target="_blank"
                rel="noreferrer noopener"
                className={chip}
              >
                <span className="identifier min-w-0">{marked(f.uri, q, `a${i}`)}</span>
              </a>
            );
          }
          return (
            <button
              key={i}
              type="button"
              className={chip}
              onClick={(e) => onOpenAt?.(f.uri, e)}
            >
              <span className="identifier min-w-0">{marked(f.uri, q, `a${i}`)}</span>
            </button>
          );
        }
        if (f?.$type === MENTION) {
          return (
            <button
              key={i}
              type="button"
              className={chip}
              onClick={(e) => onOpenContact?.(f.did, e)}
            >
              <span className="identifier min-w-0">{marked(run.text, q, `m${i}`)}</span>
            </button>
          );
        }
        // Plain text, plus facets we don't render (odd link schemes, tags).
        return <span key={i}>{marked(emoticonsToEmoji(run.text), q, `t${i}`)}</span>;
      })}
    </p>
  );
}
