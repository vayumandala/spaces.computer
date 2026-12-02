/** Classifies voice notes as tasks or events locally. Anything unclear stays a note. */
import { eventRecord, parseEventQuickAdd } from "./calendar";
import { isDay, isoDay, parseQuickAdd, taskRecord } from "./tasks";
import { isTimeZone, noteCapturedAt, noteSourceTarget } from "./note-actions";
import { PEBBLE_NOTE_COLLECTION, valueOfNote, type NoteRecord } from "./notes";
import { formatSpaceRecordUri } from "./uri";

export type NoteIntent =
  | { kind: "note"; reason?: string }
  | { kind: "task"; record: Record<string, unknown> }
  | { kind: "event"; record: Record<string, unknown> };

const TASK_VERBS = "finish|complete|call|email|text|message|send|reply|buy|pick up|collect|pay|renew|book|schedule|prepare|write|read|review|check|fix|update|submit|return|order|clean|wash|take|bring|make|do|add|remove|replace|install|cancel|reschedule";
const EVENT_NOUNS = "dentist|doctor|appointment|meeting|coffee|lunch|dinner|breakfast|interview|flight|train|concert|conference|party|wedding|birthday|anniversary|holiday|vacation|trip|class|lesson|therapy|haircut";
const TASK_START = new RegExp(`^(?:${TASK_VERBS})\\b`, "i");
const EVENT_START = new RegExp(`^(?:(?:my|our|the|a|an)\\s+)?(?:${EVENT_NOUNS})\\b`, "i");
const NAMED_OCCASION = /^[\p{L}\p{M} '-]+(?:'s|’s)\s+(?:birthday|anniversary)\b/iu;
const MULTIPLE_ACTIONS = new RegExp(`(?:\\b(?:and(?:\\s+then)?|then|also|plus|or|but)\\b|[,&])\\s*(?:(?:i\\s+(?:need|have)\\s+to|please)\\s+)?(?:${TASK_VERBS}|${EVENT_NOUNS})\\b`, "i");
const UNCERTAIN = /\b(?:maybe|perhaps|possibly|might|could|would|should|if|unless|wish|wonder|consider|considering|hypothetically)\b/i;
const NEGATED = /\b(?:no|not|never|neither|nor|don't|doesn't|didn't|won't|can't|cannot|isn't|wasn't|weren't|isnt|dont|didnt|wont|cant)\b/i;
const PAST = /\b(?:yesterday|ago|had|was|were|went|did|done|finished|completed|cancelled|canceled|moved|rescheduled|postponed|missed|attended)\b|\blast\s+(?:week|month|year|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
const UNSUPPORTED_REPEAT = /\b(?:daily|weekly|monthly|weekdays|weekends|fortnightly|biweekly|recurring|repeat)\b|\bevery\s+(?!year\b)/i;
// Time words left after parsing mean the parser missed something, so keep the note.
const REMAINING_TIME = /\b(?:morning|afternoon|evening|tonight|tonite|later|soon|o'clock|am|pm|noon|midnight|PST|PDT|EST|EDT|CST|CDT|MST|MDT|UTC|GMT)\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(?:am|pm)\b|\b(?:at|from|by|before|after|around)\s+(?:\d|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|eleven\b|twelve\b)|\bin\s+\w+\s+(?:minutes?|hours?|days?|weeks?|months?)\b|\b(?:next|this)\s+(?:month|year|weekend)\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\b|\b[A-Za-z_]+\/[A-Za-z_]+\b/i;
const REMAINING_DATE = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d/i;
const WRITTEN_RANGE = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/i;
// The quick-add parser cannot handle durations. Keep the note rather than
// make a start-only event from "for two hours".
const UNSUPPORTED_DURATION = /\b(?:for|during)\s+(?:(?:[a-z]+|\d+(?:\.\d+)?)\s+){0,6}(?:minutes?|hours?|days?|weeks?|months?|years?|mins?|hrs?)\b|\b(?:for|during)\s+\d+(?:\.\d+)?\s*(?:h|m|mins?|hrs?|minutes?|hours?)\b/i;

const ordinary = (reason: string): NoteIntent => ({ kind: "note", reason });

/** The parsers read local date parts, so return the capture's day in the
 * saved zone as a local-noon Date, without changing the runtime's zone. */
function calendarAnchor(capture: Date, timeZone: string): Date {
  const parts = new Intl.DateTimeFormat("en-US-u-ca-iso8601-nu-latn", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(capture);
  const part = (name: string) => Number(parts.find((entry) => entry.type === name)?.value);
  const date = new Date(2000, 0, 1, 12);
  date.setFullYear(part("year"), part("month") - 1, part("day"));
  return date;
}

/** Classify a Pebble note. Pure: no writes and no model calls. */
export function classifyPebbleNote(note: NoteRecord, timeZone: string): NoteIntent {
  if (note.source !== "pebble" || note.collection !== PEBBLE_NOTE_COLLECTION) return ordinary("Unsupported source.");
  const original = valueOfNote(note).text;
  if (!original?.trim()) return ordinary("The note has no text.");
  if ([...original].length > 5000 || new TextEncoder().encode(original).length > 20000) return ordinary("Too long for a task or event.");
  const zone = timeZone.trim();
  if (!isTimeZone(zone)) return ordinary("Invalid time zone.");
  const capture = noteCapturedAt(note);
  if (!capture) return ordinary("Invalid note time.");
  const source = formatSpaceRecordUri(note.spaceUri, note.author, note.collection, note.rkey);
  if (!noteSourceTarget(source)) return ordinary("Invalid source address.");

  let text = original.trim().replace(/[’]/g, "'");
  if (/^(?:note(?:\s+to\s+self)?|thought|idea|journal|diary|remember\s+that)\b/i.test(text)) return ordinary("Marked as a note.");
  if (UNCERTAIN.test(text) || NEGATED.test(text) || PAST.test(text) || /\?/.test(text)) return ordinary("Uncertain, negative or past tense.");
  if (/[\r\n;]|[.!]\s+\S/.test(text) || MULTIPLE_ACTIONS.test(text)) return ordinary("More than one statement or action.");
  if (UNSUPPORTED_REPEAT.test(text)) return ordinary("Unsupported repeat.");
  if (UNSUPPORTED_DURATION.test(text)) return ordinary("Unsupported duration.");

  let explicitTask = false;
  let explicitEvent = false;
  const taskPrefix = /^(?:(?:task|todo|to-do|reminder)\s*:\s*|remind\s+me\s+to\s+|i\s+(?:need|have)\s+to\s+|i\s+must\s+|please\s+)/i;
  const eventPrefix = /^(?:event|calendar)\s*:\s*/i;
  if (taskPrefix.test(text)) { explicitTask = true; text = text.replace(taskPrefix, ""); }
  else if (eventPrefix.test(text)) { explicitEvent = true; text = text.replace(eventPrefix, ""); }
  if (/^(?:i|we|he|she|they|you)\b/i.test(text)) return ordinary("Reads as narrative.");
  if (/^(?:do|does|can|will|have)\s+(?:you|we|i|they|he|she)\b/i.test(text)) return ordinary("Reads as a question.");

  const allDay = /\ball[ -]day\b/i.test(text);
  const parsedText = text.replace(/\ball[ -]day\b/gi, " ").replace(/\s+/g, " ").trim();
  const anchor = calendarAnchor(capture, zone);
  const event = parseEventQuickAdd(parsedText, anchor, { requireMeridiem: true });
  if (event.ambiguousTime) return ordinary("The time needs AM or PM.");
  const leftovers = parseEventQuickAdd(event.title, anchor, { requireMeridiem: true });
  if (leftovers.day || leftovers.start || leftovers.ambiguousTime || REMAINING_TIME.test(event.title) || REMAINING_DATE.test(event.title)) return ordinary("Unparsed date or time.");
  if (WRITTEN_RANGE.test(parsedText) && !event.end && !event.endDay) return ordinary("Unparsed time range.");
  if (event.day && (!isDay(event.day) || event.day < isoDay(anchor))) return ordinary("The date has passed.");

  // Imperatives are tasks: "Book dentist Friday" is a task, while
  // "Dentist Friday at 3pm" is the appointment.
  if (!explicitEvent && (explicitTask || TASK_START.test(parsedText))) {
    if (event.start || event.end || event.endDay || event.repeat || allDay) return ordinary("Tasks can't have a time, range or repeat.");
    const task = parseQuickAdd(event.title, anchor);
    const title = task.text.trim();
    if (!title || [...title].length > 500 || new TextEncoder().encode(title).length > 3000) return ordinary("Task text is empty or too long.");
    if (!title.replace(TASK_START, "").replace(/[.,!]/g, "").trim()) return ordinary("Task has no object.");
    return { kind: "task", record: {
      ...taskRecord({ text: title, due: event.day ?? task.due, priority: task.priority ?? 4, project: task.project, source, notes: original, createdAt: capture.toISOString() }),
      notes: original,
    } };
  }

  const namedOccasion = NAMED_OCCASION.test(parsedText) && !EVENT_START.test(parsedText);
  if (!explicitEvent && !EVENT_START.test(parsedText) && !namedOccasion) return ordinary("Not a clear task or event.");
  if (!event.day) return ordinary("Event has no date.");
  const occasion = /^(?:(?:my|our|the|a|an)\s+)?(?:birthday|anniversary)\b/i.test(parsedText) || namedOccasion;
  if (event.repeat && !occasion && !/\b(?:yearly|annually|annual|every\s+year)\b/i.test(parsedText)) return ordinary("Unclear repeat.");
  const dateOnlyEvent = occasion || /^(?:(?:my|our|the|a|an)\s+)?(?:holiday|vacation|trip)\b/i.test(parsedText);
  if (!event.start && !allDay && !dateOnlyEvent) return ordinary("Event has no time.");
  if (allDay && event.start) return ordinary("Has both all-day and a start time.");
  if (event.end && event.start && event.end <= event.start) return ordinary("Invalid time range.");
  const title = event.title.trim();
  if (!title || [...title].length > 200 || new TextEncoder().encode(title).length > 2000) return ordinary("Event title is empty or too long.");
  return { kind: "event", record: {
    ...eventRecord({ title, day: event.day, endDay: event.endDay, start: event.start, end: event.end, repeat: event.repeat, tz: zone, source, notes: original, createdAt: capture.toISOString() }),
    notes: original,
  } };
}
