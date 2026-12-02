"use client";

/**
 * Calendar events, stored as computer.spaces.event records in the home
 * space. One record per event, keyed by a TID. Days and times are
 * wall-clock strings in the zone they were written in (tz), not instants.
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
import { createSpaceRecord, deleteSpaceRecord, editSpaceRecord, putSpaceRecord, type RecordVersion } from "./client";
import { getSpaceCredential, type SessionFetch } from "./credential";
import { EVENT_COLLECTION, homeSpaceUri, ownRecordThere, withHomeSpace } from "./home";
import { dateOfDay } from "./journal";
import { addDays, isDay, isoDay } from "./tasks";
import { compareInstants, recordDate } from "./tid";
import { isRecordGone, isRecordNotFound, Refusal, XrpcError } from "./errors";
import { extraFields } from "./extra";
import {
  assertMoveSourceUnchanged,
  confirmCopyListed,
  fitText,
  placeMoveCopy,
  writeIn,
  useSharedViews,
  type SharedView,
} from "./shared";
import { pointerKey } from "./chat";
import { plainLabel } from "@/lib/plain-text";
import { stripTrailingPunct } from "@/lib/plain-text";
import { normalizeSpaceUri } from "./uri";

export interface CalEvent {
  rkey: string;
  title: string;
  /** The day it is on, or starts on, as YYYY-MM-DD. */
  day: string;
  /** The last day of an event spanning days. Absent for a single day. */
  endDay?: string;
  /** HH:MM, 24-hour. Absent for an all-day event. */
  start?: string;
  /** HH:MM, 24-hour, on the same day. Absent when there is no set end. */
  end?: string;
  /** The IANA zone the day and times were written in. */
  tz?: string;
  /** "yearly" repeats on the same month and day every year from day on. */
  repeat?: Repeat;
  location?: string;
  notes?: string;
  /** The original space-record URI when this event was made from a note. */
  source?: string;
  createdAt: string;
  updatedAt?: string;
  /**
   * The shared calendar the event is in, if not the home space. Set by
   * the reading hooks, not by eventFromRecord.
   */
  space?: string;
  /** The writer. Only they can change it. Set with space. */
  author?: string;
  /** The record key in the writer's repo, when rkey is a view key. */
  recordRkey?: string;
  /** Someone else's event, or one shown outside its own calendar. */
  readOnly?: boolean;
  /** The shared calendar's name, for an event shown outside it. */
  calendarName?: string;
  /** Fields from other clients that this app does not read. Written back unchanged. */
  extra?: Record<string, unknown>;
  /** The event as stored, before normalizing display fields. Used when the host omits the CID. */
  storedValue?: object;
  /** The version of the record that was read or written, when the host gave one. */
  cid?: string;
}

export type Repeat = "yearly";
const REPEATS: readonly string[] = ["yearly"];
export const isRepeat = (s: unknown): s is Repeat => typeof s === "string" && REPEATS.includes(s);

