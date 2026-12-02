import { beforeEach, describe, expect, it, vi } from "vitest";
import { appFor, openRecordWithApp } from "./open-with";
import { useWindows } from "@/stores/windows";
import { homeSpaceUri, NOTE_COLLECTION } from "./spaces/home";
import { PEBBLE_NOTE_COLLECTION } from "./spaces/notes";
import type { SpaceRecord } from "./hooks/use-spaces";

vi.mock("./spaces/chat", () => ({
  CHAT_TYPE: "computer.spaces.chat",
  MESSAGE_COLLECTION: "computer.spaces.message",
  listConversations: vi.fn().mockResolvedValue([]),
}));

const me = "did:plc:notesreader";
const pebble = `at:space/${me}/pebble.voice.notes/one`;
const record = (collection = PEBBLE_NOTE_COLLECTION, author = me): SpaceRecord => ({
  collection, author, rkey: "same-key", cid: null, rev: "3lk2vqm4c7s2n",
  value: { $type: collection, text: "A note" },
});

describe("Notes file associations", () => {
  beforeEach(() => useWindows.setState({ wins: [], nextZ: 1, seq: 0 }));

  it("opens a Pebble record with its complete source identity", () => {
    expect(appFor(PEBBLE_NOTE_COLLECTION)).toBe("notes");
    openRecordWithApp(pebble, record(), me);
    expect(useWindows.getState().wins[0]).toMatchObject({
      kind: "notes", spaceUri: pebble, author: me, collection: PEBBLE_NOTE_COLLECTION, rkey: "same-key",
    });
  });

  it("switches two notes with the same rkey without retaining the previous source", () => {
    openRecordWithApp(pebble, record(), me);
    openRecordWithApp(homeSpaceUri(me), record(NOTE_COLLECTION), me);
    expect(useWindows.getState().wins).toHaveLength(1);
    expect(useWindows.getState().wins[0]).toMatchObject({
      spaceUri: homeSpaceUri(me), collection: NOTE_COLLECTION, rkey: "same-key",
    });
    useWindows.getState().openNotes("another-home-key");
    expect(useWindows.getState().wins[0]).toMatchObject({ spaceUri: "", rkey: "another-home-key" });
    expect(useWindows.getState().wins[0].collection).toBeUndefined();
    expect(useWindows.getState().wins[0].author).toBeUndefined();
  });

  it("numbers each pick, so opening the same note twice is seen twice", () => {
    openRecordWithApp(pebble, record(), me);
    const first = useWindows.getState().wins[0].pick;
    openRecordWithApp(pebble, record(), me);
    expect(useWindows.getState().wins).toHaveLength(1);
    expect(useWindows.getState().wins[0].pick).not.toBe(first);
    expect(useWindows.getState().wins[0]).toMatchObject({ spaceUri: pebble, rkey: "same-key" });
  });

  it("keeps someone else's note in its original record viewer", () => {
    openRecordWithApp(pebble, record(PEBBLE_NOTE_COLLECTION, "did:plc:someoneelse"), me);
    expect(useWindows.getState().wins[0].kind).toBe("record");
  });

  it("keeps unsupported native note locations and signed-out opens generic", () => {
    openRecordWithApp(pebble, record(NOTE_COLLECTION), me);
    openRecordWithApp(pebble, record(), null);
    expect(useWindows.getState().wins.every((w) => w.kind === "record")).toBe(true);
  });
});

describe("sharing records open in their apps", () => {
  beforeEach(() => useWindows.setState({ wins: [], nextZ: 1, seq: 0 }));

  const home = homeSpaceUri(me);
  const mine = (collection: string, rkey: string, value: Record<string, unknown>): SpaceRecord => ({
    collection, author: me, rkey, cid: null, rev: "3lk2vqm4c7s2n", value: { $type: collection, ...value },
  });

  it("opens a circle in Contacts, picked by its record key", () => {
    expect(appFor("computer.spaces.circle")).toBe("contacts");
    openRecordWithApp(home, mine("computer.spaces.circle", "3mcircle22222", { name: "Family", members: [] }), me);
    expect(useWindows.getState().wins[0]).toMatchObject({ kind: "contacts", rkey: "3mcircle22222" });
  });

  it("opens a waiting invite in Invites", () => {
    expect(appFor("computer.spaces.invitation")).toBe("invites");
    openRecordWithApp(home, mine("computer.spaces.invitation", "k", { space: "at:space/did:plc:x/computer.spaces.list/3m", from: "did:plc:x" }), me);
    expect(useWindows.getState().wins[0].kind).toBe("invites");
  });

  it("opens a shared calendar in Calendar and a shared list in Tasks", () => {
    expect(appFor("computer.spaces.mount")).toBe("shared");
    openRecordWithApp(home, mine("computer.spaces.mount", "a", { space: "at:space/did:plc:x/computer.spaces.calendar/3m" }), me);
    openRecordWithApp(home, mine("computer.spaces.mount", "b", { space: "at:space/did:plc:x/computer.spaces.list/3m" }), me);
    expect(useWindows.getState().wins.map((w) => w.kind)).toEqual(["calendar", "tasks"]);
  });

  it("opens a shared folder in its own window, named as the mount names it", () => {
    const folder = "at:space/did:plc:x/computer.spaces.folder/3m";
    openRecordWithApp(home, mine("computer.spaces.mount", "e", { space: folder, name: "Trip photos" }), me);
    expect(useWindows.getState().wins.map((w) => [w.kind, w.spaceUri, w.title])).toEqual([
      ["shared-folder", folder, "Trip photos"],
    ]);
  });

  it("keeps someone else's, or a mount of anything else, as a plain record", () => {
    openRecordWithApp(home, { ...mine("computer.spaces.circle", "c", { name: "Theirs" }), author: "did:plc:someoneelse" }, me);
    openRecordWithApp(home, mine("computer.spaces.mount", "d", { space: "at:space/did:plc:x/computer.spaces.chat/3m" }), me);
    expect(useWindows.getState().wins.map((w) => w.kind)).toEqual(["record", "record"]);
  });
});
