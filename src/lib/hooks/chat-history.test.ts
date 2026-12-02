import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/stores/auth", () => ({ useActiveSession: () => null }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn(async () => ({ pds: "https://pds.example" })) }));

import { clearChatCache, firstPageSize, historyView, readChatHistory, type WriterHistory } from "./use-chat-messages";
import type { SpaceCredential } from "@/lib/spaces/credential";
import type { RepoRef } from "@/lib/spaces/client";
import { dateToTid } from "@/lib/spaces/tid";
import { latestUnlisted, sentAt } from "@/lib/spaces/chat";

const ME = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const THEM = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const SPACE = `at:space/${ME}/computer.spaces.chat/3lchat0000000`;
const MSG = "computer.spaces.message";
// An hour apart, so each message's key and createdAt agree within the allowed skew.
const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 3600_000;

interface Msg {
  rkey: string;
  value: { text: string; createdAt: string };
}
const msg = (i: number): Msg => ({
  rkey: dateToTid(new Date(BASE + i * HOUR)),
  value: { text: `m${i}`, createdAt: new Date(BASE + i * HOUR).toISOString() },
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Mock hosts per writer, serving messages newest first by key and ops after a rev. */
function hosts(repos: Record<string, Msg[]>, ops: Record<string, unknown[]> = {}) {
  const calls: { method: string; repo: string; limit: number; since?: string }[] = [];
  const fetch = async (input: string) => {
    const url = new URL(input);
    const repo = url.searchParams.get("repo")!;
    const limit = Number(url.searchParams.get("limit"));
    if (url.pathname.endsWith("listRecords")) {
      calls.push({ method: "listRecords", repo, limit });
      const all = [...(repos[repo] ?? [])].sort((a, b) => (a.rkey < b.rkey ? 1 : -1));
      const cursor = url.searchParams.get("cursor");
      const from = cursor ? all.filter((m) => m.rkey < cursor) : all;
      const page = from.slice(0, limit);
      return json({
        records: page.map((m) => ({ collection: MSG, rkey: m.rkey, cid: "bafyreib", value: m.value })),
        cursor: page.length < limit ? undefined : page.at(-1)!.rkey,
      });
    }
    if (url.pathname.endsWith("listRepoOps")) {
      const since = url.searchParams.get("since") ?? undefined;
      calls.push({ method: "listRepoOps", repo, limit, since });
      return json({ ops: url.searchParams.get("cursor") ? [] : (ops[repo] ?? []) });
    }
    return json({ error: "NotFound" }, 404);
  };
  return { credential: { fetch } as unknown as SpaceCredential, calls };
}

const ref = (did: string, repoRev = "3rev000000000"): RepoRef => ({ did, repoRev, data: null, spaceRev: repoRev });
const texts = (out: { messages: { value?: unknown }[] }) => out.messages.map((m) => (m.value as { text: string }).text);
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k);

beforeEach(() => clearChatCache());

describe("readChatHistory", () => {
  // 600 messages. I sent the even ones and they sent the odd ones.
  const mine = range(0, 600).filter((i) => i % 2 === 0).map(msg);
  const theirs = range(0, 600).filter((i) => i % 2 === 1).map(msg);

  it("reads the newest stretch both writers have reached, with no gap, and says there is more", async () => {
    const { credential, calls } = hosts({ [ME]: mine, [THEM]: theirs });
    const out = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 200);
    expect(out.more).toBe(true);
    expect(out.messages.length).toBeGreaterThanOrEqual(200);
    const first = Number(texts(out)[0].slice(1));
    expect(texts(out)).toEqual(range(first, 600).map((i) => `m${i}`));
    // Only a small part of the history was requested.
    expect(calls.filter((c) => c.method === "listRecords").length).toBeLessThanOrEqual(4);
  });

  it("reads further back as more is asked for, and to the start for everything", async () => {
    const { credential } = hosts({ [ME]: mine, [THEM]: theirs });
    await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 200);
    const deeper = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 400);
    expect(deeper.messages.length).toBeGreaterThanOrEqual(400);
    const first = Number(texts(deeper)[0].slice(1));
    expect(texts(deeper)).toEqual(range(first, 600).map((i) => `m${i}`));
    const all = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], Number.MAX_SAFE_INTEGER);
    expect(all.more).toBe(false);
    expect(texts(all)).toEqual(range(0, 600).map((i) => `m${i}`));
  });

  it("waits for a writer who wrote long ago, so their old messages are not left out between", async () => {
    // They wrote 5 messages, all well before my 300.
    const early = range(0, 5).map(msg);
    const late = range(1000, 1300).map(msg);
    const { credential } = hosts({ [ME]: late, [THEM]: early });
    const out = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 200);
    // Their history is complete. Mine is read back to 200.
    expect(out.messages.length).toBeGreaterThanOrEqual(200);
    expect(texts(out).at(-1)).toBe("m1299");
    expect(out.more).toBe(true);
    const all = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], Number.MAX_SAFE_INTEGER);
    expect(texts(all).slice(0, 6)).toEqual(["m0", "m1", "m2", "m3", "m4", "m1000"]);
  });

  it("leaves no gap when a sender's clock was far off: their messages stand by their key's time", async () => {
    // All of theirs claim to be sent at the very start.
    const skewed = theirs.map((m) => ({ ...m, value: { ...m.value, createdAt: new Date(BASE).toISOString() } }));
    const { credential } = hosts({ [ME]: mine, [THEM]: skewed });
    const out = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 200);
    const first = Number(texts(out)[0].slice(1));
    expect(out.messages.length).toBeGreaterThanOrEqual(200);
    expect(texts(out)).toEqual(range(first, 600).map((i) => `m${i}`));
  });

  it("after the first read, takes only the ops since the writer's rev", async () => {
    const latest = msg(601);
    const { credential, calls } = hosts(
      { [ME]: mine, [THEM]: theirs },
      {
        [THEM]: [
          { rev: "3rev000000001", collection: MSG, rkey: latest.rkey, cid: "bafyreic", value: latest.value },
          { rev: "3rev000000002", collection: MSG, rkey: msg(599).rkey, cid: null },
        ],
      },
    );
    await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 200);
    calls.length = 0;
    const out = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 200);
    expect(calls.filter((c) => c.method === "listRecords")).toEqual([]);
    expect(calls.filter((c) => c.method === "listRepoOps").map((c) => c.since)).toEqual(["3rev000000000", "3rev000000000"]);
    expect(texts(out).slice(-3)).toEqual(["m597", "m598", "m601"]);
  });

  it("reads a small chat whole in one page each", async () => {
    const { credential, calls } = hosts({ [ME]: [msg(0), msg(2)], [THEM]: [msg(1)] });
    const out = await readChatHistory(ME, credential, SPACE, [ref(ME), ref(THEM)], 200);
    expect(out).toMatchObject({ more: false, failures: [] });
    expect(texts(out)).toEqual(["m0", "m1", "m2"]);
    expect(calls.length).toBe(2);
  });
});