/** The stored record. title, day and createdAt are always present. */
interface EventValue {
  $type: string;
  title: string;
  day: string;
  endDay?: string;
  start?: string;
  end?: string;
  tz?: string;
  repeat?: Repeat;
  location?: string;
  notes?: string;
  source?: string;
  createdAt: string;
  updatedAt?: string;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** True for a 24-hour HH:MM time. */
export function isTime(s: string): boolean {
  return TIME_RE.test(s);
}

/** Trims, returning undefined for an empty result so the field is omitted. */
function clean(s: string | undefined): string | undefined {
  const t = s?.trim();
  return t ? t : undefined;
}

const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

// ---- records ---------------------------------------------------------------

/**
 * Reads an event from a record. Returns null for another collection, a
 * missing title or an invalid day. Optional fields that fail to parse are
 * dropped and the event still shows.
 */
const EVENT_FIELDS = [
  "$type", "title", "day", "endDay", "start", "end", "tz", "repeat", "location", "notes", "source", "createdAt", "updatedAt",
] as const;

export function eventFromRecord(r: SpaceRecord): CalEvent | null {
  if (r.collection !== EVENT_COLLECTION) return null;
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<
    string,
    unknown
  >;
  if (typeof v.title !== "string" || !plainLabel(v.title)) return null;
  if (typeof v.day !== "string" || !isDay(v.day)) return null;
  const day = v.day;
  const endDay = typeof v.endDay === "string" && isDay(v.endDay) && v.endDay > day ? v.endDay : undefined;
  const start = typeof v.start === "string" && isTime(v.start) ? v.start : undefined;
  const end = start && typeof v.end === "string" && isTime(v.end) ? v.end : undefined;
  const tz = typeof v.tz === "string" ? clean(v.tz) : undefined;
  const repeat = isRepeat(v.repeat) ? v.repeat : undefined;
  const location = typeof v.location === "string" ? clean(v.location) : undefined;
  const notes = typeof v.notes === "string" ? clean(v.notes) : undefined;
  const source = typeof v.source === "string" ? clean(v.source) : undefined;
  const extra = extraFields(v, EVENT_FIELDS);
  return {
    rkey: r.rkey,
    storedValue: v,
    title: plainLabel(v.title),
    day,
    // A repeating event is a single day, so endDay is dropped.
    ...(endDay && !repeat ? { endDay } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(tz ? { tz } : {}),
    ...(repeat ? { repeat } : {}),
    ...(location ? { location } : {}),
    ...(notes ? { notes } : {}),
    ...(source ? { source } : {}),
    createdAt:
      typeof v.createdAt === "string"
        ? v.createdAt
        : (recordDate(r)?.toISOString() ?? ""),
    ...(typeof v.updatedAt === "string" && v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    ...(extra ? { extra } : {}),
    ...(r.cid ? { cid: r.cid } : {}),
  };
}

/**
 * Builds the record to write. Blank optionals are left out, endDay is kept
 * only when after day, and end only with a start.
 */
export function eventRecord(e: Omit<CalEvent, "rkey">): EventValue {
  const start = e.start && isTime(e.start) ? e.start : undefined;
  const end = start && e.end && isTime(e.end) ? e.end : undefined;
  const repeat = isRepeat(e.repeat) ? e.repeat : undefined;
  const endDay = !repeat && e.endDay && isDay(e.endDay) && e.endDay > e.day ? e.endDay : undefined;
  const tz = clean(e.tz);
  const location = clean(e.location);
  const notes = clean(e.notes);
  const source = clean(e.source);
  return {
    ...e.extra,
    $type: EVENT_COLLECTION,
    title: e.title.trim(),
    day: e.day,
    ...(endDay ? { endDay } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(tz ? { tz } : {}),
    ...(repeat ? { repeat } : {}),
    ...(location ? { location } : {}),
    ...(notes ? { notes } : {}),
    ...(source ? { source } : {}),
    createdAt: e.createdAt || new Date().toISOString(),
    ...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
  };
}

/**
 * The lexicon's limits for an event's text, in graphemes and UTF-8 bytes.
 * The edit form and the cut for a shared calendar both use them. The form
 * counts UTF-16 units, and one unit is at most three bytes, so text the
 * form accepts is never cut.
 */
export const EVENT_TITLE_MAX = { graphemes: 2000, bytes: 6000 } as const;
export const EVENT_LOCATION_MAX = { graphemes: 3000, bytes: 9000 } as const;
export const EVENT_NOTES_MAX = { graphemes: 20000, bytes: 60000 } as const;

/**
 * Cuts an event record to the lexicon's limits for a shared calendar.
 * Writes are not validated and other people's apps read them. Home events
 * are written in full.
 */
export function fitEventRecord(record: EventValue): EventValue {
  const out: EventValue = { ...record, title: fitText(record.title, EVENT_TITLE_MAX.graphemes, EVENT_TITLE_MAX.bytes).trim() };
  const tz = record.tz && clean(fitText(record.tz, 100, 100));
  const location = record.location && clean(fitText(record.location, EVENT_LOCATION_MAX.graphemes, EVENT_LOCATION_MAX.bytes));
  const notes = record.notes && clean(fitText(record.notes, EVENT_NOTES_MAX.graphemes, EVENT_NOTES_MAX.bytes));
  if (tz) out.tz = tz;
  else delete out.tz;
  if (location) out.location = location;
  else delete out.location;
  if (notes) out.notes = notes;
  else delete out.notes;
  return out;
}

/**
 * Returns a label like "New York time" for a timed event in a shared
 * calendar written in a different zone from this device. Returns "" for
 * home events, which keep their written time in any zone.
 */
export function zoneNote(e: Pick<CalEvent, "tz" | "start" | "space">): string {
  if (!e.space || !e.tz || !e.start) return "";
  const here = localZone();
  if (!here || here === e.tz) return "";
  const city = e.tz.split("/").pop()?.replace(/_/g, " ");
  return city ? `${city} time` : "";
}

// ---- rules -----------------------------------------------------------------

/**
 * True when the event starts, ends or runs through this day. A yearly
 * event falls on its month and day each year from its first day. A Feb 29
 * event falls on Feb 28 in non-leap years.
 */
export function spansDay(e: Pick<CalEvent, "day" | "endDay" | "repeat">, day: string): boolean {
  if (e.repeat === "yearly") {
    if (day < e.day) return false;
    const md = e.day.slice(5);
    if (day.slice(5) === md) return true;
    return md === "02-29" && day.slice(5) === "02-28" && !isLeap(Number(day.slice(0, 4)));
  }
  return day >= e.day && day <= (e.endDay ?? e.day);
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** For a yearly event, which occurrence this day is (1 for the first year). */
export function occurrence(e: Pick<CalEvent, "day" | "repeat">, day: string): number | null {
  if (e.repeat !== "yearly") return null;
  return Number(day.slice(0, 4)) - Number(e.day.slice(0, 4)) + 1;
}

export function isMultiDay(e: Pick<CalEvent, "day" | "endDay">): boolean {
  return !!e.endDay && e.endDay > e.day;
}

const byTimeThenTitle = (a: CalEvent, b: CalEvent): number => {
  if (!!a.start !== !!b.start) return a.start ? 1 : -1;
  if (a.start && b.start && a.start !== b.start) return a.start.localeCompare(b.start);
  return (
    a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) ||
    a.rkey.localeCompare(b.rkey)
  );
};

/** By day, then all-day before timed, then start, then title. */
export function sortEvents(events: CalEvent[]): CalEvent[] {
  return [...events].sort((a, b) => a.day.localeCompare(b.day) || byTimeThenTitle(a, b));
}

/** The events on a day: all-day (and multi-day) first, then by start, then title. */
export function eventsOn(events: CalEvent[], day: string): CalEvent[] {
  return events.filter((e) => spansDay(e, day)).sort(byTimeThenTitle);
}

// ---- labels ----------------------------------------------------------------

/** "3 PM", "9:30 AM", "12 PM" for noon, "12 AM" for midnight. */
export function formatTime(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  const mer = h < 12 ? "AM" : "PM";
  return m === 0 ? `${hour} ${mer}` : `${hour}:${String(m).padStart(2, "0")} ${mer}`;
}

/** The short form for a chip: "3p", "9:30a", "12p". */
export function shortTime(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  const mer = h < 12 ? "a" : "p";
  return m === 0 ? `${hour}${mer}` : `${hour}:${String(m).padStart(2, "0")}${mer}`;
}

/** "Sep 20". */
export function shortDate(day: string): string {
  const [, m, d] = day.split("-").map(Number);
  return `${MONTH_SHORT[m - 1]} ${d}`;
}

/**
 * "3 PM to 4:30 PM", "3 PM" with no end, "all day" with no start, or
 * "Sep 20 to Sep 24" for a multi-day event.
 */
export function timeRange(e: Pick<CalEvent, "day" | "endDay" | "start" | "end">): string {
  if (isMultiDay(e)) return `${shortDate(e.day)} to ${shortDate(e.endDay!)}`;
  if (!e.start) return "all day";
  if (!e.end) return formatTime(e.start);
  return `${formatTime(e.start)} to ${formatTime(e.end)}`;
}

// ---- the quick-add line ----------------------------------------------------

export interface EventQuickAdd {
  title: string;
  day?: string;
  endDay?: string;
  start?: string;
  end?: string;
  /** With requireMeridiem, a recognized time that still needs AM/PM. */
  ambiguousTime?: boolean;
  /** "every year", "yearly", "annually", "annual", "birthday" all mean yearly. */
  repeat?: Repeat;
}

const WEEKDAYS: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

// Own keys only, so "constructor" or "toString" in a title is not read as
// a weekday or month (as `in` on a plain object would).
const weekdayOf = (w: string): number | null =>
  Object.hasOwn(WEEKDAYS, w) ? WEEKDAYS[w] : null;
const monthOf = (w: string): number | null => (Object.hasOwn(MONTHS, w) ? MONTHS[w] : null);

/** A day of the month as typed: "20", "20th". */
const DAY_NUM_RE = /^(\d{1,2})(?:st|nd|rd|th)?$/;
/** Two days of one month as typed: "20-24". */
const DAY_SPAN_RE = /^(\d{1,2})(?:st|nd|rd|th)?-(\d{1,2})(?:st|nd|rd|th)?$/;
/** A month and day by number: "9/20", "9/20/2026". */
const SLASH_RE = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?$/;
/** A clock as typed: "3", "3pm", "15:00", "9:30am". */
const CLOCK_RE = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/;

const pad2 = (n: number) => String(n).padStart(2, "0");
const dayOf = (y: number, m: number, d: number): string | null => {
  const s = `${y}-${pad2(m)}-${pad2(d)}`;
  return isDay(s) ? s : null;
};

/**
 * Resolves a month and day with no year to this year, or to next year if
 * the day has passed (or falls before notBefore in a range).
 */
function resolveMonthDay(m: number, d: number, from: Date, notBefore?: string): string | null {
  const y = from.getFullYear();
  const floor = notBefore ?? isoDay(from);
  const thisYear = dayOf(y, m, d);
  if (thisYear && thisYear >= floor) return thisYear;
  // Feb 29: use the next year that has it.
  for (let ahead = 1; ahead <= 8; ahead++) {
    const later = dayOf(y + ahead, m, d);
    if (later) return later;
  }
  return null;
}

interface DateMatch {
  day: string;
  /** Words consumed. */
  used: number;
  /** Set when the match includes its end, as in "sep 20-24" or "9/20-9/24". */
  endDay?: string;
  /** Set when a month was given, so a bare "to 24" means the same month. */
  monthDay?: boolean;
}

interface Clock {
  h: number;
  m: number;
  mer?: "am" | "pm";
  /** True when a colon or AM/PM was typed, or the word was noon or midnight. */
  explicit: boolean;
}

interface TimeMatch {
  start: string;
  end?: string;
  used: number;
  ambiguous?: boolean;
}

const stripPunct = (w: string) => stripTrailingPunct(w);

/**
 * Parses a line like "Lunch with Sam tomorrow 12:30" or "Trip sep 20 to
 * 24". The first date and first time are used and the remaining words form
 * the title. day is left unset when no date was typed.
 */
export function parseEventQuickAdd(
  input: string,
  today: Date,
  options: { requireMeridiem?: boolean } = {},
): EventQuickAdd {
  const words = input.trim().split(/\s+/).filter(Boolean);
  const low = words.map((w) => stripPunct(w).toLowerCase());
  const rest: string[] = [];
  let date: DateMatch | null = null;
  let time: TimeMatch | null = null;

  const at = (i: number) => low[i] ?? "";
  const isConnector = (i: number) => at(i) === "to" || at(i) === "-";

  /** "9/20" this year or next, "9/20/2026" as written. */
  const slashDay = (s: string, from: Date, notBefore?: string): string | null => {
    const m = SLASH_RE.exec(s);
    if (!m) return null;
    if (m[3]) {
      const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      return dayOf(y, Number(m[1]), Number(m[2]));
    }
    return resolveMonthDay(Number(m[1]), Number(m[2]), from, notBefore);
  };

  /** The date at word i, if any. Relative words count from `from`. */
  const dateAt = (i: number, from: Date, notBefore?: string): DateMatch | null => {
    const w = at(i);
    if (!w) return null;
    if (w === "today") return { day: isoDay(from), used: 1 };
    if (w === "tomorrow") return { day: isoDay(addDays(from, 1)), used: 1 };
    if (w === "yesterday") return { day: isoDay(addDays(from, -1)), used: 1 };
    if (w === "next" && at(i + 1) === "week") return { day: isoDay(addDays(from, 7)), used: 2 };
    if (w === "last" && at(i + 1) === "week") return { day: isoDay(addDays(from, -7)), used: 2 };
    if (w === "next" && weekdayOf(at(i + 1)) !== null) {
      const ahead = (weekdayOf(at(i + 1))! - from.getDay() + 7) % 7 || 7;
      return { day: isoDay(addDays(from, ahead)), used: 2 };
    }
    if (weekdayOf(w) !== null) {
      const ahead = (weekdayOf(w)! - from.getDay() + 7) % 7;
      return { day: isoDay(addDays(from, ahead)), used: 1 };
    }
    if (
      w === "in" &&
      /^\d{1,4}$/.test(at(i + 1)) &&
      Number(at(i + 1)) >= 1 &&
      Number(at(i + 1)) <= 3650 &&
      /^days?$/.test(at(i + 2))
    ) {
      return { day: isoDay(addDays(from, Number(at(i + 1)))), used: 3 };
    }
    if (isDay(w)) return { day: w, used: 1, monthDay: true };
    // "9/20-9/24" in one word.
    const dash = w.indexOf("-");
    if (dash > 0 && w.includes("/")) {
      const first = slashDay(w.slice(0, dash), from, notBefore);
      if (!first) return null;
      const second = slashDay(w.slice(dash + 1), dateOfDay(first), first);
      return second && second > first
        ? { day: first, endDay: second, used: 1, monthDay: true }
        : { day: first, used: 1, monthDay: true };
    }
    const slash = slashDay(w, from, notBefore);
    if (slash) return { day: slash, used: 1, monthDay: true };
    if (monthOf(w) !== null) {
      const m = monthOf(w)!;
      const next = at(i + 1);
      const span = DAY_SPAN_RE.exec(next);
      if (span) {
        const day = resolveMonthDay(m, Number(span[1]), from, notBefore);
        if (!day) return null;
        const [y] = day.split("-").map(Number);
        const endDay = dayOf(y, m, Number(span[2]));
        return endDay && endDay > day ? { day, endDay, used: 2, monthDay: true } : { day, used: 2, monthDay: true };
      }
      const num = DAY_NUM_RE.exec(next);
      if (!num) return null;
      const d = Number(num[1]);
      if (/^\d{4}$/.test(at(i + 2))) {
        const day = dayOf(Number(at(i + 2)), m, d);
        return day ? { day, used: 3, monthDay: true } : null;
      }
      const day = resolveMonthDay(m, d, from, notBefore);
      return day ? { day, used: 2, monthDay: true } : null;
    }
    return null;
  };

  /** A date, plus an end date when "to" or "-" follows. */
  const dateSpanAt = (i: number): DateMatch | null => {
    const first = dateAt(i, today);
    if (!first) return null;
    if (first.endDay) return first;
    const j = i + first.used;
    if (!isConnector(j)) return first;
    const second = dateAt(j + 1, dateOfDay(first.day), first.day);
    if (second && !second.endDay && second.day > first.day) {
      return { ...first, endDay: second.day, used: first.used + 1 + second.used };
    }
    // "sep 20 to 24": a bare day number is in the same month, or the next
    // month if it would come earlier.
    const num = first.monthDay ? DAY_NUM_RE.exec(at(j + 1)) : null;
    if (num) {
      const [y, m] = first.day.split("-").map(Number);
      const d = Number(num[1]);
      const same = dayOf(y, m, d);
      const end =
        same && same > first.day
          ? same
          : dayOf(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, d);
      if (end && end > first.day) return { ...first, endDay: end, used: first.used + 2 };
    }
    return first;
  };

  const clockOf = (w: string): Clock | null => {
    if (w === "noon") return { h: 12, m: 0, mer: "pm", explicit: true };
    if (w === "midnight") return { h: 12, m: 0, mer: "am", explicit: true };
    const c = CLOCK_RE.exec(w);
    if (!c) return null;
    const h = Number(c[1]);
    const m = c[2] ? Number(c[2]) : 0;
    const mer = c[3] as "am" | "pm" | undefined;
    if (m > 59) return null;
    if (mer ? h < 1 || h > 12 : h > 23) return null;
    return { h, m, ...(mer ? { mer } : {}), explicit: !!c[2] || !!mer };
  };

  /** The clock at word i, including a following "am" or "pm" word. */
  const clockAt = (i: number): { clock: Clock; used: number } | null => {
    const clock = clockOf(at(i));
    if (!clock) return null;
    const mer = at(i + 1);
    if (!clock.mer && (mer === "am" || mer === "pm") && clock.h >= 1 && clock.h <= 12) {
      return { clock: { ...clock, mer, explicit: true }, used: 2 };
    }
    return { clock, used: 1 };
  };

  const minutes = (c: Clock, pm: boolean): number => {
    if (c.h >= 13 || (c.h === 0 && !c.mer)) return c.h * 60 + c.m;
    return ((c.h % 12) + (pm ? 12 : 0)) * 60 + c.m;
  };
  /** Default to working hours: 1 to 6 is PM. */
  const guessPm = (c: Clock): boolean => c.h === 12 || (c.h >= 1 && c.h <= 6);
  const hhmm = (n: number): string => `${pad2(Math.floor(n / 60) % 24)}:${pad2(n % 60)}`;

  /** Resolves both ends of a range together so one AM/PM covers both. */
  const resolveRange = (s: Clock, e: Clock): Omit<TimeMatch, "used"> => {
    let a: number;
    let b: number;
    if (s.mer && e.mer) {
      a = minutes(s, s.mer === "pm");
      b = minutes(e, e.mer === "pm");
    } else if (s.mer || e.mer) {
      const pm = (s.mer ?? e.mer) === "pm";
      a = minutes(s, pm);
      b = minutes(e, pm);
      if (b <= a) {
        // The other end is in the other half of the day, as in "11-1pm".
        if (s.mer) b = minutes(e, !pm);
        else a = minutes(s, !pm);
      }
    } else {
      const pm = guessPm(s);
      a = minutes(s, pm);
      b = minutes(e, a >= 12 * 60);
      if (b <= a && e.h <= 12) b = minutes(e, true);
    }
    const ambiguous = !s.mer && !e.mer && (
      (s.h >= 1 && s.h <= 12) || (e.h >= 1 && e.h <= 12)
    );
    return { start: hhmm(a), ...(b > a ? { end: hhmm(b) } : {}), ...(ambiguous ? { ambiguous } : {}) };
  };

  /** The time at word i, if any. A bare hour counts only after "at" or "from". */
  const timeAt = (i: number, afterAt: boolean): TimeMatch | null => {
    const w = at(i);
    if (!w) return null;
    // "4-5pm", "9:30-10", "3pm-4:30pm" in one word.
    const dash = w.indexOf("-");
    if (dash > 0 && w !== "-") {
      const s = clockOf(w.slice(0, dash));
      const e = clockOf(w.slice(dash + 1));
      if (s && e && (s.explicit || e.explicit || afterAt)) {
        return { ...resolveRange(s, e), used: 1 };
      }
    }
    const first = clockAt(i);
    if (!first) return null;
    const j = i + first.used;
    const second = isConnector(j) ? clockAt(j + 1) : null;
    if (second && (first.clock.explicit || second.clock.explicit || afterAt)) {
      return { ...resolveRange(first.clock, second.clock), used: first.used + 1 + second.used };
    }
    if (!first.clock.explicit && !afterAt) return null;
    const s = first.clock;
    return {
      start: hhmm(minutes(s, s.mer ? s.mer === "pm" : guessPm(s))),
      used: first.used,
      ...(!s.mer && s.h >= 1 && s.h <= 12 ? { ambiguous: true } : {}),
    };
  };

  /** Drops a lead-in word ("at", "on", "from") before a match. */
  const dropLead = (range: boolean) => {
    const prev = rest.length > 0 ? stripPunct(rest[rest.length - 1]).toLowerCase() : "";
    if (prev === "at" || prev === "on" || (range && prev === "from")) rest.pop();
  };

  let repeat: Repeat | undefined;

  for (let i = 0; i < words.length; i++) {
    // "every year", "yearly" and "annually" set a yearly repeat. "birthday"
    // and "anniversary" do too, and stay in the title.
    if (!repeat) {
      const w = at(i);
      if (w === "yearly" || w === "annually" || w === "annual") {
        repeat = "yearly";
        continue;
      }
      if (w === "every" && at(i + 1) === "year") {
        repeat = "yearly";
        i += 1;
        continue;
      }
      if (w === "birthday" || w === "anniversary") repeat = "yearly";
    }
    if (!date) {
      const d = dateSpanAt(i);
      if (d) {
        date = d;
        dropLead(!!d.endDay);
        i += d.used - 1;
        continue;
      }
    }
    if (!time) {
      const prev = rest.length > 0 ? stripPunct(rest[rest.length - 1]).toLowerCase() : "";
      const t = timeAt(i, prev === "at" || prev === "from");
      if (t) {
        time = t;
        dropLead(!!t.end);
        i += t.used - 1;
        continue;
      }
    }
    rest.push(words[i]);
  }

  // Drop a trailing lead-in word from the title.
  while (rest.length > 0 && /^(at|on|from)$/i.test(stripPunct(rest[rest.length - 1]))) rest.pop();

  return {
    title: rest.join(" "),
    ...(date ? { day: date.day } : {}),
    ...(date?.endDay && !repeat ? { endDay: date.endDay } : {}),
    ...(time && !(options.requireMeridiem && time.ambiguous) ? { start: time.start } : {}),
    ...(time?.end && !(options.requireMeridiem && time.ambiguous) ? { end: time.end } : {}),
    ...(options.requireMeridiem && time?.ambiguous ? { ambiguousTime: true } : {}),
    ...(repeat ? { repeat } : {}),
  };
}

// ---- reading ---------------------------------------------------------------

/** Events from the home space, sorted by day, plus the query state. */
export function useEvents() {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const space = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);

  const events = useMemo(() => {
    const mine: CalEvent[] = [];
    for (const r of contents.data?.records ?? []) {
      if (r.author !== session?.did) continue;
      const e = eventFromRecord(r);
      if (e) mine.push(e);
    }
    return sortEvents(mine);
  }, [contents.data?.records, session?.did]);

  // The first add creates the home space. The contents query stays off
  // until access sees the space, so access must be refetched to turn it on.
  // If access is ready and lists my repo, refetching contents is enough.
  // Otherwise (no home yet, or none of my records in it) the writer list
  // is stale too.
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

  // A missing home space is normal before the first write creates it.
  const accessError =
    access.data &&
    access.data.state !== "ready" &&
    access.data.state !== "absent" &&
    access.data.state !== "no-session"
      ? access.data.error
      : null;

  return {
    session,
    events,
    isLoading: access.isLoading || contents.isLoading,
    error: access.error ?? contents.error ?? accessError,
    refresh,
  };
}

/**
 * The events the Calendar window shows for the selected calendar. With no
 * calendar (null), shows my home events plus every shared calendar's.
 * Events I can't edit get a view key as rkey. recordRkey holds the real key.
 */
export function useCalendarEvents(calendar: string | null) {
  const home = useEvents();
  const shared = useSharedViews("calendar");
  const me = home.session?.did;

  const view: SharedView | null = calendar ? (shared.views.find((v) => v.mount.space === calendar) ?? null) : null;

  const events = useMemo(() => {
    const placed = (v: SharedView, editable: boolean): CalEvent[] => {
      const out: CalEvent[] = [];
      for (const r of v.records) {
        const e = eventFromRecord(r);
        if (!e) continue;
        const mine = editable && r.author === me;
        out.push({
          ...e,
          rkey: mine ? e.rkey : `ro~${editable ? "" : `${v.mount.space}~`}${r.author}~${e.rkey}`,
          recordRkey: e.rkey,
          space: v.mount.space,
          author: r.author,
          ...(mine ? {} : { readOnly: true }),
          calendarName: v.name,
        });
      }
      return out;
    };
    if (!calendar) return sortEvents([...home.events, ...shared.views.flatMap((v) => placed(v, false))]);
    return view ? sortEvents(placed(view, true)) : [];
  }, [calendar, home.events, shared.views, view, me]);

  /**
   * RSVPs from every shared calendar, keyed by event address. An RSVP
   * only counts for an event in the same calendar as the RSVP record. The
   * responder writes the address, so one calendar's RSVP can't be allowed
   * to count for another calendar's event.
   */
  const rsvps = useMemo(() => {
    const out = new Map<string, Rsvp[]>();
    for (const v of shared.views) {
      for (const [k, list] of rsvpsByEvent(v.records)) {
        if (k.startsWith(`${v.mount.space}/`)) out.set(k, list);
      }
    }
    return out;
  }, [shared.views]);

  const { refresh: refreshHome } = home;
  const { refresh: refreshShared } = shared;
  const refresh = useCallback(() => {
    refreshHome();
    refreshShared(calendar ?? undefined);
  }, [refreshHome, refreshShared, calendar]);

  /**
   * Shared calendars with missing events: unreadable, some members'
   * records unreadable, or past the read cap. My calendar lists them since
   * it includes their events.
   */
  const incomplete = useMemo(
    () => shared.views.filter((v) => v.error != null || v.failures.length > 0 || v.truncated > 0),
    [shared.views],
  );

  return {
    session: home.session,
    events,
    rsvps,
    calendars: shared.views,
    incomplete,
    view,
    // A calendar not in the list yet (just accepted or created) is loading
    // while the list refetches, and shows the list's error if that fails.
    isLoading: calendar
      ? (view ? view.isLoading : shared.isLoading || shared.mountsFetching) && events.length === 0
      : home.isLoading,
    error: calendar ? ((view ? view.error : shared.mountsError) ?? null) : home.error,
    refresh,
    refreshMounts: shared.refreshMounts,
    /** Error from reading the list of shared calendars. */
    mountsError: shared.mountsError,
    /** Refetches one shared calendar, or all of them. */
    refreshCalendar: refreshShared,
  };
}

// ---- writing ---------------------------------------------------------------

/** This device's time zone, if available. */
function localZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Adds an event and returns it as written, with its key. Creates the home
 * space if it does not exist yet.
 */
export async function addEvent(
  did: string,
  input: {
    title: string;
    day: string;
    endDay?: string;
    start?: string;
    end?: string;
    repeat?: Repeat;
    location?: string;
    notes?: string;
    source?: string;
    tz?: string;
  },
  /** A shared calendar to add to. Defaults to the home space. */
  space?: string | null,
): Promise<CalEvent> {
  if (!input.title.trim()) throw new Refusal("The event needs a title.");
  if (!isDay(input.day)) {
    throw new XrpcError(400, "InvalidRequest", "The day must be written as YYYY-MM-DD.");
  }
  const record = eventRecord({
    title: input.title,
    day: input.day,
    endDay: input.endDay,
    start: input.start,
    end: input.end,
    repeat: input.repeat,
    tz: input.tz ?? localZone(),
    location: input.location,
    notes: input.notes,
    source: input.source,
    createdAt: new Date().toISOString(),
  });
  const shared = !!space && space !== homeSpaceUri(did);
  const written = shared ? fitEventRecord(record) : record;
  const out = await writeIn(did, space, (f, where) =>
    createSpaceRecord(f, {
      space: where,
      repo: did,
      collection: EVENT_COLLECTION,
      record: written,
    }),
  );
  const rkey = out.uri?.split("/").pop();
  if (!rkey) {
    throw new XrpcError(502, "BadResponse", "The event was saved, but no key came back. Refresh to see it.");
  }
  const event = eventFromRecord({
    collection: EVENT_COLLECTION,
    rkey,
    cid: out.cid ?? null,
    value: written,
    rev: "",
    author: did,
  });
  if (!event) throw new XrpcError(502, "BadResponse", "The event was saved but could not be read back.");
  return shared ? { ...event, space: space!, author: did, recordRkey: rkey } : event;
}

/**
 * Saves an edit against the event version the editor opened. `over` is the
 * version on the host that this save replaced.
 */
export async function saveEvent(
  did: string,
  event: CalEvent,
  space?: string | null,
  original = event,
): Promise<{ saved: CalEvent; over?: RecordVersion }> {
  const next: CalEvent = { ...event, updatedAt: new Date().toISOString() };
  const shared = !!space && space !== homeSpaceUri(did);
  const record = shared ? fitEventRecord(eventRecord(next)) : eventRecord(next);
  const out = await writeIn(did, space, (f, where) =>
    editSpaceRecord(f, where, {
      author: did,
      collection: EVENT_COLLECTION,
      rkey: event.recordRkey ?? event.rkey,
      cid: original.cid ?? null,
      value: original.storedValue ?? eventRecord(original),
    }, record, { generatedUpdatedAt: true, noun: "event" }),
  );
  // Return the written values, since fields over their limit were cut.
  const stored = out.value as EventValue;
  const written: CalEvent = { ...next, title: stored.title, storedValue: stored };
  if (stored.updatedAt) written.updatedAt = stored.updatedAt;
  else delete written.updatedAt;
  if (out.cid) written.cid = out.cid;
  else delete written.cid;
  for (const field of ["tz", "location", "notes"] as const) {
    const value = record[field];
    if (value) written[field] = value;
    else delete written[field];
  }
  return { saved: written, over: out.over };
}

export async function deleteEvent(did: string, rkey: string, space?: string | null): Promise<void> {
  await writeIn(
    did,
    space,
    (f, where) =>
      deleteSpaceRecord(f, {
        space: where,
        repo: did,
        collection: EVENT_COLLECTION,
        rkey,
      }),
    { mustRead: false },
  );
}

/**
 * Moves one of my events to another calendar by copying it, then deleting
 * the original. The copy reuses the original's key, so a retry finds the
 * earlier copy. Stops if the source changed from the versions in `seen`.
 */
export async function moveEvent(
  did: string,
  event: CalEvent,
  from: string | null,
  to: string | null,
  seen: readonly string[] = event.cid ? [event.cid] : [],
): Promise<CalEvent> {
  if (!event.title.trim()) throw new Refusal("The event needs a title.");
  if (!isDay(event.day)) {
    throw new XrpcError(400, "InvalidRequest", "The day must be written as YYYY-MM-DD.");
  }
  const shared = !!to && to !== homeSpaceUri(did);
  const original = event.recordRkey ?? event.rkey;
  // Same calendar: copying then deleting would delete the event itself.
  const home = homeSpaceUri(did);
  if ((from ?? home) === (to ?? home)) return event;
  const record = eventRecord({
    ...event,
    tz: event.tz ?? localZone(),
    // source points into my home space, so leave it out of a shared calendar.
    source: shared ? undefined : event.source,
    // Other clients' fields also stay home, since every member reads a shared calendar.
    extra: shared ? undefined : event.extra,
  });
  // Shared calendars have tighter limits. Refuse a move that would cut
  // fields, since the full text would be lost when the original is deleted.
  if (shared) {
    const fitted = fitEventRecord(record);
    if (fitted.title !== record.title) throw new Refusal("The title is too long for a shared calendar.");
    if (fitted.location !== record.location) throw new Refusal("The location is too long for a shared calendar.");
    if (fitted.notes !== record.notes) throw new Refusal("The notes are too long for a shared calendar.");
    if (fitted.tz !== record.tz) throw new Refusal("The time zone is too long for a shared calendar.");
  }
  // The source as saveEvent would have written it, for an event with no known version.
  const move = { from, to, collection: EVENT_COLLECTION, rkey: original, record, source: eventRecord(event) };
  const readBack = (cid: string | undefined) => {
    const copy = eventFromRecord({ collection: EVENT_COLLECTION, rkey: original, cid: cid ?? null, value: record, rev: "", author: did });
    if (!copy) throw new XrpcError(502, "BadResponse", "The event was saved but could not be read back.");
    return shared ? { ...copy, space: to!, author: did, recordRkey: original } : copy;
  };
  // A retry whose earlier try already finished.
  const accepted = await assertMoveSourceUnchanged(did, move, seen, "event", false);
  if (accepted === "moved") return readBack(undefined);
  const out = await placeMoveCopy(did, to, EVENT_COLLECTION, original, record);
  const moved = readBack(out.cid);
  await confirmCopyListed(did, to, "You can't add to that calendar.");
  await assertMoveSourceUnchanged(did, move, accepted, "event", true);
  try {
    await deleteEvent(did, original, from);
  } catch (e) {
    // The delete may have succeeded with the response lost. If the record
    // is gone the move is done. Otherwise both copies remain and the error
    // is shown.
    if (isRecordGone(e) || (await ownRecordThere(did, from, EVENT_COLLECTION, original)) === false) return moved;
    throw e;
  }
  return moved;
}

// ---- answers to events in a shared calendar --------------------------------

export const RSVP_COLLECTION = "computer.spaces.rsvp";
export type RsvpAnswer = "going" | "maybe" | "no";
export const RSVP_ANSWERS: readonly RsvpAnswer[] = ["going", "maybe", "no"];

export interface Rsvp {
  rkey: string;
  /**
   * All keys this writer has an RSVP to the event under, including rkey.
   * Other clients may use other keys, and clearing deletes all of them.
   */
  keys: string[];
  /** The repo the RSVP is in. */
  author: string;
  /** The event's address inside the calendar space. */
  event: string;
  answer: RsvpAnswer;
  note?: string;
  /** When they first answered. */
  createdAt: string;
  /** When they last changed it, or createdAt if never changed. */
  updatedAt: string;
}

/** An event's address inside its calendar space. */
export function eventUriIn(space: string, author: string, rkey: string): string {
  return `${space}/${author}/${EVENT_COLLECTION}/${rkey}`;
}

/**
 * The record key for my RSVP, built from the event's writer and key. This
 * gives one RSVP per event, so changing it overwrites the record.
 */
export function rsvpKey(eventAuthor: string, eventRkey: string): string {
  return pointerKey(eventAuthor, eventRkey);
}

/** True when a is later than b, compared as instants when both parse (offsets included). */
function laterThan(a: string, b: string): boolean {
  return compareInstants(a, b) > 0;
}

/** The rsvp lexicon's limits on a note. */
const MAX_NOTE_GRAPHEMES = 300;
const MAX_NOTE_BYTES = 3000;

/** RSVPs in a calendar's records, grouped by event, one per writer. */
export function rsvpsByEvent(records: SpaceRecord[]): Map<string, Rsvp[]> {
  const out = new Map<string, Rsvp[]>();
  // A writer can have thousands of RSVPs to one event. Index by person and
  // collect their keys once instead of re-sorting per row.
  const at = new Map<string, number>();
  const keysOf = new Map<string, Set<string>>();
  for (const r of records) {
    if (r.collection !== RSVP_COLLECTION) continue;
    const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<string, unknown>;
    if (typeof v.event !== "string") continue;
    if (v.answer !== "going" && v.answer !== "maybe" && v.answer !== "no") continue;
    // Alpha-era RSVPs may use the old URI form.
    const event = normalizeSpaceUri(v.event);
    const rsvp: Rsvp = {
      rkey: r.rkey,
      keys: [r.rkey],
      author: r.author,
      event,
      answer: v.answer,
      ...(typeof v.note === "string" && v.note.trim() ? { note: v.note.trim() } : {}),
      createdAt: typeof v.createdAt === "string" ? v.createdAt : "",
      updatedAt:
        typeof v.updatedAt === "string"
          ? v.updatedAt
          : typeof v.createdAt === "string"
            ? v.createdAt
            : "",
    };
    const list = out.get(event) ?? [];
    // One per person. A writer with two records for one event (another
    // client's key) counts once, using the newer one.
    const who = JSON.stringify([event, r.author]);
    const i = at.get(who);
    if (i === undefined) {
      at.set(who, list.length);
      keysOf.set(who, new Set([r.rkey]));
      list.push(rsvp);
    } else {
      keysOf.get(who)!.add(r.rkey);
      if (laterThan(rsvp.updatedAt, list[i].updatedAt)) list[i] = rsvp;
    }
    out.set(event, list);
  }
  for (const [event, list] of out) {
    for (const [i, x] of list.entries()) {
      list[i] = { ...x, keys: [...keysOf.get(JSON.stringify([event, x.author]))!].sort() };
    }
  }
  return out;
}

/** Sets or changes my RSVP to an event in a shared calendar. The record is in my repo. */
export async function answerEvent(
  did: string,
  space: string,
  event: { author: string; rkey: string },
  answer: RsvpAnswer,
  note?: string,
  previous?: Rsvp,
): Promise<void> {
  const now = new Date().toISOString();
  const clean = note ? fitText(note.trim(), MAX_NOTE_GRAPHEMES, MAX_NOTE_BYTES).trim() : "";
  // Use writeIn so no RSVP is written to a calendar I am no longer a member of.
  await writeIn(did, space, (f, where) =>
    putSpaceRecord(f, {
      space: where,
      repo: did,
      collection: RSVP_COLLECTION,
      rkey: previous?.rkey ?? rsvpKey(event.author, event.rkey),
      record: {
        $type: RSVP_COLLECTION,
        event: eventUriIn(where, event.author, event.rkey),
        answer,
        ...(clean ? { note: clean } : {}),
        createdAt: previous?.createdAt || now,
        updatedAt: now,
      },
    }),
  );
}

/**
 * Deletes my RSVP under every known key (other clients may use other
 * keys), plus the key answerEvent writes, in case one was just written
 * and not read back yet.
 */
export async function clearAnswer(
  did: string,
  space: string,
  event: { author: string; rkey: string },
  rsvp?: Pick<Rsvp, "rkey" | "keys">,
): Promise<void> {
  const keys = [...new Set([...(rsvp?.keys ?? (rsvp ? [rsvp.rkey] : [])), rsvpKey(event.author, event.rkey)])];
  await writeIn(
    did,
    space,
    async (f, where) => {
      for (const rkey of keys) {
        // A key with no record (for example answerEvent's key when another
        // client wrote the RSVP) is fine.
        await deleteSpaceRecord(f, { space: where, repo: did, collection: RSVP_COLLECTION, rkey }).catch((e) => {
          if (!isRecordNotFound(e)) throw e;
        });
      }
    },
    { mustRead: false },
  );
}
