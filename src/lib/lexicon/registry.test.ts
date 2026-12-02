import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("loadLexiconDoc", () => {
  it("keeps valid schemas available among incomplete entries", async () => {
    const doc = { id: "a.b.c", defs: { main: { type: "space" } } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([null, {}, doc])));
    const { loadLexiconDoc, loadSpacesRegistry } = await import("./registry");
    expect((await loadSpacesRegistry()).spaceTypes.map((s) => s.nsid)).toEqual(["a.b.c"]);
    await expect(loadLexiconDoc("a.b.c")).resolves.toEqual(doc);
  });

  it("retries an incomplete response instead of caching an empty registry", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ schemas: [{ id: "a.b.c" }] })));
    const { loadLexiconDoc } = await import("./registry");
    await expect(loadLexiconDoc("a.b.c")).rejects.toThrow("no schema list");
    await expect(loadLexiconDoc("a.b.c")).resolves.toEqual({ id: "a.b.c" });
  });

  it("shares one failed fetch among everyone waiting, then fetches again", async () => {
    let calls = 0;
    let fail!: (e: Error) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        calls++;
        if (calls === 1) return new Promise((_, reject) => (fail = reject));
        return Promise.resolve(new Response(JSON.stringify({ schemas: [{ id: "a.b.c", defs: {} }] })));
      }),
    );
    const { loadLexiconDoc } = await import("./registry");
    const waiting = [1, 2, 3, 4].map(() => loadLexiconDoc("a.b.c"));
    fail(new Error("timed out"));
    const settled = await Promise.allSettled(waiting);
    expect(settled.every((s) => s.status === "rejected")).toBe(true);
    expect(calls).toBe(1);
    await expect(loadLexiconDoc("a.b.c")).resolves.toMatchObject({ id: "a.b.c" });
    expect(calls).toBe(2);
  });
});
