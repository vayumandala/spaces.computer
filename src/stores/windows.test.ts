import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeAllSaved, closeWindowSaved, registerCloseGuard, saveWindows, useWindows, windowId } from "./windows";

const space = "at:space/did:plc:owner/computer.spaces.home/self";
const collection = "computer.spaces.event";

describe("revealRecord", () => {
  beforeEach(() => useWindows.setState({ wins: [], nextZ: 1, seq: 0 }));

  it("opens the record's folder with the record marked for selection", () => {
    useWindows.getState().revealRecord(space, "did:plc:owner", collection, "3lk2vqm4c7s2n");
    const wins = useWindows.getState().wins;
    expect(wins).toHaveLength(1);
    expect(wins[0]).toMatchObject({
      id: windowId("folder", space, collection),
      kind: "folder",
      reveal: { author: "did:plc:owner", rkey: "3lk2vqm4c7s2n", n: 1 },
    });
  });

  it("reuses an open folder and numbers each reveal, so repeating one is seen again", () => {
    const w = useWindows.getState();
    w.openFolder(space, collection);
    w.revealRecord(space, "did:plc:owner", collection, "a");
    w.revealRecord(space, "did:plc:owner", collection, "a");
    const wins = useWindows.getState().wins;
    expect(wins).toHaveLength(1);
    expect(wins[0].reveal).toEqual({ author: "did:plc:owner", rkey: "a", n: 2 });
  });

  it("leaves the composer intent alone", () => {
    const w = useWindows.getState();
    w.openFolder(space, collection, { $type: collection, title: "draft" });
    w.revealRecord(space, "did:plc:owner", collection, "b");
    expect(useWindows.getState().wins[0].intent).toEqual({ $type: collection, title: "draft" });
  });
});

describe("openContacts", () => {
  beforeEach(() => useWindows.setState({ wins: [], nextZ: 1, seq: 0 }));

  it("numbers each open, so the same circle handed in again is shown again", () => {
    const w = useWindows.getState();
    w.openContacts("3mcircle22222");
    w.openContacts("3mcircle22222");
    const wins = useWindows.getState().wins;
    expect(wins).toHaveLength(1);
    expect(wins[0]).toMatchObject({ kind: "contacts", rkey: "3mcircle22222", pick: 2 });
  });
});

describe("close guards", () => {
  const open = (...ids: string[]) =>
    useWindows.setState({
      wins: ids.map((id, i) => ({ id, z: i + 1, min: false }) as never),
      nextZ: ids.length + 1,
      seq: 0,
    });
  const ids = () => useWindows.getState().wins.map((w) => w.id);
  const unregister: (() => void)[] = [];
  const guard = (id: string, ok: boolean | Error, release: () => void = () => {}) => {
    const fn = vi.fn(async () => {
      if (ok instanceof Error) throw ok;
      return ok ? release : (false as const);
    });
    unregister.push(registerCloseGuard(id, fn));
    return fn;
  };
  beforeEach(() => {
    unregister.splice(0).forEach((u) => u());
  });

  it("closes a window with no guard, and one whose guard saved", async () => {
    open("a", "b");
    const g = guard("b", true);
    expect(await closeWindowSaved("a")).toBe(true);
    expect(await closeWindowSaved("b")).toBe(true);
    expect(g).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual([]);
  });

  it("keeps a window open and brings it forward when its guard fails or throws", async () => {
    open("a", "b");
    guard("a", false);
    expect(await closeWindowSaved("a")).toBe(false);
    expect(ids()).toEqual(["a", "b"]);
    expect(useWindows.getState().wins.find((w) => w.id === "a")!.z).toBeGreaterThan(
      useWindows.getState().wins.find((w) => w.id === "b")!.z,
    );
    unregister.splice(0).forEach((u) => u());
    guard("a", new Error("offline"));
    expect(await closeWindowSaved("a")).toBe(false);
    expect(ids()).toEqual(["a", "b"]);
  });

  it("close all closes every window but the ones that could not save", async () => {
    open("a", "b", "c");
    guard("a", true);
    guard("b", false);
    expect(await closeAllSaved()).toBe(false);
    expect(ids()).toEqual(["b"]);
  });

  it("close all leaves a window opened while the guards ran", async () => {
    open("a");
    unregister.push(
      registerCloseGuard("a", async () => {
        useWindows.setState((s) => ({ wins: [...s.wins, { id: "late", z: 9, min: false } as never] }));
        return () => {};
      }),
    );
    expect(await closeAllSaved()).toBe(true);
    expect(ids()).toEqual(["late"]);
  });

  it("saves every window without closing any, and says whether all landed", async () => {
    open("a", "b");
    const a = guard("a", true);
    const b = guard("b", true);
    expect((await saveWindows()).ok).toBe(true);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(["a", "b"]);
    unregister.splice(0).forEach((u) => u());
    guard("a", true);
    guard("b", false);
    expect((await saveWindows()).ok).toBe(false);
    expect(ids()).toEqual(["a", "b"]);
  });

  it("stops asking a window once its guard is removed", async () => {
    open("a");
    const g = guard("a", false);
    unregister.splice(0).forEach((u) => u());
    expect(await closeWindowSaved("a")).toBe(true);
    expect(g).not.toHaveBeenCalled();
  });
});

