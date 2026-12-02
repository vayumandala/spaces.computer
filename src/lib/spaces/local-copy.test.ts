import { describe, expect, it } from "vitest";
import { recordJson } from "./client";
import { savedOver, shownCopy, stillAhead, versionLabel, type LocalCopy } from "./local-copy";

/** A record as a window holds it. `at` is the edit time its writer stamped. */
interface Rec {
  cid?: string;
  text: string;
  at: string;
}
const label = (r: Rec) => versionLabel(r.cid, () => JSON.stringify({ text: r.text, at: r.at }));
const rec = (cid: string, text: string, at = "2026-11-28T10:00:00.000Z"): Rec => ({ cid, text, at });

describe("a window's copy of a record it saved", () => {
  it("is shown while the list still has the version it replaced", () => {
    const listed = rec("c0", "Lunch");
    const mine = savedOver(rec("c1", "Lunch with Pixel"), listed, undefined, label);
    expect(shownCopy(listed, mine, label).text).toBe("Lunch with Pixel");
  });

  it("gives way once the list has the saved version", () => {
    const mine = savedOver(rec("c1", "Lunch with Pixel"), rec("c0", "Lunch"), undefined, label);
    const caughtUp = rec("c1", "Lunch with Pixel");
    expect(shownCopy(caughtUp, mine, label)).toBe(caughtUp);
  });

  it("gives way to a version written somewhere else", () => {
    const mine = savedOver(rec("c1", "Lunch with Pixel"), rec("c0", "Lunch"), undefined, label);
    const theirs = rec("c2", "Team lunch");
    expect(shownCopy(theirs, mine, label)).toBe(theirs);
  });

  it("does not depend on edit times", () => {
    // The older version was stamped by a clock an hour ahead.
    const old = rec("c0", "Lunch", "2026-11-28T11:00:00.000Z");
    const mine = savedOver(rec("c1", "Lunch with Pixel", "2026-11-28T10:00:00.000Z"), old, undefined, label);
    expect(shownCopy(old, mine, label).text).toBe("Lunch with Pixel");
    // A later edit from a device an hour behind.
    const theirs = rec("c2", "Team lunch", "2026-11-28T09:00:00.000Z");
    expect(shownCopy(theirs, mine, label)).toBe(theirs);
  });

  it("stays ahead of everything an earlier save replaced", () => {
    const first = savedOver(rec("c1", "one"), rec("c0", "zero"), undefined, label);
    const second = savedOver(rec("c2", "two"), first.copy, first, label);
    expect(shownCopy(rec("c0", "zero"), second, label).text).toBe("two");
    expect(shownCopy(rec("c1", "one"), second, label).text).toBe("two");
    const theirs = rec("c3", "three");
    expect(shownCopy(theirs, second, label)).toBe(theirs);
  });

  it("starts over when the base is not this window's earlier save", () => {
    const first = savedOver(rec("c1", "one"), rec("c0", "zero"), undefined, label);
    // The pane followed a version from somewhere else, then saved over it.
    const second = savedOver(rec("c3", "three"), rec("c2", "two"), first, label);
    const stale = rec("c0", "zero");
    expect(shownCopy(stale, second, label)).toBe(stale);
    expect(shownCopy(rec("c2", "two"), second, label).text).toBe("three");
  });

  it("compares stored values for a host that sends no CIDs", () => {
    const plain = (text: string): Rec => ({ text, at: "2026-11-28T10:00:00.000Z" });
    const mine = savedOver(plain("Lunch with Pixel"), plain("Lunch"), undefined, label);
    expect(shownCopy(plain("Lunch"), mine, label).text).toBe("Lunch with Pixel");
    const theirs = plain("Team lunch");
    expect(shownCopy(theirs, mine, label)).toBe(theirs);
  });

  it("stays ahead of its own earlier save whose reply was lost", () => {
    // "one" landed, but its reply was lost, so the editor's base is still c0.
    const base = rec("c0", "zero");
    const unanswered = rec("c1", "one");
    // The next save replaced c1 on the host, and reports that.
    const mine = savedOver(rec("c2", "one two"), base, undefined, label, { cid: "c1", value: {} });
    expect(shownCopy(unanswered, mine, label).text).toBe("one two");
    expect(shownCopy(base, mine, label).text).toBe("one two");
    const theirs = rec("c3", "three");
    expect(shownCopy(theirs, mine, label)).toBe(theirs);
  });

  it("labels the replaced version by its value for a host that sends no CIDs", () => {
    // Labels as the windows make them: the stored value as canonical JSON.
    const byValue = (r: Rec) => versionLabel(undefined, () => recordJson({ text: r.text, at: r.at }));
    const plain = (text: string): Rec => ({ text, at: "2026-11-28T10:00:00.000Z" });
    const mine = savedOver(plain("one two"), plain("zero"), undefined, byValue, {
      value: { at: "2026-11-28T10:00:00.000Z", text: "one" },
    });
    expect(shownCopy(plain("one"), mine, byValue).text).toBe("one two");
  });

  it("does not list the same version twice", () => {
    const mine = savedOver(rec("c1", "one"), rec("c0", "zero"), undefined, label, { cid: "c0", value: {} });
    expect(mine.behind).toEqual(["cid:c0"]);
  });

  it("shows the list when a version can't be labelled", () => {
    const none = () => undefined;
    const mine = savedOver(rec("c1", "mine"), rec("c0", "old"), undefined, none);
    const listed = rec("c0", "old");
    expect(mine.behind).toEqual([]);
    expect(shownCopy(listed, mine, none)).toBe(listed);
  });

  it("remembers a bounded number of replaced versions", () => {
    let held: LocalCopy<Rec> | undefined;
    let base = rec("c0", "0");
    for (let i = 1; i <= 100; i++) {
      const next = rec(`c${i}`, String(i));
      held = savedOver(next, base, held, label);
      base = next;
    }
    expect(held!.behind.length).toBe(32);
    // The most recent versions are the ones kept.
    expect(shownCopy(rec("c99", "99"), held, label).text).toBe("100");
    const longAgo = rec("c1", "1");
    expect(shownCopy(longAgo, held, label)).toBe(longAgo);
  });
});

