/**
 * A chat's stored draft keeps a send's text until the send settles, and
 * restores it to the box on failure, whether or not the window is open.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeWindowSaved, registerCloseGuard, useWindows } from "@/stores/windows";
import {
  dropDraft,
  Going,
  newSendId,
  onDraftRestore,
  parseDraft,
  readDraftBox,
  restoreAbandoned,
  restoredText,
  sendFailed,
  sendLanded,
  sendStarted,
  writeDraftBox,
} from "./chat-draft";

const KEY = "os-chat-draft:did:plc:aaaaaaaaaaaaaaaaaaaaaaaa:at:space/did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/computer.spaces.chat/3lk2vqm4c7s2n";
const store = new Map<string, string>();

/** Web Locks with `names` held by other pages. Requests from this page are held too. */
function fakeLocks(names: string[]) {
  const held = new Set(names);
  return {
    request: vi.fn((name: string, fn: () => Promise<unknown>) => {
      held.add(name);
      return fn();
    }),
    query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
  };
}

beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
});

describe("restoredText", () => {
  it("puts the failed text in front of what was typed since", () => {
    expect(restoredText("hello", "")).toBe("hello");
    expect(restoredText("hello", "and more")).toBe("hello\nand more");
    expect(restoredText("hello", "hello")).toBe("hello");
  });
});

describe("parseDraft", () => {
  it("reads only the stored shape", () => {
    expect(parseDraft(null)).toEqual({ box: "", sending: {} });
    expect(parseDraft("not json")).toEqual({ box: "", sending: {} });
    expect(parseDraft(JSON.stringify({ box: 3, sending: { a: "x", b: 4, c: "" } }))).toEqual({
      box: "",
      sending: { a: "x" },
    });
  });
});

describe("the stored draft", () => {
  it("keeps a send's text until it lands", () => {
    writeDraftBox(KEY, "hi there");
    const id = newSendId();
    sendStarted(KEY, id, "hi there", "");
    // A window reopened meanwhile shows an empty box, not the send.
    expect(readDraftBox(KEY)).toBe("");
    expect(store.has(KEY)).toBe(true);
    sendLanded(KEY, id);
    expect(store.has(KEY)).toBe(false);
  });

  it("takes a failed send back into the stored box with no window open", () => {
    const id = newSendId();
    sendStarted(KEY, id, "hi there", "");
    writeDraftBox(KEY, "typed since");
    expect(sendFailed(KEY, id)).toBe("hi there");
    expect(readDraftBox(KEY)).toBe("hi there\ntyped since");
  });

  it("tells the open window when a send fails", () => {
    const restore = vi.fn();
    const stop = onDraftRestore(KEY, restore);
    const id = newSendId();
    sendStarted(KEY, id, "hi there", "");
    sendFailed(KEY, id);
    expect(restore).toHaveBeenCalledWith("hi there");
    stop();
    const next = newSendId();
    sendStarted(KEY, next, "again", "");
    sendFailed(KEY, next);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("keeps the box when a send has only files", () => {
    writeDraftBox(KEY, "half typed");
    const id = newSendId();
    sendStarted(KEY, id, "", "half typed");
    expect(sendFailed(KEY, id)).toBeNull();
    expect(readDraftBox(KEY)).toBe("half typed");
  });

  it("takes back a send stored by a page that closed before its answer", async () => {
    vi.stubGlobal("navigator", { locks: fakeLocks(["os-page:openpage"]) });
    store.set(
      KEY,
      JSON.stringify({
        box: "later",
        sending: { "oldpage-1": "first", "oldpage-2": "second", "openpage-1": "still going" },
      }),
    );
    expect(readDraftBox(KEY)).toBe("later");
    const restore = vi.fn();
    const stop = onDraftRestore(KEY, restore);
    await restoreAbandoned(KEY);
    stop();
    expect(parseDraft(store.get(KEY)!)).toEqual({
      box: "first\nsecond\nlater",
      sending: { "openpage-1": "still going" },
    });
    expect(restore.mock.calls.map((c) => c[0])).toEqual(["second", "first"]);
  });

  it("leaves a send stored while the pages were being asked for", async () => {
    let answer: (v: { held: { name: string }[]; pending: never[] }) => void = () => {};
    vi.stubGlobal("navigator", {
      locks: { request: vi.fn(), query: () => new Promise((resolve) => (answer = resolve)) },
    });
    store.set(KEY, JSON.stringify({ box: "", sending: { "oldpage-1": "first" } }));
    const restoring = restoreAbandoned(KEY);
    // A new page stores a send whose lock wasn't held yet at query time.
    store.set(KEY, JSON.stringify({ box: "", sending: { "oldpage-1": "first", "newpage-1": "new" } }));
    answer({ held: [], pending: [] });
    await restoring;
    expect(parseDraft(store.get(KEY)!)).toEqual({ box: "first", sending: { "newpage-1": "new" } });
  });

  it("leaves another page's send alone when pages cannot be told apart", async () => {
    vi.stubGlobal("navigator", {});
    store.set(KEY, JSON.stringify({ box: "later", sending: { "oldpage-1": "first" } }));
    await restoreAbandoned(KEY);
    expect(parseDraft(store.get(KEY)!)).toEqual({ box: "later", sending: { "oldpage-1": "first" } });
  });

  it("holds a lock for this page while its sends are going", async () => {
    const locks = fakeLocks([]);
    vi.stubGlobal("navigator", { locks });
    const id = newSendId();
    sendStarted(KEY, id, "mine", "");
    await restoreAbandoned(KEY);
    expect(locks.request).toHaveBeenCalledWith(`os-page:${id.slice(0, id.lastIndexOf("-"))}`, expect.any(Function));
    expect(parseDraft(store.get(KEY)!).sending).toEqual({ [id]: "mine" });
  });

  it("keeps a send's text in the page when storage will not take it", () => {
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: (k: string) => void store.delete(k),
    });
    const id = newSendId();
    sendStarted(KEY, id, "hi there", "");
    expect(store.has(KEY)).toBe(false);
    expect(sendFailed(KEY, id)).toBe("hi there");
    expect(readDraftBox(KEY)).toBe("hi there");

    const other = newSendId();
    sendStarted(KEY, other, "again", "");
    sendLanded(KEY, other);
    expect(readDraftBox(KEY)).toBe("");

    sendStarted(KEY, newSendId(), "gone", "more");
    dropDraft(KEY);
    expect(readDraftBox(KEY)).toBe("");
  });

  it("drops the whole draft", () => {
    sendStarted(KEY, newSendId(), "hi", "more");
    dropDraft(KEY);
    expect(store.has(KEY)).toBe(false);
  });
});

