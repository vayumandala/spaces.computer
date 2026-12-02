"use client";

/**
 * Bookmarks are computer.spaces.bookmark records in the home space, one per
 * link, keyed by a TID. A bookmark is a web address or an at:// URI, with an
 * optional title, note and tags.
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import {
  useSpaceAccess,
  useSpaceContents,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import { createSpaceRecord, deleteSpaceRecord, editSpaceRecord, type RecordVersion } from "./client";
import type { SessionFetch } from "./credential";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { BOOKMARK_COLLECTION, homeSpaceUri, withHomeSpace } from "./home";
import { recordDate } from "./tid";
import { parseAtIdentifier } from "./uri";
import { Refusal, XrpcError } from "./errors";
import { extraFields } from "./extra";
import { plainLabel } from "@/lib/plain-text";

export interface Bookmark {
  rkey: string;
  /** The unmodified version this bookmark was read or written from. */
  original?: SpaceRecord;
  /** The link: http(s) or at://. */
  url: string;
  /** Display name. If absent, the host is shown. */
  title?: string;
  note?: string;
  tags: string[];
  createdAt: string;
  /** Last edit time. Absent until the first edit. */
  updatedAt?: string;
  /** Fields from other clients that this app doesn't read. Written back unchanged. */
  extra?: Record<string, unknown>;
}

/** The stored record. url and createdAt are always set, the rest only when present. */
interface BookmarkValue {
  $type: string;
  url: string;
  title?: string;
  note?: string;
  tags?: string[];
  createdAt: string;
  updatedAt?: string;
}

export const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 64;

/** Trim, returning undefined for empty strings so the field is omitted. */
function clean(s: string | undefined): string | undefined {
  const t = s?.trim();
  return t ? t : undefined;
}

// ---- links -----------------------------------------------------------------

/** Matches a scheme, but not a host followed by a port ("localhost:3000", "example.com:8080/x"). */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i;

/** True for at:// and at:space/ URIs, and the at:/ form browsers collapse to. */
export function isAtUri(s: string): boolean {
  return /^at:(\/{1,2}|space\/)/i.test(s.trim());
}

/**
 * Normalize a pasted link, or return null if it isn't one. A bare host
 * ("example.com/page") gets https://. Links with a scheme must be http or
 * https and include a host. Valid at:// URIs are kept as written.
 */
