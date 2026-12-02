/**
 * Tasks in shared lists: task URIs, check keys, reading checks (one per
 * person per task), applying checks to tasks, and checking, unchecking,
 * saving and moving tasks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import type { SessionFetch } from "./credential";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return {
    ...actual,
    createSpaceRecord: vi.fn(),
    deleteSpaceRecord: vi.fn(),
    getRecord: vi.fn(),
    listWriters: vi.fn(),
    putSpaceRecord: vi.fn(),
  };
});
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("./home", async (orig) => {
  const actual = await orig<typeof import("./home")>();
  return { ...actual, withHomeSpace: vi.fn() };
});
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn(), forgetSpaceCredential: vi.fn() }));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { getSpaceCredential } from "./credential";
import { XrpcError } from "./errors";
import { createSpaceRecord, deleteSpaceRecord, getRecord, listWriters, putSpaceRecord } from "./client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { homeSpaceUri, TASK_COLLECTION, withHomeSpace } from "./home";
import { recordUriIn } from "./shared";
import {
  CHECK_COLLECTION,
  checkKey,
  checksByTask,
  checkTask,
  moveTask,
  saveTask,
  setTaskDone,
  taskFromRecord,
  taskUriIn,
  uncheckTask,
  withChecks,
  type Check,
  type Task,
} from "./tasks";
import { parseAtIdentifier } from "./uri";

const OWNER = "did:plc:abc123";
const PRIYA = "did:plc:priya456";
const SAM = "did:plc:sam789";
const LIST = `at:space/${OWNER}/computer.spaces.list/3mabcdefghij2`;
const OTHER_LIST = `at:space/${PRIYA}/computer.spaces.list/3mabcdefghin2`;
const TASK_RKEY = "3mabcdefghik2";
/** Priya's task in the owner's list. */
const TASK = `${LIST}/${PRIYA}/computer.spaces.task/${TASK_RKEY}`;
/** The owner's own task in the same list. */
const OTHER_TASK = `${LIST}/${OWNER}/computer.spaces.task/3mabcdefghil2`;
const T1 = "2026-10-20T09:00:00.000Z";
const T2 = "2026-10-21T18:30:00.000Z";

/** The list host's writers: one page, then an empty final page. */
function writersAre(...dids: string[]) {
  vi.mocked(listWriters).mockImplementation(async (_f, _host, { cursor }) =>
    cursor
      ? { repos: [], entries: 0 }
      : {
          repos: dids.map((d) => ({ did: d, repoRev: "3mabcdefghim2", data: null, spaceRev: "3mabcdefghim2" })),
          cursor: "next",
          entries: dids.length,
        },
  );
}

/** Identity resolution that succeeds for every writer and owner. */
function hostsResolve() {
  vi.mocked(resolveIdentity).mockImplementation(async (d) => ({
    did: d,
    pds: "https://pds.example.test",
    spaceHost: "https://pds.example.test",
  }) as Awaited<ReturnType<typeof resolveIdentity>>);
}

/** A check record in its author's repo in the list. */
function check(author: string, value: unknown, rkey = checkKey(PRIYA, TASK_RKEY), rev = "3mabcdefghim2"): SpaceRecord {
  return { collection: CHECK_COLLECTION, rkey, cid: null, rev, author, value };
}

/** A check on TASK made at `at`. */
function checked(at: string, more: Record<string, unknown> = {}) {
  return { $type: CHECK_COLLECTION, task: TASK, createdAt: at, ...more };
}

/** The check checksByTask returns for a writer. */
function read(author: string, createdAt: string, rkey = checkKey(PRIYA, TASK_RKEY), keys = [rkey]): Check {
  return { rkey, keys, author, task: TASK, createdAt };
}

/** Priya's task as other members see it, before checks. */
function task(over: Partial<Task> = {}): Task {
  return {
    rkey: `ro~${PRIYA}~${TASK_RKEY}`,
    text: "buy milk",
    priority: 4,
    createdAt: "2026-10-19T12:00:00.000Z",
    space: LIST,
    author: PRIYA,
    recordRkey: TASK_RKEY,
    readOnly: true,
    listName: "Groceries",
    ...over,
  };
}

describe("taskUriIn", () => {
  it("is the task's address inside the list space, and parses back", () => {
    const uri = taskUriIn(LIST, PRIYA, TASK_RKEY);
    expect(uri).toBe(TASK);
    const parsed = parseAtIdentifier(uri);
    expect(parsed.kind).toBe("space-record");
    if (parsed.kind !== "space-record") return;
    expect(parsed.space).toBe(LIST);
    expect(parsed.author.raw).toBe(PRIYA);
    expect(parsed.collection).toBe(TASK_COLLECTION);
    expect(parsed.rkey).toBe(TASK_RKEY);
  });

  it("is the address recordUriIn gives the same task", () => {
    expect(taskUriIn(LIST, PRIYA, TASK_RKEY)).toBe(recordUriIn(LIST, PRIYA, TASK_COLLECTION, TASK_RKEY));
  });
});

