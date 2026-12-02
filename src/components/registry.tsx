"use client";

/**
 * The serializable registry shape /api/registry sends to the client, shared
 * naming and heuristic helpers, and the React context that holds it.
 */

import { createContext, useContext } from "react";
import { EMPTY_REGISTRY, type OsRegistry } from "@/lib/lexicon/slim-registry";

export { EMPTY_REGISTRY, type OsCollectionInfo, type OsRegistry, type OsSpaceType } from "@/lib/lexicon/slim-registry";

export const LOADING_REGISTRY: OsRegistry = { ...EMPTY_REGISTRY, loading: true };

const RegistryContext = createContext<OsRegistry>(EMPTY_REGISTRY);
export const RegistryProvider = RegistryContext.Provider;
export function useRegistry(): OsRegistry {
  return useContext(RegistryContext);
}

/** Priority order for the dominant-text heuristic (previews + composer). */
export const DOMINANT_KEYS = [
  "text",
  "title",
  "name",
  "detail",
  "body",
  "content",
  "message",
  "note",
  "description",
  "label",
] as const;

/** First dominant-capable key among a collection's declared properties. */
export function dominantKeyFromProps(props: string[]): string | null {
  for (const k of DOMINANT_KEYS) if (props.includes(k)) return k;
  return null;
}

export function lastSegment(nsid: string): string {
  const parts = nsid.split(".");
  return parts[parts.length - 1] ?? nsid;
}

export function titleCaseSegment(seg: string): string {
  const spaced = seg
    .replace(/[-_]/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Display name for a space type: registry name ?? last segment title-cased. */
export function spaceTypeName(registry: OsRegistry, nsid: string): string {
  const decl = registry.spaceTypes.find((t) => t.nsid === nsid);
  return decl?.name ?? titleCaseSegment(lastSegment(nsid));
}

/** The dominant text of a record value, or null when nothing qualifies. */
const TIME_KEYS = new Set([
  "createdAt",
  "updatedAt",
  "publishedAt",
  "indexedAt",
  "modifiedAt",
  "lastUpdated",
  "recordedAt",
  "expiresAt",
  "deletedAt",
]);
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export function dominantText(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  for (const k of DOMINANT_KEYS) {
    const v = obj[k];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  // Skip date-like strings, since timestamps aren't useful as headlines.
  const longStrings = Object.entries(obj).filter(
    ([k, v]) =>
      k !== "$type" &&
      typeof v === "string" &&
      v.length >= 12 &&
      !TIME_KEYS.has(k) &&
      !ISO_DATETIME.test(v),
  );
  if (longStrings.length === 1) return longStrings[0][1] as string;
  return null;
}

/** Inspection links open the record in atproto.at, the AT Protocol explorer. */
export function atprotoAtUrl(uri: string): string {
  return `https://atproto.at/uri/${uri}`;
}

/**
 * Renders a handle or domain so it wraps after dots instead of mid-word,
 * e.g. "@alice.example.<wrap>com" rather than "example.co<wrap>m".
 */
export function breakAtDots(text: string): React.ReactNode {
  const parts = text.split(".");
  return parts.map((part, i) => (
    <span key={i}>
      {part}
      {i < parts.length - 1 && (
        <>
          .<wbr />
        </>
      )}
    </span>
  ));
}

/**
 * On touch, a tap opens. With a mouse, click selects and double-click
 * opens. Keyboard clicks (Enter/Space, e.detail === 0) always open.
 */
export function opensOnSingleClick(detail: number): boolean {
  if (detail === 0) return true;
  return typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
}