export function normalizeUrl(input: string): string | null {
  const s = input.trim();
  if (!s || /\s/.test(s)) return null;
  if (isAtUri(s)) return parseAtIdentifier(s).kind === "invalid" ? null : s;
  const withScheme = SCHEME_RE.test(s) ? s : `https://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  // "https:evil.example/x" parses with that host, but in an href the browser
  // resolves it against this page: https://spaces.computer/evil.example/x.
  if (!/^https?:\/\//i.test(withScheme)) return null;
  // A host with no dot ("https://hello") is almost always a typo or a word.
  // localhost is the exception.
  if (!u.hostname || (!u.hostname.includes(".") && u.hostname !== "localhost")) return null;
  return withScheme;
}

/**
 * What to show when a bookmark has no title: the host without "www.", or
 * the account (handle or DID) for an at:// URI. Falls back to the full link.
 */
export function hostOf(url: string): string {
  if (isAtUri(url)) {
    const parsed = parseAtIdentifier(url);
    return parsed.kind === "invalid" ? url : parsed.authority.raw;
  }
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
}

// ---- tags ------------------------------------------------------------------

/**
 * Parse tags from typed input. Splits on commas or spaces, lowercases,
 * limits each to 64 characters, removes duplicates, and keeps at most 20.
 */
export function parseTags(input: string): string[] {
  const out: string[] = [];
  for (const raw of input.split(/[,\s]+/)) {
    const tag = raw.trim().toLowerCase().slice(0, MAX_TAG_LENGTH);
    if (!tag || out.includes(tag)) continue;
    out.push(tag);
    if (out.length === MAX_TAGS) break;
  }
  return out;
}

/** Every tag in use with its bookmark count, sorted by name. */
export function tagsOf(bookmarks: Pick<Bookmark, "tags">[]): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const b of bookmarks) {
    for (const t of b.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

// ---- records ---------------------------------------------------------------

/**
 * Only http(s) and at:// links can be opened. The slashes are required
 * because "https:host/x" would open a path on this site.
 */
export function isLinkable(url: string): boolean {
  if (isAtUri(url)) return true;
  if (!/^https?:\/\//i.test(url.trim())) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

const BOOKMARK_FIELDS = ["$type", "url", "title", "note", "tags", "createdAt", "updatedAt"] as const;

export function bookmarkFromRecord(r: SpaceRecord): Bookmark | null {
  if (r.collection !== BOOKMARK_COLLECTION) return null;
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<
    string,
    unknown
  >;
  if (typeof v.url !== "string" || !v.url) return null;
  // Bookmarks saved before slashes were required ("https:example.org") are
  // read as that host so they still show and open correctly.
  const url = /^https?:(?!\/\/)/i.test(v.url.trim()) ? v.url.trim().replace(/^(https?):\/?/i, "$1://") : v.url;
  // Drop other schemes so a record written by another client or host can't
  // put a script URI behind "open".
  if (!isLinkable(url)) return null;
  const tags = Array.isArray(v.tags)
    ? parseTags(v.tags.filter((t): t is string => typeof t === "string").join(" "))
    : [];
  const extra = extraFields(v, BOOKMARK_FIELDS);
  return {
    rkey: r.rkey,
    original: r,
    url,
    ...(typeof v.title === "string" && plainLabel(v.title) ? { title: plainLabel(v.title) } : {}),
    ...(typeof v.note === "string" && v.note.trim() ? { note: v.note } : {}),
    tags,
    createdAt:
      typeof v.createdAt === "string"
        ? v.createdAt
        : (recordDate(r)?.toISOString() ?? ""),
    ...(typeof v.updatedAt === "string" && v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    ...(extra ? { extra } : {}),
  };
}

/** Build the record to write, leaving out empty fields. */
export function bookmarkRecord(b: Bookmark): BookmarkValue {
  const title = clean(b.title);
  const note = clean(b.note);
  return {
    ...b.extra,
    $type: BOOKMARK_COLLECTION,
    url: b.url,
    ...(title ? { title } : {}),
    ...(note ? { note } : {}),
    ...(b.tags.length > 0 ? { tags: b.tags } : {}),
    createdAt: b.createdAt || new Date().toISOString(),
    ...(b.updatedAt ? { updatedAt: b.updatedAt } : {}),
  };
}

/** The edit pane's fields as typed. Tags stay one string until parsed. */
export interface Draft {
  title: string;
  tags: string;
  note: string;
}

export const draftOf = (b: Bookmark): Draft => ({
  title: b.title ?? "",
  tags: b.tags.join(", "),
  note: b.note ?? "",
});

/** Apply a draft to a bookmark. Empty fields are removed. */
export function applyDraft(b: Bookmark, d: Draft): Bookmark {
  const next: Bookmark = { ...b, tags: parseTags(d.tags) };
  if (d.title.trim()) next.title = d.title.trim();
  else delete next.title;
  if (d.note.trim()) next.note = d.note;
  else delete next.note;
  return next;
}

/**
 * Return a new draft when the record changed elsewhere, or null to keep the
 * current one. Only an unedited draft (matching what was last saved or
 * opened) is replaced. Differences from the app's own tidying (trimmed
 * title, parsed tags) don't count as changes.
 */
export function draftFollowing(draft: Draft, lastSaved: string | undefined, record: Bookmark): Draft | null {
  if (JSON.stringify(draft) !== lastSaved) return null;
  const fresh = draftOf(record);
  if (JSON.stringify(fresh) === lastSaved) return null;
  // Same as applyDraft: a blank note is dropped, others are kept as typed.
  const tidy = (d: Draft) => JSON.stringify([d.title.trim(), parseTags(d.tags), d.note.trim() ? d.note : ""]);
  if (tidy(draft) === tidy(fresh)) return null;
  return fresh;
}

/** Newest first. Ties within the same second sort by key, newest first. */
export function sortBookmarks(bookmarks: Bookmark[]): Bookmark[] {
  return [...bookmarks].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.rkey.localeCompare(a.rkey),
  );
}

// ---- reading ---------------------------------------------------------------

/** Bookmarks from the home space, newest first, plus the query state. */
export function useBookmarks() {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const space = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);

  const bookmarks = useMemo(() => {
    const mine: Bookmark[] = [];
    for (const r of contents.data?.records ?? []) {
      if (r.author !== session?.did) continue;
      const b = bookmarkFromRecord(r);
      if (b) mine.push(b);
    }
    return sortBookmarks(mine);
  }, [contents.data?.records, session?.did]);

  // The first add creates the home space. The contents query stays off until
  // the access query sees the space, so refresh must re-run access too.
  // If the space is ready and lists my repo, only contents need re-reading.
  // Otherwise (no home yet, or I haven't written to it) the writer list is
  // stale as well.
  const ready =
    access.data?.state === "ready" && access.data.repos.some((r) => r.did === session?.did);
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
        q.queryKey[0] === "my-spaces" ||
        (!ready && q.queryKey[0] === "space-access" && q.queryKey[2] === space),
    });
  }, [queryClient, space, ready]);

  // No home space yet is the normal first state. The first write creates it.
  const accessError =
    access.data &&
    access.data.state !== "ready" &&
    access.data.state !== "absent" &&
    access.data.state !== "no-session"
      ? access.data.error
      : null;

  return {
    session,
    bookmarks,
    isLoading: access.isLoading || contents.isLoading,
    error: access.error ?? contents.error ?? accessError,
    /** My own repo failed to load, so the list is incomplete. */
    ownRepoFailed: !!session && (contents.data?.failures ?? []).some((f) => f.did === session.did),
    refresh,
  };
}

// ---- writing ---------------------------------------------------------------

/**
 * Add a bookmark. The link is used as given, so normalize it first. Returns
 * the written bookmark with its key. Creates the home space if needed.
 */
export async function addBookmark(
  did: string,
  input: { url: string; title?: string; note?: string; tags?: string[] },
): Promise<Bookmark> {
  const fresh: Omit<Bookmark, "rkey"> = {
    url: input.url,
    ...(clean(input.title) ? { title: clean(input.title) } : {}),
    ...(clean(input.note) ? { note: input.note } : {}),
    tags: input.tags ?? [],
    createdAt: new Date().toISOString(),
  };
  const value = bookmarkRecord({ rkey: "", ...fresh });
  const out = await withHomeSpace(did, ({ fetch: f, space }) =>
    createSpaceRecord(f, {
      space,
      repo: did,
      collection: BOOKMARK_COLLECTION,
      record: value,
    }),
  );
  const rkey = out.uri?.split("/").pop();
  if (!rkey) {
    throw new XrpcError(502, "BadResponse", "The bookmark was saved, but no key came back. Refresh to see it.");
  }
  const original = { author: did, collection: BOOKMARK_COLLECTION, rkey, value, cid: out.cid ?? null, rev: "" };
  return { rkey, ...fresh, original };
}

/**
 * Save only the edited fields against the record the draft opened. `over`
 * is the version on the host that this save replaced.
 */
export async function saveBookmark(
  did: string,
  bookmark: Bookmark,
  draft: Draft,
  canContinue?: () => boolean,
): Promise<{ saved: Bookmark; over?: RecordVersion }> {
  const original = bookmark.original;
  if (!original || original.author !== did) throw new Refusal("Reopen this bookmark before editing.");
  const fetch = await getSessionFetch(did);
  if (!fetch) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const opened = draftOf(bookmark);
  const edited = bookmarkRecord(applyDraft(bookmark, draft));
  const value: Record<string, unknown> = {
    ...(original.value as Record<string, unknown>),
    updatedAt: new Date().toISOString(),
  };
  for (const field of ["title", "note", "tags"] as const) {
    if (draft[field] === opened[field]) continue;
    if (edited[field] === undefined) delete value[field];
    else value[field] = edited[field];
  }
  const whileEditing: SessionFetch = (path, init) => {
    if (canContinue && !canContinue()) throw new Refusal("This bookmark edit is no longer active.");
    return fetch(path, init);
  };
  const out = await editSpaceRecord(whileEditing, homeSpaceUri(did), original, value, { generatedUpdatedAt: true, noun: "bookmark" });
  return { saved: bookmarkFromRecord({ ...original, value: out.value, cid: out.cid ?? null })!, over: out.over };
}

export async function deleteBookmark(did: string, rkey: string): Promise<void> {
  await withHomeSpace(did, ({ fetch: f, space }) =>
    deleteSpaceRecord(f, {
      space,
      repo: did,
      collection: BOOKMARK_COLLECTION,
      rkey,
    }),
  );
}