describe("checkKey", () => {
  it("is the task's key and its writer", () => {
    expect(checkKey(PRIYA, TASK_RKEY)).toBe("3mabcdefghik2.priya456");
    expect(checkKey("did:web:priya.example.com", TASK_RKEY)).toBe("3mabcdefghik2.priya.example.com");
  });

  it("is the same every time for the same task", () => {
    expect(checkKey(PRIYA, TASK_RKEY)).toBe(checkKey(PRIYA, TASK_RKEY));
    expect(checkKey("did:web:localhost%3A2583", TASK_RKEY)).toBe(checkKey("did:web:localhost%3A2583", TASK_RKEY));
  });

  it("is different for another task, or for the same key from another writer", () => {
    const keys = [
      checkKey(PRIYA, TASK_RKEY),
      checkKey(PRIYA, "3mabcdefghil2"),
      checkKey(SAM, TASK_RKEY),
      checkKey(OWNER, TASK_RKEY),
      checkKey("did:web:priya.example.com", TASK_RKEY),
      checkKey("did:web:example.com", TASK_RKEY),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("uses only characters a record key may carry", () => {
    for (const author of [
      PRIYA,
      "did:web:priya.example.com",
      "did:web:localhost%3A2583",
      "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
    ]) {
      const key = checkKey(author, TASK_RKEY);
      expect(key).toMatch(/^[A-Za-z0-9._:~-]{1,512}$/);
      expect(key).not.toMatch(/^\.{1,2}$/);
    }
  });

  it("is at most 512 characters, the task's key first", () => {
    const longWeb = `did:web:${Array.from({ length: 120 }, (_, i) => `part${i}`).join(".")}.example.com`;
    expect(longWeb.length).toBeGreaterThan(512);
    const key = checkKey(longWeb, TASK_RKEY);
    expect(key.length).toBeLessThanOrEqual(512);
    expect(key.startsWith(`${TASK_RKEY}.part0.part1.`)).toBe(true);
  });

  // Escaping is one to one, so did:web:localhost%3A2583 and
  // did:web:localhost-3A2583 get different keys.
  it("keeps apart two writers whose DIDs differ only in a percent-escape or a dash", () => {
    expect(checkKey("did:web:localhost%3A2583", TASK_RKEY)).not.toBe(checkKey("did:web:localhost-3A2583", TASK_RKEY));
  });
});

describe("checksByTask", () => {
  it("files a check that names its task in the old form under the new one", () => {
    const old = TASK.replace(/^at:space\/([^/]+)\//, "at://$1/space/");
    const out = checksByTask([check(SAM, checked(T1, { task: old }))]);
    expect([...out.keys()]).toEqual([TASK]);
    expect(out.get(TASK)).toEqual([read(SAM, T1)]);
  });

  it("gathers each writer's check under the task it checks off, earliest first", () => {
    const out = checksByTask([
      check(SAM, checked(T2)),
      check(OWNER, checked(T1)),
      check(SAM, checked(T1, { task: OTHER_TASK }), checkKey(OWNER, "3mabcdefghil2")),
    ]);
    expect([...out.keys()]).toEqual([TASK, OTHER_TASK]);
    expect(out.get(TASK)).toEqual([read(OWNER, T1), read(SAM, T2)]);
    expect(out.get(OTHER_TASK)).toEqual([
      { rkey: checkKey(OWNER, "3mabcdefghil2"), keys: [checkKey(OWNER, "3mabcdefghil2")], author: SAM, task: OTHER_TASK, createdAt: T1 },
    ]);
  });

  it("counts a writer once per task, by the earlier check, whatever order they come in", () => {
    // Sam checked it off from another client with a different key, and again here.
    const first = check(SAM, checked(T1), "other-client-key");
    const again = check(SAM, checked(T2));
    const priya = check(PRIYA, checked("2026-10-20T10:00:00.000Z"));
    // Both of Sam's keys are kept, so unchecking can remove both.
    const expected = [
      read(SAM, T1, "other-client-key", [checkKey(PRIYA, TASK_RKEY), "other-client-key"].sort()),
      read(PRIYA, "2026-10-20T10:00:00.000Z"),
    ];
    expect(checksByTask([first, priya, again]).get(TASK)).toEqual(expected);
    expect(checksByTask([again, priya, first]).get(TASK)).toEqual(expected);
  });

  it("is the writer whose repo the check is in, whatever the record says", () => {
    const out = checksByTask([check(SAM, checked(T1, { author: PRIYA }))]);
    expect(out.get(TASK)?.map((c) => c.author)).toEqual([SAM]);
  });

  it("dates a check by its createdAt, else by its revision, and drops one with no time at all", () => {
    const only = (value: unknown, rev?: string) => checksByTask([check(SAM, value, undefined, rev)]).get(TASK)?.[0];
    expect(only(checked(T1))?.createdAt).toBe(T1);
    const byRev = only({ $type: CHECK_COLLECTION, task: TASK }, "3mabcdefghim2");
    expect(byRev?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(only({ $type: CHECK_COLLECTION, task: TASK, createdAt: "not a time" }, "3mabcdefghim2")?.createdAt).toBe(
      byRev?.createdAt,
    );
    expect(only({ $type: CHECK_COLLECTION, task: TASK }, "")).toBeUndefined();
  });

  // A datetime with an offset (allowed by the lexicon, and possibly written
  // by another client) is read as an instant.
  it("compares check times as instants, not as text", () => {
    // 09:00 at -04:00 is 13:00 UTC, an hour after Priya's 12:00 UTC check.
    const out = checksByTask([
      check(SAM, checked("2026-10-22T09:00:00.000-04:00")),
      check(PRIYA, checked("2026-10-22T12:00:00.000Z")),
    ]);
    expect(out.get(TASK)?.map((c) => [c.author, c.createdAt])).toEqual([
      [PRIYA, "2026-10-22T12:00:00.000Z"],
      [SAM, "2026-10-22T13:00:00.000Z"],
    ]);
  });

  it("ignores malformed checks", () => {
    const out = checksByTask([
      check(SAM, checked(T1, { task: 42 })),
      check(SAM, checked(T1, { task: undefined })),
      check(SAM, checked(T1, { task: "" })),
      check(SAM, { createdAt: T1 }),
      check(SAM, null),
      check(SAM, TASK),
      { ...check(SAM, checked(T1)), collection: TASK_COLLECTION },
      { ...check(SAM, checked(T1)), collection: "computer.spaces.about" },
    ]);
    expect(out.size).toBe(0);
  });

  it("does not let a malformed check stand in for a good one", () => {
    const out = checksByTask([
      check(SAM, checked(T2)),
      check(SAM, checked("2026-01-01T00:00:00.000Z", { task: 42 }), "other-client-key"),
    ]);
    expect(out.get(TASK)).toEqual([read(SAM, T2)]);
  });

  it("is empty when there are no checks", () => {
    expect(checksByTask([]).size).toBe(0);
  });
});

describe("withChecks", () => {
  it("leaves a task nobody has checked as it was", () => {
    expect(withChecks(task(), [])).toEqual(task());
    expect(withChecks(task({ done: T1 }), [])).toEqual(task({ done: T1 }));
  });

  it("marks an open task done from its first check, and says who checked it", () => {
    expect(withChecks(task(), [read(SAM, T2), read(OWNER, T1)])).toEqual(
      task({ done: T1, doneByCheck: true, checkedBy: [SAM, OWNER] }),
    );
  });

  it("keeps the task's own done when it has one", () => {
    const own = "2026-10-22T08:00:00.000Z";
    expect(withChecks(task({ done: own }), [read(SAM, T1)])).toEqual(task({ done: own, checkedBy: [SAM] }));
  });

  it("puts the checks given in place of the ones it had", () => {
    const both = withChecks(task(), [read(OWNER, T1), read(SAM, T2)]);
    expect(withChecks(both, [read(SAM, T2)])).toEqual(task({ done: T2, doneByCheck: true, checkedBy: [SAM] }));
    // Removing the last check reopens it, since its own done was never set.
    expect(withChecks(both, [])).toEqual(task());
    const own = withChecks(task({ done: T1 }), [read(SAM, T2)]);
    expect(withChecks(own, [])).toEqual(task({ done: T1 }));
  });

  it("names each person once", () => {
    expect(withChecks(task(), [read(SAM, T1), read(SAM, T2)]).checkedBy).toEqual([SAM]);
  });
});

describe("taskFromRecord in a shared list", () => {
  // The reading hook adds space, author and checks. taskFromRecord reads
  // only the record.
  it("adds nothing about where the task is or who checked it", () => {
    const t = taskFromRecord({
      collection: TASK_COLLECTION,
      rkey: TASK_RKEY,
      cid: null,
      rev: "3mabcdefghim2",
      author: PRIYA,
      value: { $type: TASK_COLLECTION, text: "buy milk", createdAt: T1 },
    });
    expect(t).toEqual({
      rkey: TASK_RKEY, text: "buy milk", priority: 4, createdAt: T1,
      recordValue: { $type: TASK_COLLECTION, text: "buy milk", createdAt: T1 },
    });
  });
});

describe("writes", () => {
  const NOW = new Date("2026-10-22T15:00:00.000Z");
  const sessionFetch: SessionFetch = async () => new Response();
  const puts = () => vi.mocked(putSpaceRecord).mock.calls.map(([, input]) => input);
  const creates = () => vi.mocked(createSpaceRecord).mock.calls.map(([, input]) => input);
  const deletes = () => vi.mocked(deleteSpaceRecord).mock.calls.map(([, input]) => input);
  /** The owner's own task in the list, as the owner sees it. */
  const mine = (over: Partial<Task> = {}): Task =>
    task({ rkey: "3mabcdefghil2", author: OWNER, recordRkey: "3mabcdefghil2", readOnly: undefined, cid: "src", ...over });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(withHomeSpace).mockImplementation((did, run) => run({ fetch: sessionFetch, space: homeSpaceUri(did) }));
    vi.mocked(putSpaceRecord).mockResolvedValue({ uri: `${LIST}/${SAM}/${CHECK_COLLECTION}/k`, cid: "bafyreicid" });
    vi.mocked(createSpaceRecord).mockResolvedValue({ uri: `${OTHER_LIST}/${OWNER}/${TASK_COLLECTION}/3mnewnewnew22`, cid: "c" });
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    hostsResolve();
    writersAre(PRIYA, OWNER);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("checkTask", () => {
    it("writes a check in my repo in the list, under the task's key", async () => {
      const made = await checkTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY });
      expect(vi.mocked(putSpaceRecord).mock.calls[0][0]).toBe(sessionFetch);
      expect(puts()).toEqual([
        {
          space: LIST,
          repo: SAM,
          collection: CHECK_COLLECTION,
          rkey: checkKey(PRIYA, TASK_RKEY),
          record: { $type: CHECK_COLLECTION, task: TASK, createdAt: NOW.toISOString() },
        },
      ]);
      expect(made).toEqual(read(SAM, NOW.toISOString()));
    });

    it("reads back as the check it wrote", async () => {
      const made = await checkTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY });
      const [input] = puts();
      expect(checksByTask([check(SAM, input.record, input.rkey)]).get(TASK)).toEqual([made]);
    });

    it("asks to sign in again when there is no session", async () => {
      vi.mocked(getSessionFetch).mockResolvedValue(null);
      await expect(checkTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY })).rejects.toMatchObject({
        status: 401,
        error: "SessionExpired",
      });
      expect(putSpaceRecord).not.toHaveBeenCalled();
    });
  });

  describe("uncheckTask", () => {
    it("deletes my check under every key it was read back with, and the key checkTask writes", async () => {
      await uncheckTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY }, read(SAM, T1, "other-client-key"));
      expect(deletes()).toEqual([
        { space: LIST, repo: SAM, collection: CHECK_COLLECTION, rkey: "other-client-key" },
        { space: LIST, repo: SAM, collection: CHECK_COLLECTION, rkey: checkKey(PRIYA, TASK_RKEY) },
      ]);
    });

    it("deletes every duplicate a writer has for the task, so the task does not come back done", async () => {
      const [mine] = checksByTask([
        check(SAM, checked(T1), "other-client-key"),
        check(SAM, checked(T2)),
        check(SAM, checked(T2), "third-key"),
      ]).get(TASK)!;
      await uncheckTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY }, mine);
      expect(deletes().map((d) => d.rkey).sort()).toEqual([checkKey(PRIYA, TASK_RKEY), "other-client-key", "third-key"].sort());
    });

    it("deletes the check checkTask writes when none was read back", async () => {
      await uncheckTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY });
      expect(deletes()).toEqual([
        { space: LIST, repo: SAM, collection: CHECK_COLLECTION, rkey: checkKey(PRIYA, TASK_RKEY) },
      ]);
    });

    it("counts a key that holds nothing as cleared, and still fails on any other error", async () => {
      vi.mocked(deleteSpaceRecord).mockImplementation(async (_f, at) => {
        if (at.rkey === checkKey(PRIYA, TASK_RKEY)) throw new XrpcError(400, "RecordNotFound", "Could not locate record");
      });
      await expect(
        uncheckTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY }, read(SAM, T1, "other-client-key")),
      ).resolves.toBeUndefined();

      vi.mocked(deleteSpaceRecord).mockRejectedValue(new XrpcError(500, "InternalServerError", "boom"));
      await expect(
        uncheckTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY }, read(SAM, T1, "other-client-key")),
      ).rejects.toMatchObject({ status: 500 });
    });

    it("asks to sign in again when there is no session", async () => {
      vi.mocked(getSessionFetch).mockResolvedValue(null);
      await expect(uncheckTask(SAM, LIST, { author: PRIYA, rkey: TASK_RKEY })).rejects.toMatchObject({
        status: 401,
        error: "SessionExpired",
      });
      expect(deleteSpaceRecord).not.toHaveBeenCalled();
    });
  });

  describe("saveTask in a shared list", () => {
    it("keeps another device's notes when an older editor saves the task title", async () => {
      const original = mine({ cid: "first" });
      const fetch = vi.fn<SessionFetch>().mockResolvedValue(Response.json({
        cid: "second", value: { $type: TASK_COLLECTION, text: original.text, notes: "new detail" },
      }));
      vi.mocked(getSessionFetch).mockResolvedValue(fetch);
      await expect(saveTask(OWNER, { ...original, text: "my title" }, LIST, original)).rejects.toThrow("changed");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0][0]).toContain("getRecord");
    });

    it("compares the raw CID-less record and preserves fields from another client", async () => {
      const value = { $type: TASK_COLLECTION, text: "buy milk", notes: "  at the farm  ", custom: 42, createdAt: T1 };
      const original = taskFromRecord({ collection: TASK_COLLECTION, rkey: TASK_RKEY, cid: null, rev: "", author: OWNER, value })!;
      const fetch = vi.fn<SessionFetch>()
        .mockResolvedValueOnce(Response.json({ value }))
        .mockResolvedValueOnce(Response.json({ cid: "written" }));
      vi.mocked(getSessionFetch).mockResolvedValue(fetch);
      expect(await saveTask(OWNER, { ...original, text: "changed" }, LIST, original)).toBe("written");
      const body = JSON.parse(String(fetch.mock.calls[1][1]?.body));
      expect(body.record).toMatchObject({ text: "changed", custom: 42 });
    });

    it("takes turns with a check-off from another window, so neither change is lost", async () => {
      // Tasks saves typed notes while Calendar checks the same task off.
      const host = { value: { $type: TASK_COLLECTION, text: "buy milk", createdAt: T1 } as object, cid: "c0" };
      let writes = 0;
      const pause = () => new Promise((r) => setTimeout(r, 5));
      const readHost = async () => {
        await pause();
        return { value: host.value, cid: host.cid };
      };
      const writeHost = async (record: object) => {
        await pause();
        host.value = record;
        host.cid = `c${++writes}`;
        return { cid: host.cid };
      };
      // The editor's save goes through the session. The check-off uses the client calls.
      vi.mocked(getSessionFetch).mockResolvedValue(async (path, init) =>
        Response.json(path.includes("getRecord") ? await readHost() : await writeHost(JSON.parse(String(init?.body)).record)),
      );
      vi.mocked(getRecord).mockImplementation(readHost);
      vi.mocked(putSpaceRecord).mockImplementation(async (_f, input) => writeHost(input.record as object));
      const opened = taskFromRecord({ collection: TASK_COLLECTION, rkey: TASK_RKEY, cid: "c0", rev: "", author: OWNER, value: host.value })!;
      await Promise.all([
        saveTask(OWNER, { ...opened, notes: "oat" }, LIST, opened),
        setTaskDone(OWNER, opened, true, LIST),
      ]);
      expect(host.value).toMatchObject({ text: "buy milk", notes: "oat", done: expect.any(String) });
      expect(writes).toBe(2);
    });

    it("never writes a done that only a check gives", async () => {
      await saveTask(OWNER, withChecks(mine(), [read(SAM, T1)]), LIST);
      expect(puts()).toEqual([
        {
          space: LIST,
          repo: OWNER,
          collection: TASK_COLLECTION,
          rkey: "3mabcdefghil2",
          record: { $type: TASK_COLLECTION, text: "buy milk", createdAt: "2026-10-19T12:00:00.000Z" },
        },
      ]);
    });

    it("keeps the task's own done when someone has checked it too", async () => {
      await saveTask(OWNER, withChecks(mine({ done: T2 }), [read(SAM, T1)]), LIST);
      expect((puts()[0].record as { done?: string }).done).toBe(T2);
    });
  });

  describe("moveTask", () => {
    const ORIGINAL = "3mabcdefghil2";
    const copies = () => vi.mocked(createSpaceRecord).mock.calls.map(([, input]) => input);
    /** The user's records by space. A copy is created only if none exists. */
    let held: Map<string, unknown>;
    /** The original in LIST as the move's checks read it before deleting. Null when gone. */
    let source: { value: unknown; cid?: string } | Error | null;
    /** The response to reading the original in LIST after its delete failed. */
    let sourceRead: { value: unknown } | Error | undefined;
    beforeEach(() => {
      held = new Map();
      source = { value: {}, cid: "src" };
      sourceRead = undefined;
      /** Failed deletes whose follow-up read has been answered. */
      let answered = 0;
      vi.mocked(getRecord).mockImplementation(async (_f, _host, { space }) => {
        if (held.has(space)) return { value: held.get(space), cid: "held" };
        if (space === LIST) {
          const failed = vi.mocked(deleteSpaceRecord).mock.settledResults.filter((r) => r.type === "rejected").length;
          const afterFailedDelete = failed > answered;
          answered = failed;
          const read = afterFailedDelete ? sourceRead : source;
          if (read instanceof Error) throw read;
          if (read) return read;
        }
        throw new XrpcError(400, "RecordNotFound", "Could not locate record");
      });
      vi.mocked(createSpaceRecord).mockImplementation(async (_f, at) => {
        if (held.has(at.space)) throw new XrpcError(400, "InvalidRequest", "record already exists");
        held.set(at.space, at.record);
        return { uri: `${at.space}/${at.repo}/${at.collection}/${at.rkey}`, cid: "c" };
      });
    });

    it("writes the copy there under the original's key before deleting the original, as it was shown", async () => {
      const moving = withChecks(mine({ project: "dairy" }), [read(SAM, T1)]);
      expect(await moveTask(OWNER, moving, LIST, OTHER_LIST)).toBe(ORIGINAL);
      // The done state from Sam's check moves with it. The check stays behind.
      expect(copies()).toEqual([
        {
          space: OTHER_LIST,
          repo: OWNER,
          collection: TASK_COLLECTION,
          rkey: ORIGINAL,
          record: {
            $type: TASK_COLLECTION,
            text: "buy milk",
            project: "dairy",
            done: T1,
            createdAt: "2026-10-19T12:00:00.000Z",
          },
        },
      ]);
      expect(putSpaceRecord).not.toHaveBeenCalled();
      expect(deletes()).toEqual([{ space: LIST, repo: OWNER, collection: TASK_COLLECTION, rkey: ORIGINAL }]);
      const put = vi.mocked(createSpaceRecord).mock.invocationCallOrder[0];
      const deleted = vi.mocked(deleteSpaceRecord).mock.invocationCallOrder[0];
      expect(put).toBeLessThan(deleted);
    });

    it("asks the list's host for access afresh before writing the copy", async () => {
      await moveTask(OWNER, mine(), LIST, OTHER_LIST);
      expect(getSpaceCredential).toHaveBeenCalledWith(OWNER, expect.anything(), OTHER_LIST, { maxAgeMs: 0 });
      const fresh = vi.mocked(getSpaceCredential).mock.calls.findIndex(([, , , o]) => o?.maxAgeMs === 0);
      const asked = vi.mocked(getSpaceCredential).mock.invocationCallOrder[fresh];
      const put = vi.mocked(createSpaceRecord).mock.invocationCallOrder[0];
      expect(asked).toBeLessThan(put);
    });

    it("finishes a retried move over the copy from the first try, never writing it again", async () => {
      vi.mocked(deleteSpaceRecord).mockRejectedValueOnce(new Error("host down"));
      sourceRead = new XrpcError(502, "UpstreamFailure", "no answer");
      await expect(moveTask(OWNER, mine(), LIST, OTHER_LIST)).rejects.toThrow("host down");
      vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
      expect(await moveTask(OWNER, mine(), LIST, OTHER_LIST)).toBe(ORIGINAL);
      expect(copies().map((p) => [p.space, p.rkey])).toEqual([[OTHER_LIST, ORIGINAL]]);
      expect(putSpaceRecord).not.toHaveBeenCalled();
      expect(deletes().map((d) => d.space)).toEqual([LIST, LIST]);
    });

    it("keeps both when the copy from the first try was edited since", async () => {
      vi.mocked(deleteSpaceRecord).mockRejectedValueOnce(new Error("host down"));
      sourceRead = new XrpcError(502, "UpstreamFailure", "no answer");
      await expect(moveTask(OWNER, mine(), LIST, OTHER_LIST)).rejects.toThrow("host down");
      // The copy was edited at the destination, then the move was retried.
      held.set(OTHER_LIST, { ...(held.get(OTHER_LIST) as object), text: "buy oat milk", updatedAt: T2 });
      vi.mocked(deleteSpaceRecord).mockClear();
      await expect(moveTask(OWNER, mine(), LIST, OTHER_LIST)).rejects.toThrow("Both copies are kept.");
      expect((held.get(OTHER_LIST) as { text: string }).text).toBe("buy oat milk");
      expect(copies()).toHaveLength(1);
      expect(putSpaceRecord).not.toHaveBeenCalled();
      expect(deleteSpaceRecord).not.toHaveBeenCalled();
    });

    it("takes a copy whose answer was lost on the way back", async () => {
      vi.mocked(createSpaceRecord).mockImplementationOnce(async (_f, at) => {
        held.set(at.space, at.record);
        throw new Error("connection reset");
      });
      expect(await moveTask(OWNER, mine(), LIST, OTHER_LIST)).toBe(ORIGINAL);
      expect(deletes().map((d) => d.space)).toEqual([LIST]);
    });

    it("does nothing for a move into the list the task is already in", async () => {
      expect(await moveTask(OWNER, mine(), null, homeSpaceUri(OWNER))).toBe(ORIGINAL);
      expect(await moveTask(OWNER, mine(), LIST, LIST)).toBe(ORIGINAL);
      expect(createSpaceRecord).not.toHaveBeenCalled();
      expect(deleteSpaceRecord).not.toHaveBeenCalled();
    });

    it("moves a task to My tasks in the home space", async () => {
      await moveTask(OWNER, mine(), LIST, null);
      expect(copies().map((p) => [p.space, p.rkey])).toEqual([[homeSpaceUri(OWNER), ORIGINAL]]);
      expect(deletes().map((d) => d.space)).toEqual([LIST]);
    });

    it("refuses a move whose copy the shared list would cut, before writing anything", async () => {
      const long = { ...mine(), text: "x".repeat(600), space: undefined, recordRkey: undefined, rkey: "3mhometask222" } as Task;
      await expect(moveTask(OWNER, long, null, LIST)).rejects.toMatchObject({ message: "The task is too long for a shared list." });
      expect(createSpaceRecord).not.toHaveBeenCalled();
      expect(deleteSpaceRecord).not.toHaveBeenCalled();
    });

    describe("when the original's delete fails", () => {
      beforeEach(() => {
        vi.mocked(deleteSpaceRecord).mockImplementation(async (_f, at) => {
          if (at.space === LIST) throw new Error("host down");
        });
      });

      it("never deletes the copy, even when the original reads as still there", async () => {
        // The read can return before an in-flight delete lands.
        sourceRead = { value: {} };
        await expect(moveTask(OWNER, mine(), LIST, OTHER_LIST)).rejects.toThrow("host down");
        expect(deletes().map((d) => [d.space, d.rkey])).toEqual([[LIST, ORIGINAL]]);
      });

      it("counts the move as done when the original is gone after all (the answer was lost, not the delete)", async () => {
        sourceRead = new XrpcError(400, "RecordNotFound", "Could not locate record");
        expect(await moveTask(OWNER, mine(), LIST, OTHER_LIST)).toBe(ORIGINAL);
        expect(deletes().map((d) => d.space)).toEqual([LIST]);
      });

      it("keeps both when it cannot tell", async () => {
        sourceRead = new XrpcError(502, "UpstreamFailure", "no answer");
        await expect(moveTask(OWNER, mine(), LIST, OTHER_LIST)).rejects.toThrow("host down");
        expect(deletes().map((d) => d.space)).toEqual([LIST]);
      });

      it("does not take a bare 404 for the original gone: the method may be what is missing", async () => {
        sourceRead = new XrpcError(404, "XRPCNotSupported", "Method Not Implemented");
        await expect(moveTask(OWNER, mine(), LIST, OTHER_LIST)).rejects.toThrow("host down");
        expect(deletes().map((d) => d.space)).toEqual([LIST]);
      });
    });

    describe("when the source changed since the editor opened it", () => {
      it("copies nothing and deletes nothing", async () => {
        source = { value: { $type: TASK_COLLECTION, text: "buy oat milk" }, cid: "newer" };
        await expect(moveTask(OWNER, mine({ cid: "opened" }), LIST, OTHER_LIST)).rejects.toThrow(
          "The task changed since you opened it. Nothing was moved.",
        );
        expect(createSpaceRecord).not.toHaveBeenCalled();
        expect(deleteSpaceRecord).not.toHaveBeenCalled();
      });

      it("keeps both when it changes while the copy is written", async () => {
        source = { value: {}, cid: "opened" };
        vi.mocked(createSpaceRecord).mockImplementation(async (_f, at) => {
          held.set(at.space, at.record);
          // Another device edits the original meanwhile.
          source = { value: {}, cid: "newer" };
          return { uri: `${at.space}/${at.repo}/${at.collection}/${at.rkey}`, cid: "c" };
        });
        await expect(moveTask(OWNER, mine({ cid: "opened" }), LIST, OTHER_LIST)).rejects.toThrow(
          "The task changed since you opened it. Both copies are kept.",
        );
        expect(copies()).toHaveLength(1);
        expect(deleteSpaceRecord).not.toHaveBeenCalled();
      });

      it("moves a task with no known version only when the source holds exactly it", async () => {
        const fresh = mine({ cid: undefined });
        source = { value: { $type: TASK_COLLECTION, text: "buy milk", createdAt: "2026-10-19T12:00:00.000Z" }, cid: "c1" };
        expect(await moveTask(OWNER, fresh, LIST, OTHER_LIST)).toBe(ORIGINAL);
        expect(deletes().map((d) => d.space)).toEqual([LIST]);
        held.clear();
        vi.mocked(deleteSpaceRecord).mockClear();
        vi.mocked(createSpaceRecord).mockClear();
        source = { value: { $type: TASK_COLLECTION, text: "buy oat milk", createdAt: "2026-10-19T12:00:00.000Z" }, cid: "c2" };
        await expect(moveTask(OWNER, fresh, LIST, OTHER_LIST)).rejects.toThrow("The task changed since you opened it. Nothing was moved.");
        expect(createSpaceRecord).not.toHaveBeenCalled();
        expect(deleteSpaceRecord).not.toHaveBeenCalled();
      });

      it("moves when the source is a version this editor wrote", async () => {
        source = { value: {}, cid: "saved" };
        expect(await moveTask(OWNER, mine({ cid: "opened" }), LIST, OTHER_LIST, ["opened", "saved"])).toBe(ORIGINAL);
        expect(deletes().map((d) => d.space)).toEqual([LIST]);
      });

      it("counts a retry as done when the source is gone and the copy is already there", async () => {
        source = null;
        held.set(OTHER_LIST, { $type: TASK_COLLECTION, text: "buy milk", createdAt: "2026-10-19T12:00:00.000Z" });
        expect(await moveTask(OWNER, mine({ cid: "opened" }), LIST, OTHER_LIST)).toBe(ORIGINAL);
        expect(createSpaceRecord).not.toHaveBeenCalled();
        expect(deleteSpaceRecord).not.toHaveBeenCalled();
      });

      it("copies nothing when the source was deleted", async () => {
        source = null;
        await expect(moveTask(OWNER, mine({ cid: "opened" }), LIST, OTHER_LIST)).rejects.toThrow("The task was deleted.");
        expect(createSpaceRecord).not.toHaveBeenCalled();
        expect(deleteSpaceRecord).not.toHaveBeenCalled();
      });
    });

    it("deletes nothing when the copy cannot be written", async () => {
      vi.mocked(createSpaceRecord).mockRejectedValue(new Error("host down"));
      await expect(moveTask(OWNER, mine(), LIST, OTHER_LIST)).rejects.toThrow("host down");
      expect(deleteSpaceRecord).not.toHaveBeenCalled();
    });

    describe("into a list someone else owns", () => {
      /** Run a move with its retry delays skipped. */
      async function moving(run: Promise<unknown>) {
        const settled = run.then(
          (v) => ({ ok: true as const, v }),
          (e: unknown) => ({ ok: false as const, e }),
        );
        for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(1000);
        return settled;
      }
      beforeEach(() => {
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
        vi.setSystemTime(NOW);
      });

      it("deletes the original only after the list's host lists me as a writer", async () => {
        await moveTask(OWNER, mine(), LIST, OTHER_LIST);
        const listed = vi.mocked(listWriters).mock.invocationCallOrder[0];
        expect(vi.mocked(createSpaceRecord).mock.invocationCallOrder[0]).toBeLessThan(listed);
        expect(listed).toBeLessThan(vi.mocked(deleteSpaceRecord).mock.invocationCallOrder[0]);
        expect(deletes().map((d) => d.space)).toEqual([LIST]);
      });

      it("waits for a host that lists me a moment late", async () => {
        writersAre(PRIYA);
        vi.mocked(createSpaceRecord).mockImplementation(async (_f, at) => {
          setTimeout(() => writersAre(PRIYA, OWNER), 500);
          return { uri: `${at.space}/${OWNER}/${TASK_COLLECTION}/${at.rkey}`, cid: "c" };
        });
        const out = await moving(moveTask(OWNER, mine(), LIST, OTHER_LIST));
        expect(out).toEqual({ ok: true, v: ORIGINAL });
        expect(deletes().map((d) => d.space)).toEqual([LIST]);
      });

      it("keeps the original and the copy when I may only read the list", async () => {
        writersAre(PRIYA);
        const out = await moving(moveTask(OWNER, mine(), LIST, OTHER_LIST));
        expect(out).toMatchObject({ ok: false, e: { message: "You can't add to that list." } });
        // Another move of the same task may have confirmed this copy and
        // deleted the original, so deleting the copy could lose both.
        expect(deleteSpaceRecord).not.toHaveBeenCalled();
      });

      it("keeps the original when the host cannot say who writes there", async () => {
        vi.mocked(listWriters).mockRejectedValue(new XrpcError(502, "UpstreamFailure", "no answer"));
        sourceRead = { value: {} };
        const out = await moving(moveTask(OWNER, mine(), LIST, OTHER_LIST));
        expect(out).toMatchObject({ ok: false, e: { message: "no answer" } });
        expect(deleteSpaceRecord).not.toHaveBeenCalled();
      });

      it("asks no host for a list I own", async () => {
        await moveTask(PRIYA, { ...mine(), author: PRIYA }, LIST, OTHER_LIST);
        expect(listWriters).not.toHaveBeenCalled();
      });
    });
  });
});

