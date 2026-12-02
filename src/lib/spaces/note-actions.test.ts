import { describe, expect, it } from "vitest";
import {
  eventInputFromNote, noteActionProblem, noteCapturedAt, noteSourceTarget,
  suggestNoteAction, taskInputFromNote,
} from "./note-actions";
import { dateToTid } from "./tid";
import type { NoteRecord } from "./notes";

// A Thursday in the device's calendar. "Tomorrow" and "Friday" should
// resolve the same in any time zone.
const CAPTURE = new Date(2026, 9, 1, 15, 30);
const SPACE = "at:space/did:plc:owner/pebble.voice.notes/self";
const AUTHOR = "did:plc:writer";
const TEXT = "Call Alex tomorrow";

function note(value: unknown = { text: TEXT, createdAt: CAPTURE.toISOString() }, rkey = dateToTid(CAPTURE)): NoteRecord {
  return {
    spaceUri: SPACE, id: "test-note", source: "pebble", author: AUTHOR,
    collection: "pebble.voice.note", rkey, rev: "", cid: null, value,
  };
}

describe("note capture dates", () => {
  it("anchors relative dates to capture, not the day the review opens", () => {
    const draft = suggestNoteAction("task", note(), TEXT);
    expect(draft.day).toBe("2026-10-02");
    expect(draft.text).toBe("Call Alex");
    expect(draft.capturedAt).toEqual(CAPTURE);
    expect(draft.transcript).toBe(TEXT);
    expect(taskInputFromNote(draft)).toMatchObject({ text: "Call Alex", due: "2026-10-02", notes: TEXT });
  });

  it("uses a valid createdAt before a different TID timestamp", () => {
    expect(noteCapturedAt(note(undefined, dateToTid(new Date(2026, 8, 1))))).toEqual(CAPTURE);
  });

  it.each(["not a date", "2026-02-30T12:00:00Z", "2026-10-01T24:00:00Z", "2026-10-01", "2026-10-01T12:00:00"])(
    "falls back to the TID for malformed createdAt %s", (createdAt) => {
      const original = note({ createdAt, text: TEXT });
      expect(noteCapturedAt(original)).toEqual(CAPTURE);
      expect(suggestNoteAction("task", original, TEXT).day).toBe("2026-10-02");
    },
  );

  it("leaves dates for manual review when both capture sources are invalid", () => {
    const draft = suggestNoteAction("event", note({ createdAt: "bad" }, "not-a-tid"), "Dentist tomorrow");
    expect(draft.capturedAt).toBeNull();
    expect(draft.day).toBe("");
    expect(noteActionProblem(draft)).toBe("Choose the event date.");
  });
});

describe("reviewing a spoken event", () => {
  it("suggests Friday but requires choosing AM/PM for at 3", () => {
    const draft = suggestNoteAction("event", note(), "Dentist Friday at 3");
    expect(draft).toMatchObject({ text: "Dentist", day: "2026-10-02", start: "", allDay: false, ambiguousTime: true });
    expect(noteActionProblem(draft)).toContain("Choose a start time");
    expect(() => eventInputFromNote(draft)).toThrow("Choose a start time");
    expect(eventInputFromNote({ ...draft, start: "15:00", end: "16:00", tz: "America/New_York" })).toMatchObject({
      title: "Dentist", day: "2026-10-02", start: "15:00", end: "16:00", tz: "America/New_York",
      notes: "Dentist Friday at 3",
    });
    expect(eventInputFromNote({ ...draft, allDay: true })).not.toHaveProperty("start");
  });

  it.each(["3pm", "3 pm", "15:00"])("keeps an unambiguous spoken time: %s", (clock) => {
    const draft = suggestNoteAction("event", note(), `Dentist Friday at ${clock}`);
    expect(draft.start).toBe("15:00");
    expect(draft.ambiguousTime).toBe(false);
    expect(noteActionProblem(draft)).toBeNull();
  });

  it("does not guess AM/PM for unqualified ranges or 3:30", () => {
    for (const clock of ["3-4", "3:30", "9:30 to 10:30"]) {
      const draft = suggestNoteAction("event", note(), `Dentist Friday at ${clock}`);
      expect(draft.start).toBe("");
      expect(draft.ambiguousTime).toBe(true);
    }
    expect(suggestNoteAction("event", note(), "Dentist Friday 3-4pm")).toMatchObject({ start: "15:00", end: "16:00", ambiguousTime: false });
  });

  it("takes a title up to Calendar's limit and refuses a longer one", () => {
    const draft = suggestNoteAction("event", note(), "Dentist Friday 3pm");
    expect(noteActionProblem({ ...draft, text: "t".repeat(2000) })).toBeNull();
    expect(noteActionProblem({ ...draft, text: "t".repeat(2001) })).toBe("Title must be 2000 characters or fewer.");
    // A letter with a combining accent is one character of the limit, as it is in the lexicon.
    expect(noteActionProblem({ ...draft, text: "e\u0301".repeat(1001) })).toBeNull();
    expect(noteActionProblem({ ...draft, text: "e\u0301".repeat(2001) })).toBe("Title must be 2000 characters or fewer.");
    // 1,600 four-byte characters: under 2,000 characters, over the 6,000 bytes.
    expect(noteActionProblem({ ...draft, text: "\u{1D49C}".repeat(1600) })).toBe("Title is too long.");
  });

  it("rejects invalid edited dates, time ranges, and zones", () => {
    const draft = suggestNoteAction("event", note(), "Dentist Friday 3pm");
    expect(noteActionProblem({ ...draft, day: "2026-02-30" })).toBe("Choose the event date.");
    expect(noteActionProblem({ ...draft, end: "14:00" })).toContain("end time");
    expect(noteActionProblem({ ...draft, tz: "Moon/Base" })).toContain("time zone");
    expect(noteActionProblem({ ...draft, endDay: "2026-09-30" })).toContain("last day");
    const task = suggestNoteAction("task", note(), TEXT);
    expect(noteActionProblem({ ...task, day: "2026-02-30" })).toContain("valid due date");
  });
});

describe("original note identity", () => {
  it("keeps the space, distinct writer, collection, and record key", () => {
    const original = note();
    const snapshot = structuredClone(original);
    const draft = suggestNoteAction("task", original, TEXT);
    expect(draft.source).toBe(`${SPACE}/${AUTHOR}/pebble.voice.note/${original.rkey}`);
    expect(noteSourceTarget(taskInputFromNote(draft).source)).toEqual({
      spaceUri: SPACE, author: AUTHOR, collection: "pebble.voice.note", rkey: original.rkey,
    });
    expect(original).toEqual(snapshot);
  });

  it("does not turn malformed or ordinary at-uris into note destinations", () => {
    for (const source of [undefined, "javascript:alert(1)", SPACE, "at://did:plc:writer/pebble.voice.note/key"])
      expect(noteSourceTarget(source)).toBeNull();
  });
});