describe("historyView", () => {
  const rec = (i: number) => ({ collection: MSG, rkey: msg(i).rkey, cid: null, rev: "", value: msg(i).value });
  const writer = (author: string, ids: number[], complete: boolean): WriterHistory => ({
    author,
    records: ids.map(rec),
    refused: 0,
    frontier: ids.length ? rec(Math.min(...ids)) : null,
    complete,
  });

  it("shows only from where the writer read least far back stops", () => {
    const view = historyView([writer(ME, [10, 11, 12], false), writer(THEM, [1, 2, 13], true)], 2);
    // Excludes 10, since an unlisted message of theirs could come right after it.
    expect(view.messages.map((m) => m.rkey)).toEqual([11, 12, 13].map((i) => msg(i).rkey));
    expect(view).toMatchObject({ more: true, needs: [] });
  });

  it("asks the writer holding the view back for more", () => {
    const view = historyView([writer(ME, [10, 11, 12], false), writer(THEM, [1, 2, 13], false)], 10);
    expect(view.needs).toEqual([ME, THEM]);
    const narrow = historyView([writer(ME, [10, 11, 12], false), writer(THEM, [1, 2, 13], false)], 5);
    expect(narrow.needs).toEqual([ME]);
  });

  it("shows nothing while a writer with more has not been listed at all", () => {
    const view = historyView([writer(ME, [], false), writer(THEM, [1], true)], 10);
    expect(view.messages).toEqual([]);
    expect(view.needs).toEqual([ME]);
  });

  it("shows everything once every writer is read to the start", () => {
    const view = historyView([writer(ME, [3], true), writer(THEM, [1, 2], true)], 200);
    expect(view).toMatchObject({ more: false, needs: [] });
    expect(view.messages.length).toBe(3);
  });
});

