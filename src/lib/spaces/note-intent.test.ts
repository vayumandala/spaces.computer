import { describe, expect, it } from "vitest";
import { classifyPebbleNote } from "./note-intent";
import { dateToTid } from "./tid";
import type { NoteRecord } from "./notes";

const CAPTURE = "2026-10-02T02:30:00.000Z"; // Thursday in New York, Friday in Tokyo.
const ZONE = "America/New_York";
function note(text: string, createdAt = CAPTURE): NoteRecord {
  return {
    id: "note", source: "pebble", spaceUri: "at:space/did:plc:owner/pebble.voice.notes/self",
    author: "did:plc:writer", collection: "pebble.voice.note", rkey: dateToTid(new Date(CAPTURE)),
    cid: null, rev: "", value: { $type: "pebble.voice.note", text, createdAt },
  };
}
const classify = (text: string) => classifyPebbleNote(note(text), ZONE);

describe("clear single intents", () => {
  it("recognizes a plain imperative without inventing a due date", () => {
    expect(classify("Finish favicon changes")).toMatchObject({ kind: "task", record: {
      $type: "computer.spaces.task", text: "Finish favicon changes", createdAt: CAPTURE,
    } });
    const result = classify("Finish favicon changes");
    if (result.kind === "task") expect(result.record).not.toHaveProperty("due");
  });
  it("extracts a dated task and preserves full provenance and transcript", () => {
    const original = note("  Call Alex tomorrow  ");
    const snapshot = structuredClone(original);
    expect(classifyPebbleNote(original, ZONE)).toEqual({ kind: "task", record: {
      $type: "computer.spaces.task", text: "Call Alex", due: "2026-10-02",
      notes: "  Call Alex tomorrow  ", createdAt: CAPTURE,
      source: `${original.spaceUri}/${original.author}/${original.collection}/${original.rkey}`,
    } });
    expect(original).toEqual(snapshot);
  });
  it("routes the appointment rather than the act of booking it", () => {
    expect(classify("Dentist Friday at 3pm")).toMatchObject({ kind: "event", record: {
      title: "Dentist", day: "2026-10-02", start: "15:00", tz: ZONE, createdAt: CAPTURE,
    } });
    expect(classify("Book dentist Friday")).toMatchObject({ kind: "task", record: { text: "Book dentist", due: "2026-10-02" } });
  });
  it.each(["Remind me to buy milk tomorrow", "I need to buy milk tomorrow", "Task: buy milk tomorrow"])("accepts explicit task wording: %s", (text) => {
    expect(classify(text)).toMatchObject({ kind: "task", record: { text: "buy milk", due: "2026-10-02" } });
  });
  it("keeps a single shopping task with multiple objects", () => {
    expect(classify("Buy milk and eggs tomorrow")).toMatchObject({ kind: "task", record: { text: "Buy milk and eggs" } });
  });
  it("supports explicit all-day events and dated annual occasions", () => {
    expect(classify("Conference Friday all day")).toMatchObject({ kind: "event", record: { title: "Conference", day: "2026-10-02" } });
    expect(classify("Mum's birthday January 28")).toMatchObject({ kind: "event", record: { title: "Mum's birthday", day: "2027-01-28", repeat: "yearly" } });
  });
  it("preserves an unambiguous event range without an invented duration", () => {
    expect(classify("Meeting Friday 3-4pm")).toMatchObject({ kind: "event", record: { start: "15:00", end: "16:00" } });
    const result = classify("Dentist Friday 3pm");
    if (result.kind !== "event") throw new Error("Expected an event");
    expect(result.record).not.toHaveProperty("end");
  });
});

