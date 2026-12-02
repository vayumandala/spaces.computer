import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/lexicon/registry", () => ({
  loadSpacesRegistry: vi.fn(async () => {
    throw new Error("lexicon.store unreachable");
  }),
}));

import { GET } from "./route";

describe("/api/registry", () => {
  it("answers the empty registry as JSON, uncached, when the registry cannot be loaded", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(await res.text())).toEqual({ ok: false, spaceTypes: [], collections: {} });
  });
});