describe("closing while a send is going", () => {
  const deferred = () => {
    let settle!: (ok: boolean) => void;
    const p = new Promise<boolean>((resolve) => (settle = resolve));
    return { p, settle };
  };

  it("waits for every send, those started while waiting too", async () => {
    const going = new Going();
    const first = deferred();
    const second = deferred();
    going.add(first.p);
    const done = going.allLanded();
    going.add(second.p);
    first.settle(true);
    await Promise.resolve();
    let settled = false;
    void done.then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    second.settle(false);
    await expect(done).resolves.toBe(false);
    await expect(going.allLanded()).resolves.toBe(true);
  });

  it("counts a send that fails while an earlier one is still going", async () => {
    const going = new Going();
    const first = deferred();
    const second = deferred();
    going.add(first.p);
    const done = going.allLanded();
    going.add(second.p);
    second.settle(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    first.settle(true);
    await expect(done).resolves.toBe(false);
  });

  it("is true when every send lands, in any order", async () => {
    const going = new Going();
    const first = deferred();
    const second = deferred();
    going.add(first.p);
    const done = going.allLanded();
    going.add(second.p);
    second.settle(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    first.settle(true);
    await expect(done).resolves.toBe(true);
  });

  it("keeps the window open when the send fails, and closes it when it lands", async () => {
    useWindows.setState({ wins: [{ id: "chat", z: 1, min: false } as never], nextZ: 2, seq: 0 });
    const going = new Going();
    const stop = registerCloseGuard("chat", async () => ((await going.allLanded()) ? () => {} : false));
    try {
      const failing = deferred();
      going.add(failing.p);
      const closing = closeWindowSaved("chat");
      failing.settle(false);
      await expect(closing).resolves.toBe(false);
      expect(useWindows.getState().wins.map((w) => w.id)).toEqual(["chat"]);

      const landing = deferred();
      going.add(landing.p);
      const again = closeWindowSaved("chat");
      landing.settle(true);
      await expect(again).resolves.toBe(true);
      expect(useWindows.getState().wins).toEqual([]);
    } finally {
      stop();
    }
  });
});
