import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  discardCount,
  discardPageDrafts,
  expiredDraftKeys,
  fitDraft,
  fitStash,
  forgetPageDrafts,
  heldKey,
  HeldDrafts,
  pageDraftKeys,
  stashDraft,
  stashedDraft,
  unstashDraft,
} from "./held-drafts";

const ME = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";

/** A Map-backed localStorage with browser-like key order. */
function fakeStorage() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", fakeStorage());
});

type Draft = { text: string; notes: string };
const like: Draft = { text: "", notes: "" };

describe("fitDraft", () => {
  it("keeps the fields the draft has, of the same type", () => {
    expect(fitDraft({ text: "a", notes: "b", extra: 1 }, like)).toEqual({ text: "a", notes: "b" });
    expect(fitDraft({ text: "a" }, like)).toBeUndefined();
    expect(fitDraft({ text: "a", notes: 2 }, like)).toBeUndefined();
    expect(fitDraft("a", like)).toBeUndefined();
    expect(fitDraft("a", "")).toBe("a");
    expect(fitDraft(null, "")).toBeUndefined();
  });
});

describe("the stash", () => {
  it("is the account's own", () => {
    stashDraft(ME, "tasks home", "t1", { text: "mine", notes: "" });
    expect(stashedDraft(ME, "tasks home", "t1", like)).toEqual({ text: "mine", notes: "" });
    expect(stashedDraft(OTHER, "tasks home", "t1", like)).toBeUndefined();
    expect(stashedDraft(ME, "tasks at://x", "t1", like)).toBeUndefined();
  });

  it("forgets only what this page stashed for the account", () => {
    stashDraft(ME, "journal", "2026-11-17", "mine");
    stashDraft(OTHER, "journal", "2026-11-17", "theirs");
    // Another tab's, or this one's before a reload.
    localStorage.setItem(heldKey(ME, "journal", "2026-11-16"), JSON.stringify({ page: "elsewhere", at: Date.now(), value: "kept" }));
    forgetPageDrafts(ME);
    expect(stashedDraft(ME, "journal", "2026-11-17", "")).toBeUndefined();
    expect(stashedDraft(ME, "journal", "2026-11-16", "")).toBe("kept");
    expect(stashedDraft(OTHER, "journal", "2026-11-17", "")).toBe("theirs");
  });

  it("names this page's keys from stored entries", () => {
    const mine = heldKey(ME, "notes", "n1");
    const entries: [string, string | null][] = [
      [mine, JSON.stringify({ page: "p1", value: "a" })],
      [heldKey(ME, "notes", "n2"), JSON.stringify({ page: "p2", value: "b" })],
      [heldKey(OTHER, "notes", "n1"), JSON.stringify({ page: "p1", value: "c" })],
      [heldKey(ME, "notes", "n3"), "not json"],
      ["os-wallpaper:" + ME, "x"],
    ];
    expect(pageDraftKeys(entries, ME, "p1")).toEqual([mine]);
  });

  it("is removed for a value only while it still holds that value", () => {
    stashDraft(ME, "notes", "n1", { text: "newer", notes: "" });
    unstashDraft(ME, "notes", "n1", { text: "older", notes: "" });
    expect(stashedDraft(ME, "notes", "n1", like)).toEqual({ text: "newer", notes: "" });
    unstashDraft(ME, "notes", "n1", { text: "newer", notes: "" });
    expect(stashedDraft(ME, "notes", "n1", like)).toBeUndefined();
  });

  it("names drafts stashed more than 30 days ago, any account's", () => {
    const now = Date.parse("2026-11-17T12:00:00.000Z");
    const day = 24 * 60 * 60 * 1000;
    const old = heldKey(OTHER, "notes", "n1");
    const unstamped = heldKey(ME, "notes", "n2");
    const entries: [string, string | null][] = [
      [old, JSON.stringify({ page: "p1", at: now - 31 * day, value: "a" })],
      [heldKey(ME, "notes", "n1"), JSON.stringify({ page: "p1", at: now - 29 * day, value: "b" })],
      [unstamped, JSON.stringify({ page: "p1", value: "c" })],
      ["os-wallpaper:" + ME, "x"],
    ];
    expect(expiredDraftKeys(entries, now)).toEqual([old, unstamped]);
  });

  it("drops expired drafts when a page first reads a stash", async () => {
    vi.resetModules();
    const fresh = await import("./held-drafts");
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    localStorage.setItem(heldKey(OTHER, "notes", "n1"), JSON.stringify({ page: "p1", at: old, value: "a" }));
    fresh.stashDraft(ME, "notes", "n2", "b");
    expect(fresh.stashedDraft(ME, "notes", "n2", "")).toBe("b");
    expect(localStorage.getItem(heldKey(OTHER, "notes", "n1"))).toBeNull();
  });
});

