/** Task and event suggestions from a note, for the user to review. These helpers do not write records. */
import { EVENT_TITLE_MAX, parseEventQuickAdd, isTime, type Repeat } from "./calendar";
import { isDay, parseQuickAdd, type Priority } from "./tasks";
import { tidToDate } from "./tid";
import { formatSpaceRecordUri, parseAtIdentifier } from "./uri";
import type { NoteRecord, NoteTarget } from "./notes";

export type NoteActionKind = "task" | "event";

export interface NoteActionDraft {
  kind: NoteActionKind;
  text: string;
  day: string;
  endDay: string;
  start: string;
  end: string;
  allDay: boolean;
  tz: string;
  repeat?: Repeat;
  priority: Priority;
  project: string;
  /** The original text the suggestion was made from. */
  transcript: string;
  source: string;
  capturedAt: Date | null;
  /** The device time zone used to read the capture's calendar day. */
  captureZone: string;
  ambiguousTime: boolean;
}

/**
 * The note's capture time from createdAt, else from its TID. Rejects
 * invalid dates such as February 30, which Date would roll over.
 */
export function noteCapturedAt(note: Pick<NoteRecord, "value" | "rkey">): Date | null {
  const value = note.value;
  const raw = typeof value === "object" && value !== null
    ? (value as Record<string, unknown>).createdAt : undefined;
  if (typeof raw === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/i.exec(raw);
    if (match && isDay(match[1]) && Number(match[2]) < 24 &&
      Number(match[3]) < 60 && Number(match[4]) < 60 &&
      (!match[5] || (Number(match[5]) < 24 && Number(match[6]) < 60))) {
      const date = new Date(raw);
      if (Number.isFinite(date.getTime())) return date;
    }
  }
  return tidToDate(note.rkey);
}

export function noteSourceTarget(source: string | undefined): NoteTarget | null {
  if (!source) return null;
  const parsed = parseAtIdentifier(source);
  if (parsed.kind !== "space-record" || !parsed.author.isDid) return null;
  return {
    spaceUri: parsed.space,
    author: parsed.author.raw,
    collection: parsed.collection,
    rkey: parsed.rkey,
  };
}

export function deviceTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; }
  catch { return "UTC"; }
}

export function isTimeZone(zone: string): boolean {
  if (!zone.trim()) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; }
  catch { return false; }
}

export function suggestNoteAction(
  kind: NoteActionKind,
  note: NoteRecord,
  text: string,
  title?: string,
): NoteActionDraft {
  const capturedAt = noteCapturedAt(note);
  // Without a capture date, relative dates are not suggested. A placeholder
  // date still lets the parsers split the title from date words.
  const anchor = capturedAt ?? new Date(2000, 0, 1);
  const task = parseQuickAdd(text, anchor);
  const event = parseEventQuickAdd(text, anchor, { requireMeridiem: true });
  const source = formatSpaceRecordUri(note.spaceUri, note.author, note.collection, note.rkey);
  if (!noteSourceTarget(source)) throw new Error("The original note has an invalid address.");
  const zone = deviceTimeZone();
  return {
    kind,
    text: title?.trim() || (kind === "task" ? task.text : event.title) || text.trim(),
    day: capturedAt ? (kind === "task" ? task.due : event.day) ?? "" : "",
    endDay: capturedAt && kind === "event" ? event.endDay ?? "" : "",
    start: kind === "event" ? event.start ?? "" : "",
    end: kind === "event" ? event.end ?? "" : "",
    // An ambiguous time must be fixed or switched to all-day by the user.
    allDay: !event.start && !event.ambiguousTime,
    tz: zone,
    ...(kind === "event" && event.repeat ? { repeat: event.repeat } : {}),
    priority: kind === "task" ? task.priority ?? 4 : 4,
    project: kind === "task" ? task.project ?? "" : "",
    transcript: text,
    source,
    capturedAt,
    captureZone: zone,
    ambiguousTime: !!event.ambiguousTime,
  };
}

/** The first problem with the reviewed form, or null if it is valid. */
export function noteActionProblem(draft: NoteActionDraft): string | null {
  if (!draft.text.trim()) return draft.kind === "task" ? "Enter a task." : "Enter an event title.";
  const text = draft.text.trim();
  if (draft.kind === "task") {
    if ([...text].length > 500) return "Task text must be 500 characters or fewer.";
  } else {
    // A home event is written as typed, so the title has to fit both of the lexicon's limits here.
    const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length;
    if (graphemes > EVENT_TITLE_MAX.graphemes) return `Title must be ${EVENT_TITLE_MAX.graphemes} characters or fewer.`;
    if (new TextEncoder().encode(text).length > EVENT_TITLE_MAX.bytes) return "Title is too long.";
  }
  if (!noteSourceTarget(draft.source)) return "The original note has an invalid address.";
  if (draft.kind === "task") {
    if (draft.day && !isDay(draft.day)) return "Choose a valid due date or leave it blank.";
    if ([...draft.project.trim()].length > 64) return "Project name must be 64 characters or fewer.";
    return null;
  }
  if (!isDay(draft.day)) return "Choose the event date.";
  if (!draft.repeat && draft.endDay && (!isDay(draft.endDay) || draft.endDay < draft.day)) return "The last day must be on or after the event date.";
  if (!isTimeZone(draft.tz.trim())) return "Choose a valid time zone, like America/New_York.";
  if (!draft.allDay) {
    if (!isTime(draft.start)) return "Choose a start time with AM or PM, or select All day.";
    if (draft.end && (!isTime(draft.end) || draft.end <= draft.start)) return "The end time must be after the start time.";
  }
  return null;
}

/** Copy the transcript into notes if it fits the limits. Longer ones stay reachable through `source`. */
function transcriptNotes(text: string): { notes?: string } {
  return text.trim() && [...text].length <= 5000 && text.length <= 20000 ? { notes: text } : {};
}

export function taskInputFromNote(draft: NoteActionDraft) {
  const problem = noteActionProblem(draft);
  if (draft.kind !== "task" || problem) throw new Error(problem ?? "Review this as a task first.");
  return {
    text: draft.text.trim(),
    ...(draft.day ? { due: draft.day } : {}),
    priority: draft.priority,
    ...(draft.project.trim() ? { project: draft.project.trim() } : {}),
    source: draft.source,
    ...transcriptNotes(draft.transcript),
  };
}

export function eventInputFromNote(draft: NoteActionDraft) {
  const problem = noteActionProblem(draft);
  if (draft.kind !== "event" || problem) throw new Error(problem ?? "Review this as an event first.");
  return {
    title: draft.text.trim(),
    day: draft.day,
    ...(draft.endDay && draft.endDay > draft.day && !draft.repeat ? { endDay: draft.endDay } : {}),
    ...(!draft.allDay ? { start: draft.start, ...(draft.end ? { end: draft.end } : {}) } : {}),
    tz: draft.tz.trim(),
    ...(draft.repeat ? { repeat: draft.repeat } : {}),
    source: draft.source,
    ...transcriptNotes(draft.transcript),
  };
}
