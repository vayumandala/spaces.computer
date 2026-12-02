import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultViewFor, LIST_BELOW, readStoredView, writeStoredView } from "./view-mode";

/** Minimal Storage stub. The node env has no localStorage. */
function fakeStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    map,
  };
}

describe("defaultViewFor", () => {
  it("lists a narrow window and tiles a wide one", () => {
    expect(defaultViewFor(320)).toBe("list");
    expect(defaultViewFor(LIST_BELOW - 1)).toBe("list");
    expect(defaultViewFor(LIST_BELOW)).toBe("icons");
    expect(defaultViewFor(1200)).toBe("icons");
  });
});

describe("stored view", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", fakeStorage());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is null until a choice is written", () => {
    expect(readStoredView("space")).toBeNull();
    expect(readStoredView("drive")).toBeNull();
  });

  it("round-trips per window kind under its own key", () => {
    writeStoredView("space", "list");
    expect(readStoredView("space")).toBe("list");
    expect(readStoredView("drive")).toBeNull();
    writeStoredView("drive", "icons");
    expect(readStoredView("drive")).toBe("icons");
    expect(localStorage.getItem("os-view:space")).toBe("list");
    expect(localStorage.getItem("os-view:drive")).toBe("icons");
  });

  it("overwrites an earlier choice", () => {
    writeStoredView("space", "list");
    writeStoredView("space", "icons");
    expect(readStoredView("space")).toBe("icons");
  });

  it("ignores a value that is not a view mode", () => {
    vi.stubGlobal("localStorage", fakeStorage({ "os-view:space": "grid" }));
    expect(readStoredView("space")).toBeNull();
  });

  it("survives storage that throws or is missing", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(readStoredView("space")).toBeNull();
    expect(() => writeStoredView("space", "list")).not.toThrow();

    vi.stubGlobal("localStorage", undefined);
    expect(readStoredView("drive")).toBeNull();
    expect(() => writeStoredView("drive", "icons")).not.toThrow();
  });
});
