/** The Calendar editor's draft of an event, and applying it back to the event. */
import { isTime, type CalEvent } from "./calendar";
import { isDay } from "./tasks";

export interface Draft {
  title: string;
  day: string;
  allDay: boolean;
  start: string;
  end: string;
  /** The last day of a multi-day event. Empty for a single day. */
  until: string;
  /** Repeats on the same day every year. */
  yearly: boolean;
  location: string;
  notes: string;
}

export const draftOf = (e: CalEvent): Draft => ({
  title: e.title,
  day: e.day,
  allDay: !e.start,
  start: e.start ?? "",
  end: e.end ?? "",
  until: e.endDay ?? "",
  yearly: e.repeat === "yearly",
  location: e.location ?? "",
  notes: e.notes ?? "",
});

/** Applies the draft to the event. Blank optional fields are removed. */
export function applyDraft(e: CalEvent, d: Draft): CalEvent {
  const next: CalEvent = {
    rkey: e.rkey,
    ...(e.cid ? { cid: e.cid } : {}),
    ...(e.storedValue ? { storedValue: e.storedValue } : {}),
    title: d.title.trim(),
    day: d.day,
    createdAt: e.createdAt,
    ...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
    ...(e.tz ? { tz: e.tz } : {}),
    ...(e.source ? { source: e.source } : {}),
    ...(e.space ? { space: e.space, author: e.author, recordRkey: e.recordRkey, calendarName: e.calendarName } : {}),
    // Keep fields written by other clients.
    ...(e.extra ? { extra: e.extra } : {}),
  };
  if (d.yearly) next.repeat = "yearly";
  else if (d.until && d.until > d.day) next.endDay = d.until;
  if (!d.allDay) {
    if (d.start) next.start = d.start;
    if (d.start && d.end) next.end = d.end;
  }
  const location = d.location.trim();
  if (location) next.location = location;
  const notes = d.notes.trim();
  if (notes) next.notes = notes;
  return next;
}

/** A one-line reason the draft can't be saved, or null if it can. */
export function draftProblem(d: Draft): string | null {
  if (!d.title.trim()) return "The event needs a title.";
  if (!isDay(d.day)) return "Choose a day.";
  if (!d.yearly && d.until && !isDay(d.until)) return "Choose an end day or clear it.";
  if (!d.yearly && d.until && d.until < d.day) return "The end day is before the start day.";
  if (d.allDay) return null;
  if (!isTime(d.start)) return "Set a start time or make it all day.";
  if (d.end && !isTime(d.end)) return "Set an end time or clear it.";
  if (d.end && d.end <= d.start) return "The end time must be after the start time.";
  return null;
}
