"use client";

/**
 * Journal entries are computer.spaces.journal records in the home space,
 * one per day, keyed by the local date (YYYY-MM-DD).
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import {
  useSpaceAccess,
  useSpaceContents,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { createSpaceRecord, deleteSpaceRecord, getRecord, putSpaceRecord } from "./client";
import { getSpaceCredential } from "./credential";
import { homeSpaceUri, JOURNAL_COLLECTION, withHomeSpace } from "./home";
import { addDays, daysUntil, isDay, isoDay } from "./tasks";
import { recordDate } from "./tid";
import { isRecordGone, Refusal, XrpcError } from "./errors";
import { extraFields } from "./extra";

export type EntryFormat = "text/plain" | "text/markdown";

export interface Entry {
  /** The day, as YYYY-MM-DD. Also the record key. */
  day: string;
  text: string;
  format: EntryFormat;
  /** When the entry was started, as an ISO datetime. */
  createdAt: string;
  /** Last edit time. Absent until the first edit. */
  updatedAt?: string;
  /** Fields from other clients that this app doesn't read. Written back unchanged. */
  extra?: Record<string, unknown>;
}

/** The stored record. text and createdAt are always set, the rest only when present. */
interface EntryValue {
  $type: string;
  text: string;
  format?: EntryFormat;
  createdAt: string;
  updatedAt?: string;
}

// ---- days ------------------------------------------------------------------

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** The local Date at the start of a YYYY-MM-DD day. */
export function dateOfDay(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** The day n days after a day (negative n goes back). */
export function shiftDay(day: string, n: number): string {
  return isoDay(addDays(dateOfDay(day), n));
}

/** The month a day is in, as "YYYY-MM". */
export const monthOf = (day: string): string => day.slice(0, 7);

/** The month n months after a month (negative n goes back). */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * The day a key moves focus to in a Sunday-first month grid. Arrows move a
 * day or a week, Home and End go to the week's start or end, and Page Up
 * and Page Down move a month (clamped to the month's last day). Returns
 * null for other keys.
 */
export function dayForKey(day: string, key: string): string | null {
  const weekday = dateOfDay(day).getDay();
  switch (key) {
    case "ArrowLeft":
      return shiftDay(day, -1);
    case "ArrowRight":
      return shiftDay(day, 1);
    case "ArrowUp":
      return shiftDay(day, -7);
    case "ArrowDown":
      return shiftDay(day, 7);
    case "Home":
      return shiftDay(day, -weekday);
    case "End":
      return shiftDay(day, 6 - weekday);
    case "PageUp":
    case "PageDown": {
      const month = shiftMonth(monthOf(day), key === "PageUp" ? -1 : 1);
      const [y, m] = month.split("-").map(Number);
      const last = new Date(y, m, 0).getDate();
      return `${month}-${String(Math.min(Number(day.slice(8)), last)).padStart(2, "0")}`;
    }
    default:
      return null;
  }
}

/** "September 2026". */
export function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

/**
 * A month as Sunday-first rows of day keys, with null for cells outside the
 * month. Always six rows (the most any month needs) so the calendar height
 * doesn't change between months.
 */
export function monthGrid(month: string): (string | null)[][] {
  const [y, m] = month.split("-").map(Number);
  const lead = new Date(y, m - 1, 1).getDay();
  const count = new Date(y, m, 0).getDate();
  const cells: (string | null)[] = Array<string | null>(lead).fill(null);
  for (let d = 1; d <= count; d++) cells.push(`${month}-${String(d).padStart(2, "0")}`);
  while (cells.length < 42) cells.push(null);
  const rows: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) rows.push(cells.slice(i, i + 7));
  return rows;
}

/** "Wed, Sep 3", with the year added if it isn't the current year. */
export function dateLabel(day: string, today: Date): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = `${WEEKDAYS[new Date(y, m - 1, d).getDay()].slice(0, 3)}, ${MONTHS[m - 1].slice(0, 3)} ${d}`;
  return y === today.getFullYear() ? date : `${date}, ${y}`;
}

/** List label for a day: "Today", "Yesterday", or its dateLabel. */
export function dayLabel(day: string, today: Date): string {
  const n = daysUntil(day, today);
  if (n === 0) return "Today";
  if (n === -1) return "Yesterday";
  return dateLabel(day, today);
}