describe("sentAt", () => {
  const at = (i: number, createdAt: number) => ({ rkey: msg(i).rkey, value: { createdAt: new Date(createdAt).toISOString() } });
  const now = BASE + 1000 * HOUR;
  it("takes createdAt near the key's time, and the key's time otherwise", () => {
    expect(sentAt(at(5, BASE + 5 * HOUR + 60_000), now)).toBe(BASE + 5 * HOUR + 60_000);
    expect(sentAt(at(5, BASE), now)).toBe(BASE + 5 * HOUR);
    expect(sentAt(at(5, BASE + 9 * HOUR), now)).toBe(BASE + 5 * HOUR);
  });
  it("puts a message whose key is no TID first", () => {
    expect(sentAt({ rkey: "self", value: { createdAt: new Date(BASE).toISOString() } }, now)).toBe(0);
    expect(latestUnlisted("self", now)).toBe(Infinity);
  });
});

describe("firstPageSize", () => {
  it("is sized to the chat, between 10 and 100", () => {
    expect(firstPageSize(200, 2)).toBe(100);
    expect(firstPageSize(200, 20)).toBe(20);
    expect(firstPageSize(200, 2000)).toBe(11);
    expect(firstPageSize(Number.MAX_SAFE_INTEGER, 2)).toBe(100);
  });
});

describe("readChatHistory, a writer whose older page fails", () => {
  it("keeps what was read of them, still shows older messages from others, and says they failed", async () => {
    const mine = range(0, 600).filter((i) => i % 2 === 0).map(msg);
    const theirs = range(0, 600).filter((i) => i % 2 === 1).map(msg);
    const { credential } = hosts({ [ME]: mine, [THEM]: theirs });
    const base = credential.fetch as unknown as (input: string) => Promise<Response>;
    const failing = async (input: string) => {
      const url = new URL(input);
      // Their first page succeeds. Every later read fails, including the full-read fallback.
      const first = url.pathname.endsWith("listRecords") && !url.searchParams.get("cursor") && url.searchParams.get("collection");
      if (url.searchParams.get("repo") === THEM && !first) return json({ error: "InternalServerError" }, 500);
      return base(input);
    };
    const out = await readChatHistory(ME, { fetch: failing } as unknown as SpaceCredential, SPACE, [ref(ME), ref(THEM)], 400);
    expect(out.failures.map((f) => f.did)).toEqual([THEM]);
    expect(out.more).toBe(true);
    const shown = texts(out).map((t) => Number(t.slice(1)));
    const theirsShown = shown.filter((i) => i % 2 === 1);
    // Their first page is still there.
    expect(theirsShown.length).toBeGreaterThan(0);
    expect(theirsShown).toEqual(range(Math.min(...theirsShown), 600).filter((i) => i % 2 === 1));
    // My messages from before where their listing stopped are not hidden.
    expect(shown.some((i) => i % 2 === 0 && i < Math.min(...theirsShown))).toBe(true);
    expect(shown.filter((i) => i % 2 === 0)).toEqual(range(Math.min(...shown), 600).filter((i) => i % 2 === 0));
  });
});
