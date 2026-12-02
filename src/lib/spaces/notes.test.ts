import { describe, expect, it } from "vitest";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import { homeSpaceUri, NOTE_COLLECTION } from "./home";
import type { SessionFetch } from "./credential";
import {
  discoverNoteSpaces,
  dropSavedDrafts,
  noteFromRecord,
  noteId,
  noteRecordForSave,
  saveNoteDraft,
  PEBBLE_NOTE_COLLECTION,
  valueOfNote,
  type NoteRecord,
  type NoteTarget,
} from "./notes";

const DID = "did:plc:notesowner";
const OTHER = "did:plc:anotherowner";
const HOME = homeSpaceUri(DID);
const PEBBLE = `at:space/${DID}/pebble.voice.notes/captures`;
const SAVED_AT = "2026-10-02T14:00:00.000Z";

function record(overrides: Partial<SpaceRecord> = {}): SpaceRecord {
  return {
    author: DID, collection: NOTE_COLLECTION, rkey: "same-key", cid: null, rev: "1",
    value: { $type: NOTE_COLLECTION, text: "original", createdAt: "2026-09-01T00:00:00.000Z" },
    ...overrides,
  };
}
function note(overrides: Partial<NoteRecord> = {}): NoteRecord {
  return { ...noteFromRecord(DID, HOME, record())!, ...overrides };
}

describe("note identity and sources", () => {
  it("distinguishes every part of the record identity, not just the key", () => {
    const target: NoteTarget = { spaceUri: HOME, author: DID, collection: NOTE_COLLECTION, rkey: "same-key" };
    const identities = [
      target,
      { ...target, spaceUri: PEBBLE },
      { ...target, author: OTHER },
      { ...target, collection: PEBBLE_NOTE_COLLECTION },
      { ...target, rkey: "another-key" },
    ].map(noteId);
    expect(new Set(identities).size).toBe(5);
    expect(noteId({ ...target })).toBe(identities[0]);
  });

  it("discovers home and existing Pebble spaces for whichever account is active", () => {
    const otherPebble = `at:space/${OTHER}/pebble.voice.notes/self`;
    expect(discoverNoteSpaces(OTHER, [
      { uri: otherPebble }, { uri: otherPebble }, { uri: homeSpaceUri(OTHER) },
      { uri: `at:space/${OTHER}/computer.spaces.chat/room` }, { uri: "not a space" },
    ])).toEqual([homeSpaceUri(OTHER), otherPebble]);
    expect(discoverNoteSpaces(DID, [])).toEqual([HOME]);
  });

  it("includes direct-open own Pebble notes in any valid space", () => {
    const spaceUri = `at:space/${OTHER}/custom.notes.shared/room`;
    const target = { spaceUri, author: DID, collection: PEBBLE_NOTE_COLLECTION, rkey: "note" };
    expect(discoverNoteSpaces(DID, [], target)).toEqual([HOME, spaceUri]);
    expect(discoverNoteSpaces(DID, [], { ...target, author: OTHER })).toEqual([HOME]);
    expect(discoverNoteSpaces(DID, [], { ...target, collection: NOTE_COLLECTION })).toEqual([HOME]);
    expect(discoverNoteSpaces(DID, [], { ...target, spaceUri: "https://example.test" })).toEqual([HOME]);
  });

  it("only adapts supported collections authored by the active account", () => {
    expect(noteFromRecord(DID, HOME, record())?.source).toBe("spaces");
    expect(noteFromRecord(DID, PEBBLE, record({ collection: PEBBLE_NOTE_COLLECTION }))?.source).toBe("pebble");
    expect(noteFromRecord(DID, HOME, record({ author: OTHER }))).toBeNull();
    expect(noteFromRecord(DID, PEBBLE, record())).toBeNull();
    expect(noteFromRecord(DID, HOME, record({ collection: "computer.spaces.task" }))).toBeNull();
  });
});

describe("note values", () => {
  it("checks display fields without coercing malformed values", () => {
    const value = { $type: 5, title: ["not text"], text: "kept", createdAt: {}, updatedAt: null, tags: ["one", 3, null, "two"] };
    expect(valueOfNote({ value })).toEqual({ text: "kept", tags: ["one", "two"] });
    for (const invalid of [null, undefined, 3, "text", ["text"]]) {
      expect(valueOfNote({ value: invalid })).toEqual({});
    }
    expect(value).toEqual({ $type: 5, title: ["not text"], text: "kept", createdAt: {}, updatedAt: null, tags: ["one", 3, null, "two"] });
  });
});

