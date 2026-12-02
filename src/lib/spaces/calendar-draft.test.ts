import { describe, expect, it } from "vitest";
import { applyDraft, draftOf } from "./calendar-draft";
import { eventFromRecord, eventRecord } from "./calendar";
import { EVENT_COLLECTION } from "./home";

const ME = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

const read = (value: Record<string, unknown>) =>
  eventFromRecord({ collection: EVENT_COLLECTION, rkey: "3lk2vqm4c7s2n", cid: null, rev: "3lk2vqm4c7s2n", author: ME, value })!;

describe("applyDraft", () => {
  it("keeps fields another client wrote through an edit", () => {
    const event = read({
      $type: EVENT_COLLECTION,
      title: "Lunch",
      day: "2026-09-06",
      start: "12:30",
      location: "Cafe",
      createdAt: "2026-09-06T12:00:00.000Z",
      "example.test#colour": "teal",
    });
    const edited = applyDraft(event, { ...draftOf(event), title: "Long lunch", location: "" });
    const written = eventRecord(edited) as unknown as Record<string, unknown>;
    expect(written["example.test#colour"]).toBe("teal");
    expect(written.title).toBe("Long lunch");
    // A field cleared in the editor comes off; extra does not bring it back.
    expect(written.location).toBeUndefined();
    expect(read(written)).toEqual({ ...edited, storedValue: written, extra: { "example.test#colour": "teal" } });
  });

  it("an event with no extra fields gets none", () => {
    const event = read({ $type: EVENT_COLLECTION, title: "Lunch", day: "2026-09-06", createdAt: "2026-09-06T12:00:00.000Z" });
    expect(applyDraft(event, draftOf(event)).extra).toBeUndefined();
  });
});