describe("close guard batches", () => {
  const unregister: (() => void)[] = [];
  const open = (...ids: string[]) =>
    useWindows.setState({ wins: ids.map((id, i) => ({ id, z: i + 1, min: false }) as never), nextZ: ids.length + 1, seq: 0 });
  beforeEach(() => unregister.splice(0).forEach((u) => u()));

  it("keeps a window that saved locked until the slow ones are done, then closes and releases it", async () => {
    open("fast", "slow");
    const events: string[] = [];
    let finish!: () => void;
    unregister.push(registerCloseGuard("fast", async () => () => events.push("fast released")));
    unregister.push(
      registerCloseGuard("slow", () => new Promise((resolve) => { finish = () => resolve(() => events.push("slow released")); })),
    );
    const batch = closeAllSaved().then(() => events.push("batch done"));
    await Promise.resolve();
    expect(events).toEqual([]);
    finish();
    await batch;
    expect(events).toEqual(["fast released", "slow released", "batch done"]);
    expect(useWindows.getState().wins).toEqual([]);
  });

  it("unlocks windows that saved once a batch is cancelled, and keeps their drafts open", async () => {
    open("a", "b");
    const released = vi.fn();
    unregister.push(registerCloseGuard("a", async () => released));
    unregister.push(registerCloseGuard("b", async () => false));
    const saved = await saveWindows();
    expect(saved.ok).toBe(false);
    expect(released).not.toHaveBeenCalled();
    saved.release();
    expect(released).toHaveBeenCalledTimes(1);
    expect(useWindows.getState().wins).toHaveLength(2);
  });

  it("keeps a window locked after a failed batch only until the batch is decided", async () => {
    open("a", "b");
    const released = vi.fn();
    unregister.push(registerCloseGuard("a", async () => released));
    unregister.push(registerCloseGuard("b", async () => false));
    expect(await closeAllSaved()).toBe(false);
    expect(released).toHaveBeenCalledTimes(1);
    expect(useWindows.getState().wins.map((w) => w.id)).toEqual(["b"]);
  });
});