describe("HeldDrafts", () => {
  it("holds a draft until a save of that same draft lands", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.hold("t1", { text: "first", notes: "" });
    held.hold("t1", { text: "second", notes: "" });
    // An earlier save landing keeps text typed after it.
    held.landed("t1", { text: "first", notes: "" });
    expect(held.has("t1")).toBe(true);
    expect(stashedDraft(ME, "tasks home", "t1", like)).toEqual({ text: "second", notes: "" });
    held.landed("t1", { text: "second", notes: "" });
    expect(held.has("t1")).toBe(false);
    expect(stashedDraft(ME, "tasks home", "t1", like)).toBeUndefined();
  });

  it("a save landing leaves newer typing another tab stashed", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.hold("t1", { text: "a", notes: "" });
    // Another tab, same account and task.
    new HeldDrafts<Draft>("tasks home", ME).hold("t1", { text: "b", notes: "" });
    held.landed("t1", { text: "a", notes: "" });
    expect(held.has("t1")).toBe(false);
    expect(stashedDraft(ME, "tasks home", "t1", like)).toEqual({ text: "b", notes: "" });
  });

  it("lets go of a draft typed back to the text as saved", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.typed("t1", { text: "b", notes: "" }, false, false);
    held.typed("t1", { text: "a", notes: "" }, true, false);
    expect(held.has("t1")).toBe(false);
    expect(stashedDraft(ME, "tasks home", "t1", like)).toBeUndefined();
    // Nothing held here, so an older stash stays for the record's next open.
    stashDraft(ME, "tasks home", "t2", { text: "c", notes: "" });
    held.typed("t2", { text: "a", notes: "" }, true, false);
    expect(stashedDraft(ME, "tasks home", "t2", like)).toEqual({ text: "c", notes: "" });
  });

  it("typed back to a save still going, holds that save's text until it lands", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.typed("t1", { text: "b", notes: "" }, false, false);
    // A save of b starts; c is typed, then b again.
    held.typed("t1", { text: "c", notes: "" }, false, true);
    held.typed("t1", { text: "b", notes: "" }, true, true);
    expect(held.entries()).toEqual([["t1", { text: "b", notes: "" }]]);
    held.landed("t1", { text: "b", notes: "" });
    expect(held.has("t1")).toBe(false);
  });

  it("a save landing with a later one queued keeps typing that matches it", () => {
    const held = new HeldDrafts<string>("journal", ME);
    // A save of A starts; B is typed and its save queued; A is typed again.
    held.typed("d", "A", false, false);
    held.typed("d", "B", false, true);
    held.typed("d", "A", false, true);
    // The save of A lands while the save of B is still to come.
    held.landed("d", "A", true);
    expect(held.entries()).toEqual([["d", "A"]]);
    expect(stashedDraft(ME, "journal", "d", "")).toBe("A");
    // B lands last. A is still the draft for the close to write.
    held.landed("d", "B");
    expect(held.entries()).toEqual([["d", "A"]]);
    held.landed("d", "A");
    expect(held.has("d")).toBe(false);
  });

  it("an explicit discard lets go of every editor's drafts for the account", () => {
    const journal = new HeldDrafts<string>("journal", ME);
    const notes = new HeldDrafts<Draft>("tasks home", ME);
    const theirs = new HeldDrafts<string>("journal", OTHER);
    journal.hold("d", "discarded");
    notes.hold("t1", { text: "discarded", notes: "" });
    theirs.hold("d", "kept");
    discardPageDrafts(ME);
    // Unmount writes find nothing, and nothing new is held.
    expect(journal.entries()).toEqual([]);
    expect(notes.has("t1")).toBe(false);
    journal.typed("d", "discarded", false, false);
    expect(journal.entries()).toEqual([]);
    expect(stashedDraft(ME, "journal", "d", "")).toBeUndefined();
    expect(stashedDraft(ME, "tasks home", "t1", like)).toBeUndefined();
    expect(theirs.entries()).toEqual([["d", "kept"]]);
    // A window opened after the discard holds as usual.
    const next = new HeldDrafts<string>("journal", ME);
    next.hold("d", "new");
    expect(next.entries()).toEqual([["d", "new"]]);
  });

  it("counts discards per account, for an editor that keeps its own drafts", () => {
    const mine = discardCount(ME);
    const theirs = discardCount(OTHER);
    discardPageDrafts(ME);
    expect(discardCount(ME)).toBe(mine + 1);
    expect(discardCount(OTHER)).toBe(theirs);
  });

  it("keeps a draft per record across switching between them", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.hold("t1", { text: "a", notes: "" });
    held.hold("t2", { text: "b", notes: "" });
    expect(held.kept("t1", like)).toEqual({ text: "a", notes: "" });
    expect(held.entries().map(([id]) => id)).toEqual(["t1", "t2"]);
  });

  it("brings back a stashed draft for the same account only", () => {
    new HeldDrafts<Draft>("tasks home", ME).hold("t1", { text: "unsaved", notes: "" });
    // The window closed without its guard. A new one opens the task.
    const again = new HeldDrafts<Draft>("tasks home", ME);
    expect(again.kept("t1", like)).toEqual({ text: "unsaved", notes: "" });
    expect(again.entries()).toHaveLength(1);
    expect(new HeldDrafts<Draft>("tasks home", OTHER).kept("t1", like)).toBeUndefined();
  });

  it("a shelved draft leaves the window but stays stashed until it lands", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.hold("t1", { text: "a", notes: "" });
    held.shelve("t1");
    expect(held.entries()).toHaveLength(0);
    expect(stashedDraft(ME, "tasks home", "t1", like)).toEqual({ text: "a", notes: "" });
    held.landed("t1", { text: "a", notes: "" });
    expect(stashedDraft(ME, "tasks home", "t1", like)).toBeUndefined();
  });

  it("drop discards from the window and the stash", () => {
    const held = new HeldDrafts<string>("journal", ME);
    held.hold("2026-11-17", "text");
    held.drop("2026-11-17");
    expect(held.has("2026-11-17")).toBe(false);
    expect(stashedDraft(ME, "journal", "2026-11-17", "")).toBeUndefined();
  });

  it("with no account, holds in the window only", () => {
    const held = new HeldDrafts<string>("journal", null);
    held.hold("2026-11-17", "text");
    expect(held.has("2026-11-17")).toBe(true);
    expect(localStorage.length).toBe(0);
  });
});

