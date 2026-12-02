import { describe, expect, it } from "vitest";
import { readNewestRecords } from "./client";

const SPACE = "at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/computer.spaces.chat/3lchat0000000";
const REPO = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const MSG = "computer.spaces.message";

const row = (rkey: string, collection = MSG) => ({ collection, rkey, cid: "bafyreib", value: { text: rkey } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake host that serves listRecords from `pages` (by cursor) and the oplog from `ops`. */
function host(pages: Record<string, unknown>, ops: unknown[] = []) {
  const calls: URL[] = [];
  const fetch = async (input: string) => {
    const url = new URL(input);
    calls.push(url);
    if (url.pathname.endsWith("listRecords")) {
      const page = pages[url.searchParams.get("cursor") ?? ""];
      if (page === undefined) return json({ error: "MethodNotImplemented" }, 501);
      return json(page);
    }
    if (url.pathname.endsWith("listRepoOps")) return json({ ops: url.searchParams.get("cursor") ? [] : ops });
    return json({ error: "NotFound" }, 404);
  };
  return { fetch, calls };
}

const params = { space: SPACE, repo: REPO, collection: MSG, limit: 3 };

describe("readNewestRecords", () => {
  it("reads one page newest first, asking for the collection, and hands on the cursor", async () => {
    const { fetch, calls } = host({ "": { records: [row("3c"), row("3b"), row("3a")], cursor: "c1" } });
    const out = await readNewestRecords(fetch, "https://pds.example", params);
    expect(out.records.map((r) => r.rkey)).toEqual(["3c", "3b", "3a"]);
    expect(out.cursor).toBe("c1");
    expect(out.whole).toBeUndefined();
    expect(calls[0].searchParams.get("collection")).toBe(MSG);
    expect(calls[0].searchParams.get("limit")).toBe("3");
  });

  it("ends at a page with no cursor, or an empty one", async () => {
    const { fetch } = host({ "": { records: [row("3a")] }, c1: { records: [], cursor: "c2" } });
    expect((await readNewestRecords(fetch, "https://pds.example", params)).cursor).toBeNull();
    expect((await readNewestRecords(fetch, "https://pds.example", { ...params, cursor: "c1" })).cursor).toBeNull();
  });

  it("reads the whole collection from a host that lists oldest first", async () => {
    const { fetch } = host(
      { "": { records: [row("3a"), row("3b")], cursor: "c1" } },
      [
        { rev: "3r1", collection: MSG, rkey: "3a", cid: "bafyreib", value: { text: "a" } },
        { rev: "3r2", collection: MSG, rkey: "3b", cid: "bafyreib", value: { text: "b" } },
      ],
    );
    const out = await readNewestRecords(fetch, "https://pds.example", params);
    expect(out.whole).toBe(true);
    expect(out.cursor).toBeNull();
    expect(out.records.map((r) => r.rkey)).toEqual(["3b", "3a"]);
  });

  it("reads the whole collection when a page does not go on below the one before", async () => {
    const { fetch } = host({ c1: { records: [row("3d")], cursor: "c2" }, "": { records: [row("3d"), row("3a")] } });
    const out = await readNewestRecords(fetch, "https://pds.example", { ...params, cursor: "c1", before: "3b" });
    expect(out.whole).toBe(true);
    expect(out.records.map((r) => r.rkey)).toEqual(["3d", "3a"]);
  });

  it("reads the whole collection from a host that does not filter by it", async () => {
    const { fetch } = host({ "": { records: [row("3c"), row("3b", "computer.spaces.about")] } });
    const out = await readNewestRecords(fetch, "https://pds.example", params);
    expect(out.whole).toBe(true);
    expect(out.records.map((r) => r.rkey)).toEqual(["3c"]);
  });

  it("falls back to the oplog when listRecords is not served", async () => {
    const { fetch } = host({}, [{ rev: "3r1", collection: MSG, rkey: "3a", cid: "bafyreib", value: { text: "a" } }]);
    const out = await readNewestRecords(fetch, "https://pds.example", params);
    expect(out).toMatchObject({ whole: true, cursor: null });
    expect(out.records.map((r) => r.rkey)).toEqual(["3a"]);
  });

  it("is empty for a writer with no repo", async () => {
    const fetch = async () => json({ error: "RepoNotFound" }, 400);
    expect(await readNewestRecords(fetch, "https://pds.example", params)).toEqual({ records: [], cursor: null, absent: true });
  });

  it("surfaces a refusal", async () => {
    const fetch = async () => json({ error: "NotAuthorized" }, 403);
    await expect(readNewestRecords(fetch, "https://pds.example", params)).rejects.toBeTruthy();
  });

  it("asks for no more than 100", async () => {
    const { fetch, calls } = host({ "": { records: [] } });
    await readNewestRecords(fetch, "https://pds.example", { ...params, limit: 5000 });
    expect(calls[0].searchParams.get("limit")).toBe("100");
  });
});

describe("readNewestRecords, a host that sends more than asked", () => {
  it("reads the whole collection instead of following its pages", async () => {
    const { fetch } = host({ "": { records: [row("3d"), row("3c"), row("3b"), row("3a")], cursor: "c1" }, c1: { records: [] } });
    const out = await readNewestRecords(fetch, "https://pds.example", params);
    expect(out.whole).toBe(true);
    expect(out.records.map((r) => r.rkey)).toEqual(["3d", "3c", "3b", "3a"]);
  });
});
