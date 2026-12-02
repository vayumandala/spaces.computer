import { afterEach, describe, expect, it, vi } from "vitest";
import { searchSpaceAccounts } from "./directory";

afterEach(() => {
  vi.unstubAllGlobals();
});

function answer(results: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } })),
  );
}

describe("searchSpaceAccounts", () => {
  it("lists each account once, however often the directory repeats it", async () => {
    answer([
      { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", handle: "a.test", displayName: "Account A" },
      { did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", handle: "b.test" },
      { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", handle: "a.test", displayName: "Account A" },
      { did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", handle: "b.test" },
      { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", handle: "a.test" },
    ]);
    const out = await searchSpaceAccounts("a");
    expect(out.map((a) => a.did)).toEqual([
      "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
      "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
    ]);
    expect(out[0].displayName).toBe("Account A");
  });

  it("does not let repeats or malformed rows use up the limit", async () => {
    answer([
      { did: "did:plc:a", handle: "a.test" },
      { did: "did:plc:a", handle: "a.test" },
      { handle: "no-did.test" },
      { did: "did:plc:b", handle: "b.test" },
      { did: "did:plc:c", handle: "c.test" },
    ]);
    const out = await searchSpaceAccounts("x", { limit: 3 });
    expect(out.map((a) => a.did)).toEqual(["did:plc:a", "did:plc:b", "did:plc:c"]);
  });
});

describe("searchSpaceAccounts without a directory", () => {
  it("returns nothing and asks nobody when the URL is empty", async () => {
    vi.resetModules();
    vi.doMock("@/lib/site", () => ({ SPACES_DIRECTORY_URL: "" }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { searchSpaceAccounts: search } = await import("./directory");
    await expect(search("a")).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.doUnmock("@/lib/site");
  });
});