describe("HeldDrafts and a record changed since", () => {
  it("does not bring a stash back over a record that changed after it was typed", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.typed("t1", { text: "mine", notes: "" }, false, false, undefined, { text: "v1", notes: "" });
    // New page load. Another device saved v2 in the meantime.
    const later = new HeldDrafts<Draft>("tasks home", ME);
    expect(later.kept("t1", { text: "v2", notes: "" })).toBeUndefined();
    expect(stashedDraft(ME, "tasks home", "t1", like)).toBeUndefined();
  });

  it("brings it back while the record is still what it was typed over", () => {
    new HeldDrafts<Draft>("tasks home", ME).typed("t1", { text: "mine", notes: "" }, false, false, undefined, {
      text: "v1",
      notes: "",
    });
    expect(new HeldDrafts<Draft>("tasks home", ME).kept("t1", { text: "v1", notes: "" })).toEqual({
      text: "mine",
      notes: "",
    });
  });

  it("counts typing after a save as over what that save wrote, once the editor says so", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.typed("t1", { text: "a", notes: "" }, false, false, undefined, { text: "v1", notes: "" });
    held.typed("t1", { text: "ab", notes: "" }, false, true, undefined, { text: "v1", notes: "" });
    held.landed("t1", { text: "a", notes: "" });
    // The saved record, normalized and read back by the editor, is the new base.
    held.typed("t1", { text: "ab", notes: "" }, false, false, undefined, { text: "A", notes: "" });
    expect(new HeldDrafts<Draft>("tasks home", ME).kept("t1", { text: "A", notes: "" })).toEqual({ text: "ab", notes: "" });
    expect(new HeldDrafts<Draft>("tasks home", ME).kept("t1", { text: "B", notes: "" })).toBeUndefined();
  });
});

describe("HeldDrafts and a record that changes under held typing", () => {
  it("keeps the base the typing started over, so the stash does not come back over that change", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.typed("t1", { text: "mine", notes: "old" }, false, false, undefined, { text: "v1", notes: "old" });
    // Another device changed notes. The window's record copy updates, the draft does not.
    held.typed("t1", { text: "mine2", notes: "old" }, false, false, undefined, { text: "v1", notes: "new" });
    expect(new HeldDrafts<Draft>("tasks home", ME).kept("t1", { text: "v1", notes: "new" })).toBeUndefined();
  });

  it("writes nothing to the stash when a save lands under newer typing", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.typed("t1", { text: "a", notes: "" }, false, false, undefined, { text: "v1", notes: "" });
    held.typed("t1", { text: "ab", notes: "" }, false, true, undefined, { text: "v1", notes: "" });
    // Another tab stashed newer typing for the same task meanwhile.
    stashDraft(ME, "tasks home", "t1", { text: "abc", notes: "" }, JSON.stringify({ text: "v1", notes: "" }));
    held.landed("t1", { text: "a", notes: "" });
    expect(stashedDraft(ME, "tasks home", "t1", like)).toEqual({ text: "abc", notes: "" });
  });
});

