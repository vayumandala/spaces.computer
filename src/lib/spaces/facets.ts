/**
 * Facets mark the links, mentions and tags in a message's text, as defined
 * by computer.spaces.message. The lexicon uses UTF-8 byte offsets, so all
 * conversion between string indices and bytes happens here.
 */

export const LINK = "computer.spaces.message#link";
export const MENTION = "computer.spaces.message#mention";
export const TAG = "computer.spaces.message#tag";

/** Limits from computer.spaces.message: max facets, and max link length in UTF-8 bytes. */
export const MAX_FACETS = 100;
export const MAX_LINK_LENGTH = 2048;

export interface LinkFeature {
  $type: typeof LINK;
  uri: string;
}
export interface MentionFeature {
  $type: typeof MENTION;
  did: string;
}
export interface TagFeature {
  $type: typeof TAG;
  tag: string;
}
export type FacetFeature = LinkFeature | MentionFeature | TagFeature;

export interface Facet {
  index: { byteStart: number; byteEnd: number };
  features: FacetFeature[];
}

/** A run of text, either plain or with one feature. */
export interface Segment {
  text: string;
  feature?: FacetFeature;
}

/**
 * Map each UTF-16 index to its UTF-8 byte offset. `out[text.length]` is the
 * total byte length. The second half of a surrogate pair is -1, because a
 * facet can't start or end inside a code point.
 */
function byteOffsets(text: string): number[] {
  const out = new Array<number>(text.length + 1);
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    out[i] = bytes;
    if (cp > 0xffff) {
      out[i + 1] = -1;
      i += 2;
    } else {
      i += 1;
    }
    // A lone surrogate encodes as U+FFFD (three bytes), matching TextEncoder.
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  out[text.length] = bytes;
  return out;
}

// A URL runs until whitespace or a quote character. Trailing punctuation and
// unbalanced parens are trimmed afterward.
const URL_RE = /(^|[\s(\[<])((?:https?:\/\/|at:\/\/|at:space\/)[^\s<>"'`]+)/g;
const MENTION_RE = /(^|[\s(\[<])@([A-Za-z0-9][A-Za-z0-9.-]*)/g;

const count = (s: string, ch: string) => s.split(ch).length - 1;

/** Trim trailing punctuation and any closing paren the URL didn't open. */
function trimTrailing(s: string): string {
  for (;;) {
    const last = s[s.length - 1];
    if (!last) return s;
    if (".,;:!?".includes(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")" && count(s, ")") > count(s, "(")) {
      s = s.slice(0, -1);
      continue;
    }
    return s;
  }
}

/**
 * Find links and mentions in text. `mentions` maps handles (without @, any
 * case) to DIDs. An @token with no match stays plain text.
 */
export function detectFacets(text: string, mentions: Record<string, string> = {}): Facet[] {
  const offsets = byteOffsets(text);
  const out: { start: number; end: number; feature: FacetFeature }[] = [];
  // Links over the length limit stay plain text, with no mentions inside.
  const dropped: { start: number; end: number }[] = [];

  URL_RE.lastIndex = 0;
  for (let m = URL_RE.exec(text); m; m = URL_RE.exec(text)) {
    const start = m.index + m[1].length;
    const uri = trimTrailing(m[2]);
    if (/^(?:https?:\/\/|at:\/\/|at:space\/)$/.test(uri)) continue;
    // Over the lexicon's link limit (in bytes): leave as plain text.
    if (offsets[start + uri.length] - offsets[start] > MAX_LINK_LENGTH) {
      dropped.push({ start, end: start + uri.length });
      URL_RE.lastIndex = start + uri.length;
      continue;
    }
    out.push({ start, end: start + uri.length, feature: { $type: LINK, uri } });
    URL_RE.lastIndex = start + uri.length;
  }

  const byHandle = new Map<string, string>();
  for (const [handle, did] of Object.entries(mentions)) {
    byHandle.set(handle.replace(/^@/, "").toLowerCase(), did);
  }
  if (byHandle.size > 0) {
    MENTION_RE.lastIndex = 0;
    for (let m = MENTION_RE.exec(text); m; m = MENTION_RE.exec(text)) {
      const start = m.index + m[1].length;
      const handle = m[2].replace(/[.-]+$/, "");
      const end = start + 1 + handle.length;
      if ([...out, ...dropped].some((f) => start < f.end && end > f.start)) continue;
      const did = byHandle.get(handle.toLowerCase());
      if (!did) continue;
      out.push({ start, end, feature: { $type: MENTION, did } });
    }
  }

  return out
    .sort((a, b) => a.start - b.start)
    // The lexicon's facet limit. Text past it stays plain.
    .slice(0, MAX_FACETS)
    .map((f) => ({
      index: { byteStart: offsets[f.start], byteEnd: offsets[f.end] },
      features: [f.feature],
    }));
}

function knownFeature(f: unknown): f is FacetFeature {
  if (typeof f !== "object" || f === null) return false;
  const v = f as Record<string, unknown>;
  return (
    (v.$type === LINK && typeof v.uri === "string") ||
    (v.$type === MENTION && typeof v.did === "string") ||
    (v.$type === TAG && typeof v.tag === "string")
  );
}

/**
 * Split text into plain and featured runs using its facets. Facets come
 * from other people's records, so any that are out of range, split a code
 * point, or overlap an earlier facet are ignored.
 */
export function segments(text: string, facets: Facet[] | null | undefined): Segment[] {
  if (!Array.isArray(facets) || facets.length === 0) return text ? [{ text }] : [];
  const offsets = byteOffsets(text);
  const total = offsets[text.length];
  const indexAt = new Map<number, number>();
  offsets.forEach((b, i) => {
    if (b >= 0) indexAt.set(b, i);
  });

  const usable = facets
    .filter((f) => {
      const idx = typeof f === "object" && f !== null ? f.index : null;
      if (!idx || typeof idx !== "object") return false;
      const { byteStart, byteEnd } = idx;
      return (
        Number.isInteger(byteStart) &&
        Number.isInteger(byteEnd) &&
        byteStart >= 0 &&
        byteEnd <= total &&
        byteStart < byteEnd &&
        indexAt.has(byteStart) &&
        indexAt.has(byteEnd) &&
        Array.isArray(f.features)
      );
    })
    .sort((a, b) => a.index.byteStart - b.index.byteStart);

  const out: Segment[] = [];
  let cursor = 0;
  let lastEnd = 0;
  for (const f of usable) {
    if (f.index.byteStart < lastEnd) continue;
    const start = indexAt.get(f.index.byteStart)!;
    const end = indexAt.get(f.index.byteEnd)!;
    if (start > cursor) out.push({ text: text.slice(cursor, start) });
    const feature = f.features.find(knownFeature);
    out.push(feature ? { text: text.slice(start, end), feature } : { text: text.slice(start, end) });
    cursor = end;
    lastEnd = f.index.byteEnd;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor) });
  return out;
}
