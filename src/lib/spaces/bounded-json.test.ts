import { describe, expect, it, vi } from "vitest";
import { readJsonBounded, readTextBounded, throwXrpcError } from "./errors";
import { MAX_REPO_ITEMS, readRepoRecords, REPO_READ_TIMEOUT_MS } from "./client";
import { verifyMacResponse } from "./mac";
import { RECORD_MAC_PROFILE, type Encapsulation } from "@atproto/space";

/** A body that sends `chunks` chunks of `size` bytes and records whether it was cancelled. */
function streamOf(chunks: number, size: number, headers: Record<string, string> = {}) {
  let sent = 0;
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ >= chunks) return controller.close();
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { res: new Response(body, { headers }), state };
}

describe("readTextBounded", () => {
  it("reads a body under the budget", async () => {
    const res = new Response(JSON.stringify({ a: 1 }));
    expect(await readJsonBounded(res, 100)).toEqual({ a: 1 });
  });

  it("stops a chunked body without Content-Length once it is over", async () => {
    const { res, state } = streamOf(1000, 1024);
    await expect(readTextBounded(res, 10 * 1024)).rejects.toMatchObject({ status: 413, error: "ResponseTooLarge" });
    expect(state.cancelled).toBe(true);
  });

  it("stops a body larger than the Content-Length it declared", async () => {
    const { res, state } = streamOf(1000, 1024, { "content-length": "10" });
    await expect(readTextBounded(res, 10 * 1024)).rejects.toMatchObject({ error: "ResponseTooLarge" });
    expect(state.cancelled).toBe(true);
  });

  it("refuses at once when Content-Length is over the budget", async () => {
    const { res, state } = streamOf(1, 10, { "content-length": "999999" });
    await expect(readTextBounded(res, 1024)).rejects.toMatchObject({ error: "ResponseTooLarge" });
    expect(state.cancelled).toBe(true);
  });

  it("reports the bytes read", async () => {
    const seen = vi.fn();
    await readTextBounded(new Response("12345"), 100, seen);
    expect(seen).toHaveBeenCalledWith(5);
  });
});

describe("throwXrpcError", () => {
  it("falls back to defaults for an oversized error body", async () => {
    const { res } = streamOf(100, 8 * 1024, { "content-type": "application/json" });
    const bad = new Response(res.body, { status: 403 });
    await expect(throwXrpcError(bad)).rejects.toMatchObject({ status: 403, error: "InvalidRequest" });
  });
});

describe("verifyMacResponse", () => {
  it("refuses an oversized reply before parsing it", async () => {
    const { res, state } = streamOf(100, 1024 * 1024);
    const url = new URL("https://pds.example/xrpc/com.atproto.space.getRecord?space=s&repo=did:plc:a&collection=c&rkey=r");
    await expect(
      verifyMacResponse(res, url, RECORD_MAC_PROFILE, {} as Encapsulation),
    ).rejects.toMatchObject({ error: "ResponseTooLarge" });
    expect(state.cancelled).toBe(true);
  });
});