describe("a save landing under newer typing, with the record no longer selected", () => {
  it("keeps the stash restorable against the record as saved", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    held.typed("t1", { text: "AB", notes: "" }, false, false, undefined, { text: "A", notes: "" });
    held.typed("t1", { text: "ABC", notes: "" }, false, true, undefined, { text: "A", notes: "" });
    held.landed("t1", { text: "AB", notes: "" });
    // No later typed() for t1, since another record is selected.
    expect(new HeldDrafts<Draft>("tasks home", ME).kept("t1", { text: "AB", notes: "" })).toEqual({
      text: "ABC",
      notes: "",
    });
  });
});

describe("stashDraft with storage full", () => {
  it("removes the older stash instead of leaving it to come back later", () => {
    stashDraft(ME, "notes", "n1", { text: "old" });
    const full = fakeStorage();
    full.setItem(heldKey(ME, "notes", "n1"), localStorage.getItem(heldKey(ME, "notes", "n1"))!);
    full.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    vi.stubGlobal("localStorage", full);
    stashDraft(ME, "notes", "n1", { text: "newer" });
    expect(localStorage.getItem(heldKey(ME, "notes", "n1"))).toBeNull();
  });
});

describe("HeldDrafts with a base", () => {
  it("brings back a stashed draft with the text it was typed over", () => {
    new HeldDrafts<string>("journal", ME, true).typed("2026-11-17", "Morning. Ran.", false, false, "Morning.");
    const reopened = new HeldDrafts<string>("journal", ME, true);
    expect(reopened.kept("2026-11-17", "Morning. Phone.")).toBe("Morning. Ran.");
    expect(reopened.base("2026-11-17")).toBe("Morning.");
  });

  it("drops a stash without a base", () => {
    stashDraft(ME, "journal", "2026-11-17", "no base");
    expect(new HeldDrafts<string>("journal", ME, true).kept("2026-11-17", "")).toBeUndefined();
    expect(fitStash({ value: "a", base: 1 }, "", true)).toBeUndefined();
    expect(fitStash({ value: "a" }, "", false)).toEqual({ value: "a" });
    expect(fitStash({ value: "a", base: "b" }, "", true)).toEqual({ value: "a", base: "b" });
  });

  it("moves the base to what a save left when typing is held past it", () => {
    const held = new HeldDrafts<string>("journal", ME, true);
    held.typed("d", "A B", false, false, "A");
    held.landed("d", "A");
    held.rebase("d", "A");
    expect(new HeldDrafts<string>("journal", ME, true).kept("d", "")).toBe("A B");
    expect(held.base("d")).toBe("A");
    held.landed("d", "A B");
    expect(held.base("d")).toBeUndefined();
    held.rebase("d", "A B");
    expect(held.has("d")).toBe(false);
  });
});

describe("recoverable editor conflicts", () => {
  it("keeps the draft and its original base when reopened over somebody else's changes", () => {
    const original = { text: "original", notes: "" };
    const mine = { ...original, text: "my edit" };
    stashDraft(ME, "tasks home", "task", mine, JSON.stringify(original));
    const held = new HeldDrafts<Draft>("tasks home", ME);
    expect(held.kept("task", { ...original, notes: "new detail" }, { keepOnConflict: true })).toEqual(mine);
    expect(held.base("task")).toBe(JSON.stringify(original));
  });

  it("advances remaining typing to the acknowledged version across queued saves and reloads", () => {
    const held = new HeldDrafts<Draft>("tasks home", ME);
    const first = { text: "one", notes: "" };
    const second = { text: "two", notes: "" };
    held.hold("task", second, JSON.stringify(like));
    held.landed("task", first, true, JSON.stringify(first));
    expect(held.base("task")).toBe(JSON.stringify(first));
    expect(new HeldDrafts<Draft>("tasks home", ME).kept("task", first)).toEqual(second);
    held.landed("task", second, false, JSON.stringify(second));
    expect(held.has("task")).toBe(false);
  });
});