describe("moving a task into a list that no longer lets me in", () => {
  const sessionFetch: SessionFetch = async () => new Response();
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(withHomeSpace).mockImplementation((did, run) => run({ fetch: sessionFetch, space: homeSpaceUri(did) }));
    vi.mocked(getSpaceCredential).mockRejectedValue(new XrpcError(403, "NotAuthorized", "Not a member"));
    // The original is in the home space, as the editor read it. Nothing is in the list.
    vi.mocked(getRecord).mockImplementation(async (_f, _h, { space }) => {
      if (space === homeSpaceUri(OWNER)) return { value: {}, cid: "home1" };
      throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    });
  });

  it("copies nothing and deletes nothing, so the task stays where it was", async () => {
    const task = {
      rkey: "3mhometask222",
      text: "Buy rope",
      priority: 4,
      createdAt: "2026-10-20T09:00:00.000Z",
      cid: "home1",
      source: `at:space/${OWNER}/computer.spaces.home/self/${OWNER}/computer.spaces.note/3mnote2222222`,
    } as Task;
    await expect(moveTask(OWNER, task, null, LIST)).rejects.toMatchObject({ status: 403 });
    expect(createSpaceRecord).not.toHaveBeenCalled();
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });

  it("leaves a note's address behind when the move does go through", async () => {
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    vi.mocked(createSpaceRecord).mockResolvedValue({ uri: `${LIST}/${OWNER}/${TASK_COLLECTION}/3mhometask222`, cid: "c" });
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    const task = {
      rkey: "3mhometask222",
      text: "Buy rope",
      priority: 4,
      createdAt: "2026-10-20T09:00:00.000Z",
      cid: "home1",
      source: `at:space/${OWNER}/computer.spaces.home/self/${OWNER}/computer.spaces.note/3mnote2222222`,
    } as Task;
    await moveTask(OWNER, task, null, LIST);
    const [, input] = vi.mocked(createSpaceRecord).mock.calls[0];
    expect(input.space).toBe(LIST);
    expect(input.rkey).toBe("3mhometask222");
    expect(input.record).not.toHaveProperty("source");
  });
});