/** "Saturday, September 6, 2026". */
export function fullDate(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${WEEKDAYS[new Date(y, m - 1, d).getDay()]}, ${MONTHS[m - 1]} ${d}, ${y}`;
}

// ---- text ------------------------------------------------------------------

/** The first non-empty line, trimmed. Used as the list row. */
export function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim())?.trim() ?? "";
}

/**
 * The first line containing the search term, trimmed, or "" if there is no
 * match. Case-insensitive.
 */
export function matchLine(text: string, term: string): string {
  const q = term.trim().toLowerCase();
  if (!q) return "";
  return text.split("\n").find((l) => l.toLowerCase().includes(q))?.trim() ?? "";
}

/**
 * Consecutive days with an entry, counting back from today. If today has no
 * entry yet, counting starts from yesterday. Zero if neither has one.
 */
export function streak(entries: Pick<Entry, "day">[], today: Date): number {
  const days = new Set(entries.map((e) => e.day));
  let cursor = isoDay(today);
  if (!days.has(cursor)) cursor = shiftDay(cursor, -1);
  let n = 0;
  while (days.has(cursor)) {
    n += 1;
    cursor = shiftDay(cursor, -1);
  }
  return n;
}

// ---- records ---------------------------------------------------------------

const ENTRY_FIELDS = ["$type", "text", "format", "createdAt", "updatedAt"] as const;

export function entryFromRecord(r: SpaceRecord): Entry | null {
  if (r.collection !== JOURNAL_COLLECTION) return null;
  if (!isDay(r.rkey)) return null;
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<
    string,
    unknown
  >;
  if (typeof v.text !== "string") return null;
  const extra = extraFields(v, ENTRY_FIELDS);
  return {
    day: r.rkey,
    text: v.text,
    format: v.format === "text/markdown" ? "text/markdown" : "text/plain",
    createdAt:
      typeof v.createdAt === "string"
        ? v.createdAt
        : (recordDate(r)?.toISOString() ?? ""),
    ...(typeof v.updatedAt === "string" && v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    ...(extra ? { extra } : {}),
  };
}

/**
 * Build the record to write. format is omitted for plain text (the
 * default), and updatedAt is omitted until the first edit.
 */
export function entryRecord(e: Entry): EntryValue {
  return {
    ...e.extra,
    $type: JOURNAL_COLLECTION,
    text: e.text,
    ...(e.format === "text/markdown" ? { format: e.format } : {}),
    createdAt: e.createdAt || new Date().toISOString(),
    ...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
  };
}

// ---- reading ---------------------------------------------------------------

/** Entries from the home space, newest day first, plus the query state. */
export function useJournal() {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const space = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);

  const entries = useMemo(() => {
    const mine: Entry[] = [];
    for (const r of contents.data?.records ?? []) {
      if (r.author !== session?.did) continue;
      const e = entryFromRecord(r);
      if (e) mine.push(e);
    }
    return mine.sort((a, b) => b.day.localeCompare(a.day));
  }, [contents.data?.records, session?.did]);

  // The first entry creates the home space. The contents query stays off
  // until the access query sees the space, so refresh must re-run access too.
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
    entries,
    isLoading: access.isLoading || contents.isLoading,
    error: access.error ?? contents.error ?? accessError,
    refresh,
  };
}

// ---- writing ---------------------------------------------------------------

/** The day's current entry on the host, or null if there is none. */
async function readEntry(did: string, day: string): Promise<Entry | null> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const home = homeSpaceUri(did);
  const credential = await getSpaceCredential(did, f, home);
  const identity = await resolveIdentity(did);
  if (!identity?.pds) throw new XrpcError(502, "ServiceNotResolvable", `No PDS for ${did}`);
  let out: { cid?: string; value?: unknown };
  try {
    out = await getRecord(credential.fetch, identity.pds, {
      space: home,
      repo: did,
      collection: JOURNAL_COLLECTION,
      rkey: day,
    });
  } catch (e) {
    // Only when the host names the record as missing. A bare 404 can come
    // from a host or proxy that didn't reach the record at all.
    if (isRecordGone(e)) return null;
    throw e;
  }
  const entry = entryFromRecord({
    collection: JOURNAL_COLLECTION,
    rkey: day,
    cid: out.cid ?? null,
    value: out.value,
    rev: "",
    author: did,
  });
  if (!entry) throw new XrpcError(502, "InvalidResponse", "The saved journal entry could not be read.");
  return entry;
}

/** The range [start, end) of base that x replaced, and the replacement text. */
function changedSpan(base: string, x: string): { start: number; end: number; text: string } {
  const max = Math.min(base.length, x.length);
  let start = 0;
  while (start < max && base[start] === x[start]) start++;
  let tail = 0;
  while (tail < max - start && base[base.length - 1 - tail] === x[x.length - 1 - tail]) tail++;
  return { start, end: base.length - tail, text: x.slice(start, x.length - tail) };
}

/**
 * Merge two versions of a day's text without losing either. With a common
 * base, each side's change is kept. Without one, theirs comes first, then
 * ours, unless one text extends the other.
 */
export function mergeTexts(theirs: string, ours: string, base?: string): string {
  const join = (a: string, b: string) => `${a.replace(/\s+$/, "")}\n\n${b.replace(/^\s+/, "")}`;
  if (base !== undefined) {
    if (ours === base) return theirs;
    if (theirs === base) return ours;
    const t = changedSpan(base, theirs);
    const o = changedSpan(base, ours);
    // Adjacent ranges don't conflict, unless both are insertions at the same
    // point, where the order is ambiguous.
    const sameInsert = o.start === o.end && t.start === t.end && o.start === t.start;
    if (!sameInsert && (o.end <= t.start || t.end <= o.start)) {
      const [a, b] = o.start < t.start || (o.start === t.start && o.end <= t.end) ? [o, t] : [t, o];
      return base.slice(0, a.start) + a.text + base.slice(a.end, b.start) + b.text + base.slice(b.end);
    }
    // Both changed the same place. Keep theirs and append ours, unless
    // their change starts with ours (both typed the same and they kept
    // going). We check the start, not anywhere, because a short addition
    // like "ok" appears in most texts.
    const added = o.text.trim();
    return !added || t.text.trim().startsWith(added) ? theirs : join(theirs, o.text);
  }
  if (ours.startsWith(theirs)) return ours;
  if (theirs.startsWith(ours)) return theirs;
  return join(theirs, ours);
}

/**
 * Save a day's text and return the written entry. `base` is the text the
 * editor was last loaded with or last saved. Changes made elsewhere are
 * merged in (mergeTexts), so the result can contain more than `text`.
 */
export async function saveEntry(
  did: string,
  day: string,
  text: string,
  existing: Entry | undefined,
  base: string,
): Promise<Entry> {
  if (!isDay(day)) throw new XrpcError(400, "InvalidRequest", "The day must be written as YYYY-MM-DD.");
  const now = new Date().toISOString();
  const where = { repo: did, collection: JOURNAL_COLLECTION, rkey: day };
  // A restored draft may still have a base even though the list no longer contains its day.
  if (existing || base.trim()) {
    // Read before writing so that edits from another device can be merged.
    // Space hosts do not yet support an atomic conditional put.
    const theirs = await readEntry(did, day);
    if (!theirs) throw new Refusal("This entry was deleted. Restore it to keep your text.", 409, "EntryDeleted");
    const entry = { ...theirs, text: mergeTexts(theirs.text, text, base), updatedAt: now };
    await withHomeSpace(did, ({ fetch: f, space }) => putSpaceRecord(f, { space, ...where, record: entryRecord(entry) }));
    return entry;
  }
  const fresh: Entry = { day, text, format: "text/plain", createdAt: now };
  return withHomeSpace(did, async ({ fetch: f, space }) => {
    try {
      await createSpaceRecord(f, { space, ...where, record: entryRecord(fresh) });
      return fresh;
    } catch (e) {
      // Only a 400 or 409 can mean the day already exists. Rethrow anything else.
      if (!(e instanceof XrpcError) || (e.status !== 400 && e.status !== 409)) throw e;
      const theirs = await readEntry(did, day);
      if (!theirs) throw e;
      const merged: Entry = { ...theirs, text: mergeTexts(theirs.text, text), updatedAt: now };
      await putSpaceRecord(f, { space, ...where, record: entryRecord(merged) });
      return merged;
    }
  });
}

/**
 * Handle a day's text being erased. The entry is deleted only if it still
 * matches `base`. If it was changed elsewhere, those changes are kept and
 * merged as a save would. Returns null if the day ends up empty (deleted or
 * never existed), otherwise the written entry.
 */
export async function clearEntry(did: string, day: string, base: string): Promise<Entry | null> {
  if (!isDay(day)) throw new XrpcError(400, "InvalidRequest", "The day must be written as YYYY-MM-DD.");
  const theirs = await readEntry(did, day);
  if (!theirs) return null;
  const left = theirs.text === base ? "" : mergeTexts(theirs.text, "", base);
  if (!left.trim()) {
    await deleteEntry(did, day);
    return null;
  }
  const entry: Entry = { ...theirs, text: left, updatedAt: new Date().toISOString() };
  await withHomeSpace(did, ({ fetch: f, space }) =>
    putSpaceRecord(f, {
      space,
      repo: did,
      collection: JOURNAL_COLLECTION,
      rkey: day,
      record: entryRecord(entry),
    }),
  );
  return entry;
}

export async function deleteEntry(did: string, day: string): Promise<void> {
  await withHomeSpace(did, ({ fetch: f, space }) =>
    deleteSpaceRecord(f, {
      space,
      repo: did,
      collection: JOURNAL_COLLECTION,
      rkey: day,
    }),
  );
}