describe("asking close guards", () => {
  const unregister: (() => void)[] = [];
  const open = (...ids: string[]) =>
    useWindows.setState({ wins: ids.map((id, i) => ({ id, z: i + 1, min: false }) as never), nextZ: ids.length + 1, seq: 0 });
  beforeEach(() => unregister.splice(0).forEach((u) => u()));

  it("asks one window at a time", async () => {
    open("a", "b");
    const asked: string[] = [];
    const answers: ((ok: boolean) => void)[] = [];
    for (const id of ["a", "b"]) {
      unregister.push(
        registerCloseGuard(
          id,
          () =>
            new Promise((resolve) => {
              asked.push(id);
              answers.push((ok) => resolve(ok ? () => {} : false));
            }),
          { asks: true },
        ),
      );
    }
    const batch = closeAllSaved();
    await Promise.resolve();
    expect(asked).toEqual(["a"]);
    answers[0](true);
    await vi.waitFor(() => expect(asked).toEqual(["a", "b"]));
    answers[1](true);
    expect(await batch).toBe(true);
    expect(useWindows.getState().wins).toEqual([]);
  });

  it("stops asking after a refusal and keeps the rest open", async () => {
    open("a", "b", "c");
    const asked: string[] = [];
    for (const [id, ok] of [["a", false], ["b", true]] as const) {
      unregister.push(
        registerCloseGuard(
          id,
          async () => {
            asked.push(id);
            return ok ? () => {} : false;
          },
          { asks: true },
        ),
      );
    }
    expect(await closeAllSaved()).toBe(false);
    expect(asked).toEqual(["a"]);
    expect(useWindows.getState().wins.map((w) => w.id).sort()).toEqual(["a", "b"]);
  });

  it("asks a guard that was added while another prompt was open", async () => {
    open("a", "b");
    const asked: string[] = [];
    unregister.push(
      registerCloseGuard(
        "a",
        async () => {
          asked.push("a");
          // Window b gets unsaved typing while a's prompt is open.
          unregister.push(
            registerCloseGuard(
              "b",
              async () => {
                asked.push("b");
                return false;
              },
              { asks: true },
            ),
          );
          return () => {};
        },
        { asks: true },
      ),
    );
    expect(await closeAllSaved()).toBe(false);
    expect(asked).toEqual(["a", "b"]);
    expect(useWindows.getState().wins.map((w) => w.id)).toEqual(["b"]);
  });

  it("reports a refused prompt as cancelled, and a failed save as not", async () => {
    open("a");
    unregister.push(registerCloseGuard("a", async () => false, { asks: true }));
    expect(await saveWindows()).toMatchObject({ ok: false, cancelled: true });
    unregister.splice(0).forEach((u) => u());
    unregister.push(registerCloseGuard("a", async () => false));
    expect(await saveWindows()).toMatchObject({ ok: false, cancelled: false });
  });

  it("has no time limit", async () => {
    vi.useFakeTimers();
    try {
      open("a");
      let answer!: () => void;
      unregister.push(
        registerCloseGuard("a", () => new Promise((resolve) => (answer = () => resolve(() => {}))), { asks: true }),
      );
      const result = closeWindowSaved("a");
      await vi.advanceTimersByTimeAsync(20_000);
      answer();
      expect(await result).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("close guard timeout", () => {
  it("treats a guard that never settles as failed", async () => {
    vi.useFakeTimers();
    try {
      useWindows.setState({ wins: [{ id: "a", z: 1, min: false } as never], nextZ: 2, seq: 0 });
      let signal: AbortSignal | undefined;
      const un = registerCloseGuard("a", (s) => {
        signal = s;
        return new Promise<false>(() => {});
      });
      const result = closeWindowSaved("a");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await result).toBe(false);
      // The guard's signal aborts so it can unlock.
      expect(signal?.aborted).toBe(true);
      expect(useWindows.getState().wins).toHaveLength(1);
      un();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("leaving", () => {
  beforeEach(() => useWindows.setState({ wins: [], nextZ: 1, seq: 0, leaving: false }));

  it("refuses every open while an account is being left, and opens again after", () => {
    const w = useWindows.getState();
    const end = w.beginLeaving();
    w.openNotes();
    w.openSpace(space);
    w.openFolder(space, collection);
    w.revealRecord(space, "did:plc:owner", collection, "a");
    w.openSettings();
    w.openChat(space, "did:plc:peer");
    expect(useWindows.getState().wins).toEqual([]);
    end();
    w.openNotes();
    expect(useWindows.getState().wins.map((x) => x.id)).toEqual(["notes"]);
  });

  it("stays locked until the last of overlapping leaves has ended", () => {
    const w = useWindows.getState();
    const signOut = w.beginLeaving();
    const switching = w.beginLeaving();
    switching();
    switching();
    w.openNotes();
    expect(useWindows.getState().wins).toEqual([]);
    signOut();
    expect(useWindows.getState().leaving).toBe(false);
    w.openNotes();
    expect(useWindows.getState().wins).toHaveLength(1);
  });
});