describe("readRepoRecords bounds", () => {
  const params = { space: "at:space/did:plc:a/t/k", repo: "did:plc:b" };

  it("makes an oversized page a failure instead of falling back", async () => {
    const { res } = streamOf(100, 1024 * 1024);
    const fetchImpl = vi.fn().mockResolvedValue(res);
    await expect(readRepoRecords(fetchImpl, "https://pds.example", params)).rejects.toMatchObject({
      error: "ResponseTooLarge",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses a page with more records than a page may carry", async () => {
    const records = Array.from({ length: 1001 }, (_, i) => ({ collection: "c", rkey: String(i), value: {} }));
    const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ records })));
    await expect(readRepoRecords(fetchImpl, "https://pds.example", params)).rejects.toMatchObject({ error: "RepoTooLong" });
  });

  it("refuses a repo whose pages add up past the total", async () => {
    let n = 0;
    const fetchImpl = vi.fn().mockImplementation(async () => {
      const records = Array.from({ length: 100 }, (_, i) => ({ collection: "c", rkey: `${n}-${i}`, value: {} }));
      n++;
      return new Response(JSON.stringify({ records, cursor: `c${n}` }));
    });
    await expect(readRepoRecords(fetchImpl, "https://pds.example", params)).rejects.toMatchObject({ error: "RepoTooLong" });
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(MAX_REPO_ITEMS / 100 + 1);
  });

  it("treats a present non-list records as the host's error, not an empty repo", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ records: {} })));
    await expect(readRepoRecords(fetchImpl, "https://pds.example", params)).rejects.toMatchObject({ error: "MalformedResponse" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses a non-list ops before replaying it", async () => {
    const fetchImpl = vi.fn().mockImplementation(async (url: string) =>
      url.includes("listRecords")
        ? new Response(JSON.stringify({ error: "MethodNotImplemented" }), { status: 501 })
        : new Response(JSON.stringify({ ops: "x".repeat(100_000) })),
    );
    await expect(readRepoRecords(fetchImpl, "https://pds.example", params)).rejects.toMatchObject({ error: "MalformedResponse" });
  });

  it("still reads a normal repo", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ records: [{ collection: "computer.spaces.note", rkey: "r", cid: "x", value: { a: 1 }, rev: "1" }] })),
    );
    const out = await readRepoRecords(fetchImpl, "https://pds.example", params);
    expect(out.records).toHaveLength(1);
  });

  it("leaves out a row that is not a record, and keeps the rest", async () => {
    const good = { collection: "computer.spaces.note", rkey: "3abc", cid: "x", value: { a: 1 }, rev: "3abcdefghijkl" };
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ records: [
        good,
        { ...good, rkey: { not: "a key" } },
        { ...good, rkey: "..", },
        { ...good, collection: 7 },
        { ...good, collection: "not an nsid" },
        { ...good, rkey: "other", cid: { $link: "x" } },
        { ...good, rkey: "norev", rev: { x: 1 } },
        null,
      ] })),
    );
    const out = await readRepoRecords(fetchImpl, "https://pds.example", params);
    expect(out.records.map((r) => [r.rkey, r.rev])).toEqual([["3abc", "3abcdefghijkl"], ["norev", ""]]);
  });

  it("drops malformed ops when replaying the oplog", async () => {
    const op = { collection: "computer.spaces.note", rkey: "a", cid: "x", value: { a: 1 }, rev: "3abcdefghijkl" };
    const fetchImpl = vi.fn().mockImplementation(async (url: string) =>
      url.includes("listRecords")
        ? new Response(JSON.stringify({ error: "MethodNotImplemented" }), { status: 501 })
        : new Response(JSON.stringify({ ops: [
            op,
            { ...op, rkey: "d" },
            { ...op, rkey: ["b"] },
            { ...op, rkey: "c", collection: null },
            // A malformed update to a record that stands takes it down, not leaves it as it was.
            { ...op, rkey: "d", cid: 7 },
          ] })),
    );
    const out = await readRepoRecords(fetchImpl, "https://pds.example", params);
    expect(out.records.map((r) => r.rkey)).toEqual(["a"]);
  });

  it("gives up on a repo whose host takes too long overall, though each page comes in time", async () => {
    // The whole read's deadline, run out by hand on the third page.
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === REPO_READ_TIMEOUT_MS ? deadline.signal : timeout(ms)));
    try {
      let page = 0;
      const fetchImpl = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        if (++page === 3) deadline.abort(new DOMException("timed out", "TimeoutError"));
        init?.signal?.throwIfAborted();
        return new Response(JSON.stringify({ records: [], cursor: `c${page}` }));
      });
      await expect(readRepoRecords(fetchImpl, "https://pds.example", params)).rejects.toMatchObject({ name: "TimeoutError" });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });
});