describe("capture calendar", () => {
  it("uses the supplied zone rather than the viewing computer's day", () => {
    expect(classifyPebbleNote(note("Call Alex tomorrow"), ZONE)).toMatchObject({ kind: "task", record: { due: "2026-10-02" } });
    expect(classifyPebbleNote(note("Call Alex tomorrow"), "Asia/Tokyo")).toMatchObject({ kind: "task", record: { due: "2026-10-03" } });
  });
  it("handles the DST boundary as calendar days", () => {
    expect(classifyPebbleNote(note("Call Alex tomorrow", "2026-11-01T05:30:00Z"), ZONE)).toMatchObject({ kind: "task", record: { due: "2026-11-02" } });
  });
  it("uses the calendar parser's next-Friday semantics for tasks too", () => {
    expect(classifyPebbleNote(note("Call Alex next Friday"), "Asia/Tokyo")).toMatchObject({ kind: "task", record: { due: "2026-10-09" } });
  });
  it("requires a valid zone and capture time, with valid TID fallback", () => {
    expect(classifyPebbleNote(note("Call Alex tomorrow"), "Moon/Base").kind).toBe("note");
    expect(classifyPebbleNote(note("Call Alex tomorrow", "bad"), ZONE).kind).toBe("task");
    expect(classifyPebbleNote({ ...note("Call Alex tomorrow", "bad"), rkey: "not-a-tid" }, ZONE).kind).toBe("note");
  });
});

describe("uncertain or unsupported input stays a note", () => {
  it.each(["for two hours", "for an hour", "for 2 hours", "during 90 minutes", "for an hour and a half", "for 1.5hours", "for 30min"])(
    "does not discard an unsupported duration: %s", (duration) => {
      expect(classify(`Dentist Friday at 3pm ${duration}`)).toEqual({ kind: "note", reason: "Unsupported duration." });
    },
  );
  it.each([
    "Note: Call Alex tomorrow", "Note to self: Call Alex tomorrow", "Maybe call Alex tomorrow",
    "Don't call Alex tomorrow", "Do not call Alex tomorrow", "I called Alex yesterday",
    "Dentist was Friday at 3pm", "If I can, call Alex tomorrow", "Could call Alex tomorrow",
    "Call Alex?", "Call Alex and email Sam tomorrow", "Dentist Friday and lunch Saturday",
    "Call Alex, email Sam tomorrow", "Call Alex & email Sam tomorrow", "Dentist no longer Friday 3pm",
    "Call Alex or email Sam tomorrow", "Do you know Alex", "Finish tomorrow",
    "Call Alex. Buy milk.", "Call Alex\nBuy milk", "Call Alex every week", "Meeting every Monday 3pm",
    "Meeting weekly Friday 3pm", "Call Alex yearly Friday", "Call Alex tomorrow at 3pm",
    "Remind me to take medicine at 8pm", "Call Alex tomorrow morning", "Call Alex in two days",
    "Dentist Friday at 3", "Dentist Friday 3:30", "Dentist Friday", "Dentist 3pm",
    "Dentist Friday at 25:00", "Dentist Friday 3pm PST", "Dentist Friday 3pm and Saturday 4pm",
    "Dentist Friday 3pm-2pm", "Dentist Friday 11pm to 1am", "Dentist moved to Friday 3pm",
    "Conference Friday all day 3pm", "Dentist February 30 at 3pm", "Call Alex 2026-02-30",
    "Meeting about Mum's birthday Friday 3pm", "Meeting about the trip Friday",
    "Call Alex February 30", "Call Alex 2026-09-30", "Dentist 2026-09-30 3pm", "A nice thought about Friday",
  ])("does not route %s", (text) => {
    expect(classify(text)).toMatchObject({ kind: "note", reason: expect.any(String) });
  });
  it("rejects unsupported sources, empty input, invalid identity, and oversized content", () => {
    expect(classifyPebbleNote({ ...note("Call Alex"), source: "spaces" }, ZONE).kind).toBe("note");
    expect(classify(" ").kind).toBe("note");
    expect(classifyPebbleNote({ ...note("Call Alex"), spaceUri: "invalid" }, ZONE).kind).toBe("note");
    expect(classify(`Call ${"x".repeat(501)}`).kind).toBe("note");
    expect(classify(`Dentist Friday 3pm ${"x".repeat(201)}`).kind).toBe("note");
    expect(classify(`Call ${"x".repeat(5001)}`).kind).toBe("note");
  });
});