describe("note editing", () => {
  it("rejects a newer note without a CID and a deleted note before writing", async () => {
    const original = note();
    const draft = { title: "", text: "local edit" };
    for (const response of [
      Response.json({ value: { $type: NOTE_COLLECTION, text: "remote edit" } }),
      Response.json({ error: "RecordNotFound" }, { status: 400 }),
    ]) {
      const read: SessionFetch = async (path) => {
        expect(path).toContain("com.atproto.space.getRecord?");
        return response;
      };
      await expect(saveNoteDraft(read, original, draft)).rejects.toThrow(/changed|deleted/);
    }
  });

  it("uses its acknowledged revision for queued saves and recognizes a lost response", async () => {
    const original = note({ cid: "first" });
    let stored = { value: original.value, cid: "first" };
    let writes = 0;
    const session: SessionFetch = async (path, init) => {
      if (path.includes("getRecord?")) return Response.json(stored);
      const body = JSON.parse(String(init?.body));
      stored = { value: body.record, cid: `saved-${++writes}` };
      if (writes === 2) throw new Error("Lost response");
      return Response.json({ cid: stored.cid });
    };
    const { saved: first } = await saveNoteDraft(session, original, { title: "", text: "one" });
    expect(first.cid).toBe("saved-1");
    const next = { title: "", text: "two" };
    await expect(saveNoteDraft(session, first, next)).rejects.toThrow("Lost response");
    const { saved: retry } = await saveNoteDraft(session, first, next);
    expect(retry.value).toEqual(stored.value);
    expect(retry.cid).toBe("saved-2");
    expect(writes).toBe(2);
  });

  it("preserves native attachments, format, tags and unknown metadata", () => {
    const value = {
      $type: NOTE_COLLECTION, title: "Old", text: "before", format: "text/markdown",
      createdAt: "2026-08-01T00:00:00.000Z", tags: ["kept"],
      attachments: [{ file: { $type: "blob", ref: { $link: "cid" } } }],
      custom: { importedFrom: "another-client" },
    };
    const saved = noteRecordForSave(note({ value }), { title: " New ", text: "after" }, SAVED_AT);
    expect(saved).toEqual({ ...value, title: "New", text: "after", updatedAt: SAVED_AT });
    expect(value.title).toBe("Old");
    expect(value.text).toBe("before");
  });

  it("can clear a native title and change native tags without replacing the record", () => {
    const value = { title: "Old", text: "before", createdAt: "date", tags: ["old"], custom: true };
    expect(noteRecordForSave(note({ value }), { title: " ", text: "after", tags: ["a", " a ", "b", ""] }, SAVED_AT))
      .toEqual({ $type: NOTE_COLLECTION, text: "after", createdAt: "date", tags: ["a", "b"], custom: true, updatedAt: SAVED_AT });
  });

  it("edits a Pebble capture in its original schema without adding native fields", () => {
    const value = { $type: PEBBLE_NOTE_COLLECTION, text: "dictation", createdAt: "date", tags: { external: true }, audio: { ref: "audio" } };
    const pebble = note({ collection: PEBBLE_NOTE_COLLECTION, source: "pebble", spaceUri: PEBBLE, value });
    const saved = noteRecordForSave(pebble, { title: "Do not invent", text: "corrected dictation", tags: ["not native"] }, SAVED_AT);
    expect(saved).toEqual({ ...value, text: "corrected dictation", updatedAt: SAVED_AT });
    expect(saved).not.toHaveProperty("title");
    expect(saved).not.toHaveProperty("format");
  });

  it("preserves an external extension type and edits its existing title", () => {
    const value = { $type: "pebble.custom.extendedNote", title: "Before", text: "capture", createdAt: "date", format: "custom/format" };
    const saved = noteRecordForSave(note({ collection: PEBBLE_NOTE_COLLECTION, source: "pebble", value }), { title: "After", text: "edited" }, SAVED_AT);
    expect(saved).toEqual({ ...value, title: "After", text: "edited", updatedAt: SAVED_AT });
  });
});

describe("dropSavedDrafts", () => {
  it("drops a draft changed and changed back, keeps one that differs", () => {
    const saved = { title: "t", text: "A" };
    const drafts = new Map([
      ["a", { title: "t", text: "A" }],
      ["b", { title: "t", text: "B" }],
    ]);
    const records = new Map<string, unknown>([["a", 1], ["b", 2]]);
    const lastSaved = new Map([["a", JSON.stringify(saved)], ["b", JSON.stringify(saved)]]);
    expect(dropSavedDrafts(drafts, lastSaved, records)).toEqual(["a"]);
    expect([...drafts.keys()]).toEqual(["b"]);
    expect([...records.keys()]).toEqual(["b"]);
  });
});