describe("setTaskDone", () => {
  const sessionFetch: SessionFetch = async () => new Response();
  const NOW = new Date("2026-10-22T15:00:00.000Z");
  const RKEY = "3mhometask222";
  /** The task as Calendar read it, before Tasks changed it. */
  const stale: Task = { rkey: RKEY, text: "Buy rope", notes: "old notes", due: "2026-10-23", priority: 4, createdAt: T1 };
  const puts = () => vi.mocked(putSpaceRecord).mock.calls.map(([, input]) => input);
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(withHomeSpace).mockImplementation((did, run) => run({ fetch: sessionFetch, space: homeSpaceUri(did) }));
    vi.mocked(putSpaceRecord).mockResolvedValue({ uri: "u", cid: "c" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("changes only done on the record as it stands now", async () => {
    // Since then, Tasks renamed it, removed the notes and changed the due day.
    vi.mocked(getRecord).mockResolvedValue({
      value: { $type: TASK_COLLECTION, text: "Buy climbing rope", due: "2026-10-25", priority: 2, createdAt: T1, mood: "x" },
    });
    const written = await setTaskDone(OWNER, stale, true);
    expect(vi.mocked(getRecord).mock.calls[0][2]).toEqual({
      space: homeSpaceUri(OWNER),
      repo: OWNER,
      collection: TASK_COLLECTION,
      rkey: RKEY,
    });
    expect(vi.mocked(getRecord).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(putSpaceRecord).mock.invocationCallOrder[0]);
    expect(puts()).toEqual([
      {
        space: homeSpaceUri(OWNER),
        repo: OWNER,
        collection: TASK_COLLECTION,
        rkey: RKEY,
        record: {
          $type: TASK_COLLECTION,
          mood: "x",
          text: "Buy climbing rope",
          due: "2026-10-25",
          priority: 2,
          done: NOW.toISOString(),
          createdAt: T1,
        },
      },
    ]);
    expect(written).toMatchObject({ rkey: RKEY, text: "Buy climbing rope", done: NOW.toISOString() });
    expect(written.notes).toBeUndefined();
  });

  it("reopens without touching the rest", async () => {
    vi.mocked(getRecord).mockResolvedValue({ value: { $type: TASK_COLLECTION, text: "Buy rope", done: T2, createdAt: T1 } });
    await setTaskDone(OWNER, { ...stale, done: T2 }, false);
    expect(puts()[0].record).toEqual({ $type: TASK_COLLECTION, text: "Buy rope", createdAt: T1 });
  });

  it("in a shared list, writes back another client's longer text uncut", async () => {
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    const long = { $type: TASK_COLLECTION, text: "r".repeat(600), notes: "n".repeat(6000), project: " Trip ", createdAt: T1 };
    vi.mocked(getRecord).mockResolvedValue({ value: long });
    await setTaskDone(OWNER, stale, true, LIST);
    expect(puts()[0]).toMatchObject({ space: LIST, record: { ...long, done: NOW.toISOString() } });
    expect(Object.keys(puts()[0].record as object).sort()).toEqual([...Object.keys(long), "done"].sort());
  });

  it("writes nothing when the record is already so", async () => {
    vi.mocked(getRecord).mockResolvedValue({ value: { $type: TASK_COLLECTION, text: "Buy rope", done: T2, createdAt: T1 } });
    expect(await setTaskDone(OWNER, stale, true)).toMatchObject({ done: T2 });
    expect(putSpaceRecord).not.toHaveBeenCalled();
  });

  it("does not write back a task deleted meanwhile", async () => {
    vi.mocked(getRecord).mockRejectedValue(new XrpcError(400, "RecordNotFound", "Could not locate record"));
    await expect(setTaskDone(OWNER, stale, true)).rejects.toMatchObject({ message: "The task was deleted." });
    expect(putSpaceRecord).not.toHaveBeenCalled();
  });

  it("writes nothing when the record cannot be read", async () => {
    vi.mocked(getRecord).mockRejectedValue(new XrpcError(502, "UpstreamFailure", "no answer"));
    await expect(setTaskDone(OWNER, stale, true)).rejects.toThrow("no answer");
    expect(putSpaceRecord).not.toHaveBeenCalled();
  });
});