describe("stillAhead", () => {
  const held = (): Record<string, LocalCopy<Rec>> => ({
    a: savedOver(rec("a1", "a mine"), rec("a0", "a"), undefined, label),
    b: savedOver(rec("b1", "b mine"), rec("b0", "b"), undefined, label),
    c: savedOver(rec("c1", "c mine"), rec("c0", "c"), undefined, label),
  });

  it("drops copies the list has caught up with or passed, and keeps the rest", () => {
    const copies = held();
    const listed = new Map<string, Rec>([
      ["a", rec("a0", "a")],
      ["b", rec("b1", "b mine")],
      ["c", rec("c9", "c theirs")],
    ]);
    expect(Object.keys(stillAhead(copies, listed, label))).toEqual(["a"]);
  });

  it("keeps a copy for a record the list does not have yet", () => {
    const copies = held();
    expect(stillAhead(copies, new Map(), label)).toBe(copies);
  });

  it("returns the same object when nothing changed", () => {
    const copies = held();
    const listed = new Map<string, Rec>([["a", rec("a0", "a")]]);
    expect(stillAhead(copies, listed, label)).toBe(copies);
  });
});

describe("versionLabel", () => {
  it("uses the CID when there is one, and does not read the value", () => {
    expect(versionLabel("c1", () => { throw new Error("not needed"); })).toBe("cid:c1");
  });

  it("uses the stored value without a CID", () => {
    expect(versionLabel(null, () => "{}")).toBe("value:{}");
    expect(versionLabel(undefined, () => undefined)).toBeUndefined();
  });
});
