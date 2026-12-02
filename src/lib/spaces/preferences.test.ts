import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { XrpcError } from "./errors";

/** The fake host's preferences record in the home space. */
const host = new Map<string, { value: Record<string, unknown> }>();

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return {
    ...actual,
    putSpaceRecord: vi.fn(async (_f: unknown, input: { rkey: string; record: unknown }) => {
      host.set(input.rkey, { value: input.record as Record<string, unknown> });
      return { uri: `at://x/${input.rkey}`, cid: "c" };
    }),
    getRecord: vi.fn(async (_f: unknown, _h: unknown, params: { rkey: string }) => {
      const r = host.get(params.rkey);
      if (!r) throw new XrpcError(400, "InvalidRequest", "Could not locate record: at://x");
      return { uri: `at://x/${params.rkey}`, cid: "c", value: r.value };
    }),
  };
});
vi.mock("./home", async (orig) => {
  const actual = await orig<typeof import("./home")>();
  return {
    ...actual,
    withHomeSpace: async (_did: string, run: (ctx: { fetch: unknown; space: string }) => Promise<unknown>) =>
      run({ fetch: async () => new Response(), space: "at:space/did:plc:me/computer.spaces.home/self" }),
  };
});
vi.mock("./credential", () => ({
  getSpaceCredential: async () => ({ fetch: async () => new Response(), token: "t", key: {} }),
  forgetSpaceCredential: () => {},
}));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: async () => async () => new Response() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: async () => ({ pds: "https://pds.example" }) }));
vi.mock("@/stores/auth", () => ({ useActiveSession: () => null, useAuthStore: () => null }));

// Fake localStorage, shared across tabs.
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", {
  get length() {
    return stored.size;
  },
  key: (i: number) => [...stored.keys()][i] ?? null,
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, String(v)),
  removeItem: (k: string) => void stored.delete(k),
  clear: () => stored.clear(),
});

// Saves are rechecked later. These tests advance the clock manually.
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout"] }));
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const {
  DEFAULT_PREFERENCES,
  RECHECK_AFTER_MS,
  ignoreAccount,
  unignoreAccount,
  wroteOver,
  INVITE_REACHES,
  hideMessage,
  isHidden,
  isIgnored,
  isMuted,
  isRemovedChat,
  muteChat,
  preferencesFromRecord,
  preferencesRecord,
  pushMutedChats,
  readPreferences,
  removeChat,
  restoreChat,
  setInviteReach,
  stampAfter,
  unhideMessage,
} = await import("./preferences");
type Preferences = import("./preferences").Preferences;
const { PREFERENCES_COLLECTION } = await import("./home");

const CHAT_A = "at:space/did:plc:me/computer.spaces.chat/3lk2vqm4c7s2n";
const CHAT_B = "at:space/did:plc:them/computer.spaces.chat/3lk2vqm4c7s2o";
const MSG_A = `${CHAT_B}/did:plc:them/computer.spaces.message/3lk2vqm4c7s2p`;
const MSG_B = `${CHAT_B}/did:plc:them/computer.spaces.message/3lk2vqm4c7s2q`;

const full: Preferences = {
  inviteReach: "contacts",
  ignored: ["did:plc:spammer", "did:web:noisy.example"],
  mutedChats: [CHAT_A, CHAT_B],
  removedChats: [CHAT_B],
  hiddenMessages: [MSG_A, MSG_B],
  updatedAt: "2026-09-06T12:00:00.000Z",
};

describe("preferencesRecord", () => {
  it("writes every field, typed", () => {
    expect(preferencesRecord(full)).toEqual({
      $type: PREFERENCES_COLLECTION,
      inviteReach: "contacts",
      ignored: ["did:plc:spammer", "did:web:noisy.example"],
      mutedChats: [CHAT_A, CHAT_B],
      removedChats: [CHAT_B],
      hiddenMessages: [MSG_A, MSG_B],
      updatedAt: "2026-09-06T12:00:00.000Z",
    });
  });

  it("stamps a time when there is none yet", () => {
    const r = preferencesRecord({ ...DEFAULT_PREFERENCES });
    expect(r.inviteReach).toBe("anyone");
    expect(r.ignored).toEqual([]);
    expect(r.mutedChats).toEqual([]);
    expect(r.hiddenMessages).toEqual([]);
    expect(Number.isNaN(new Date(r.updatedAt).getTime())).toBe(false);
  });

  it("collapses repeats in the lists", () => {
    const r = preferencesRecord({
      ...full,
      ignored: ["did:plc:a", "did:plc:a", "did:plc:b"],
      mutedChats: [CHAT_A, CHAT_A],
      hiddenMessages: [MSG_A, MSG_A, MSG_B],
    });
    expect(r.ignored).toEqual(["did:plc:a", "did:plc:b"]);
    expect(r.mutedChats).toEqual([CHAT_A]);
    expect(r.hiddenMessages).toEqual([MSG_A, MSG_B]);
  });
});

describe("preferencesFromRecord", () => {
  it("round-trips what preferencesRecord wrote", () => {
    expect(preferencesFromRecord({ value: preferencesRecord(full) })).toEqual(full);
  });

  it("reads an empty or broken value as the defaults", () => {
    expect(preferencesFromRecord({ value: {} })).toEqual(DEFAULT_PREFERENCES);
    expect(preferencesFromRecord({ value: null })).toEqual(DEFAULT_PREFERENCES);
    expect(preferencesFromRecord({ value: "nope" })).toEqual(DEFAULT_PREFERENCES);
    expect(preferencesFromRecord({ value: undefined })).toEqual(DEFAULT_PREFERENCES);
  });

  it("treats a reach it does not know as the narrowest", () => {
    expect(preferencesFromRecord({ value: { inviteReach: "friends-of-friends" } }).inviteReach).toBe("nobody");
    expect(preferencesFromRecord({ value: { inviteReach: 3 } }).inviteReach).toBe("nobody");
    for (const reach of INVITE_REACHES) {
      expect(preferencesFromRecord({ value: { inviteReach: reach } }).inviteReach).toBe(reach);
    }
  });

  it("reads open, the reach with no request step, as itself", () => {
    expect(preferencesFromRecord({ value: { inviteReach: "open" } }).inviteReach).toBe("open");
    expect(preferencesRecord({ ...full, inviteReach: "open" }).inviteReach).toBe("open");
  });

  it("drops entries that are not strings and collapses repeats", () => {
    const p = preferencesFromRecord({
      value: {
        ignored: ["did:plc:a", 7, null, { did: "x" }, "did:plc:a", " ", "did:plc:b"],
        mutedChats: [CHAT_A, false, CHAT_A, CHAT_B],
        hiddenMessages: [MSG_A, 1, MSG_A, "", MSG_B],
      },
    });
    expect(p.ignored).toEqual(["did:plc:a", "did:plc:b"]);
    expect(p.mutedChats).toEqual([CHAT_A, CHAT_B]);
    expect(p.hiddenMessages).toEqual([MSG_A, MSG_B]);
  });

  it("reads a list that is not an array as empty", () => {
    const p = preferencesFromRecord({
      value: { ignored: "did:plc:a", mutedChats: { a: 1 }, hiddenMessages: MSG_A },
    });
    expect(p.ignored).toEqual([]);
    expect(p.mutedChats).toEqual([]);
    expect(p.hiddenMessages).toEqual([]);
  });

  it("keeps updatedAt only when it is a non-empty string", () => {
    expect(preferencesFromRecord({ value: { updatedAt: "" } })).not.toHaveProperty("updatedAt");
    expect(preferencesFromRecord({ value: { updatedAt: 12 } })).not.toHaveProperty("updatedAt");
    expect(preferencesFromRecord({ value: { updatedAt: "2026-09-06T12:00:00.000Z" } }).updatedAt).toBe(
      "2026-09-06T12:00:00.000Z",
    );
  });
});

describe("a record from before the at:space/ form", () => {
  it("reads muted, removed and hidden URIs in the new form, and writes them so", () => {
    const old = (u: string) => u.replace(/^at:space\/([^/]+)\//, "at://$1/space/");
    const read = preferencesFromRecord({
      value: { ...preferencesRecord(full), mutedChats: full.mutedChats.map(old), removedChats: full.removedChats.map(old), hiddenMessages: full.hiddenMessages.map(old) },
    });
    expect(read.mutedChats).toEqual(full.mutedChats);
    expect(read.removedChats).toEqual(full.removedChats);
    expect(read.hiddenMessages).toEqual(full.hiddenMessages);
    expect(isMuted(read, CHAT_A)).toBe(true);
    expect(JSON.stringify(preferencesRecord(read))).not.toContain("/space/");
  });
});

describe("isMuted, isIgnored and isHidden", () => {
  it("answer from the lists", () => {
    expect(isMuted(full, CHAT_A)).toBe(true);
    expect(isMuted(full, "at:space/did:plc:other/computer.spaces.chat/x")).toBe(false);
    expect(isIgnored(full, "did:plc:spammer")).toBe(true);
    expect(isIgnored(full, "did:plc:friend")).toBe(false);
    expect(isHidden(full, MSG_A)).toBe(true);
    expect(isHidden(full, `${CHAT_B}/did:plc:them/computer.spaces.message/other`)).toBe(false);
  });

  it("are false for the defaults", () => {
    expect(isMuted(DEFAULT_PREFERENCES, CHAT_A)).toBe(false);
    expect(isIgnored(DEFAULT_PREFERENCES, "did:plc:anyone")).toBe(false);
    expect(isHidden(DEFAULT_PREFERENCES, MSG_A)).toBe(false);
  });

  it("reads a record written before hiddenMessages existed as hiding nothing", () => {
    const old = preferencesFromRecord({
      value: { inviteReach: "anyone", ignored: [], mutedChats: [CHAT_A], updatedAt: "2026-09-06T12:00:00.000Z" },
    });
    expect(old.hiddenMessages).toEqual([]);
    expect(preferencesRecord(old).hiddenMessages).toEqual([]);
  });
});

describe("a reach this app does not know", () => {
  it("reads as nobody and is written back as it was", () => {
    const p = preferencesFromRecord({ value: { inviteReach: "followers" } });
    expect(p.inviteReach).toBe("nobody");
    expect(preferencesRecord(p).inviteReach).toBe("followers");
    // A missing reach is still the default.
    expect(preferencesFromRecord({ value: {} }).inviteReach).toBe("anyone");
  });

  it("keeps an empty reach as it was written", () => {
    const p = preferencesFromRecord({ value: { inviteReach: "" } });
    expect(p.inviteReach).toBe("nobody");
    expect(preferencesRecord(p).inviteReach).toBe("");
  });

  it("is replaced by nobody picked here, though nobody is what it already shows", async () => {
    host.set("self", { value: { inviteReach: "followers" } });
    const after = await setInviteReach("did:plc:me", "nobody");
    expect(after.reachAsWritten).toBeUndefined();
    expect(host.get("self")?.value.inviteReach).toBe("nobody");
    host.clear();
  });

  it("is replaced when it was empty and nobody is picked here", async () => {
    host.set("self", { value: { inviteReach: "" } });
    await setInviteReach("did:plc:me", "nobody");
    expect(host.get("self")?.value.inviteReach).toBe("nobody");
    host.clear();
  });
});

describe("DEFAULT_PREFERENCES", () => {
  it("lets anyone reach you, with nothing blocked, muted or hidden", () => {
    expect(DEFAULT_PREFERENCES).toEqual({
      inviteReach: "anyone",
      ignored: [],
      mutedChats: [],
      removedChats: [],
      hiddenMessages: [],
    });
    expect(INVITE_REACHES).toEqual(["anyone", "contacts", "nobody", "open"]);
  });
});

describe("hideMessage and unhideMessage", () => {
  const DID = "did:plc:me";
  beforeEach(() => host.clear());

  it("write the URI into the record, once, and read it back", async () => {
    const first = await hideMessage(DID, MSG_A);
    expect(first.hiddenMessages).toEqual([MSG_A]);
    expect(host.get("self")?.value.hiddenMessages).toEqual([MSG_A]);
    // Hiding it again does not write.
    const again = await hideMessage(DID, MSG_A);
    expect(again.hiddenMessages).toEqual([MSG_A]);
    await hideMessage(DID, MSG_B);
    const read = await readPreferences(DID);
    expect(read.hiddenMessages).toEqual([MSG_A, MSG_B]);
    expect(isHidden(read, MSG_A)).toBe(true);
    // The rest of the record is unchanged.
    expect(read.inviteReach).toBe("anyone");
    expect(read.ignored).toEqual([]);
    expect(read.mutedChats).toEqual([]);
  });

  it("take the URI out again, leaving the others", async () => {
    await hideMessage(DID, MSG_A);
    await hideMessage(DID, MSG_B);
    const after = await unhideMessage(DID, MSG_A);
    expect(after.hiddenMessages).toEqual([MSG_B]);
    expect((await readPreferences(DID)).hiddenMessages).toEqual([MSG_B]);
    // Unhiding something not hidden does nothing.
    expect((await unhideMessage(DID, MSG_A)).hiddenMessages).toEqual([MSG_B]);
  });

  it("keep changes made in the same moment, in order", async () => {
    await Promise.all([hideMessage(DID, MSG_A), hideMessage(DID, MSG_B)]);
    expect((await readPreferences(DID)).hiddenMessages).toEqual([MSG_A, MSG_B]);
  });
});

describe("a change another device wrote over", () => {
  const DID = "did:plc:me";
  beforeEach(() => host.clear());

  /** A save from another device, based on a read from before our save. */
  function theirs(from: Record<string, unknown> | undefined, change: Partial<Preferences>) {
    const read = from ? preferencesFromRecord({ value: from }) : { ...DEFAULT_PREFERENCES };
    const at = new Date(Date.parse(String(from?.updatedAt ?? "2026-01-01T00:00:00.000Z")) + 5).toISOString();
    host.set("self", {
      value: {
        ...preferencesRecord({
          ...read,
          ...change,
          updatedAt: at,
          write: `theirs-${at}`,
          seen: read.write ? [...(read.seen ?? []), read.write] : [],
        }),
      },
    });
  }

  it("is made again on top of what it wrote, keeping both", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    // Read before the block was saved, written after.
    theirs(before, { mutedChats: [CHAT_A] });
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    const now = await readPreferences(DID);
    expect(isIgnored(now, "did:plc:spammer")).toBe(true);
    expect(isMuted(now, CHAT_A)).toBe(true);
    expect(isHidden(now, MSG_A)).toBe(true);
  });

  it("is caught on the second look when the other write is slow", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    theirs(before, { mutedChats: [CHAT_A] });
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(true);
  });

  it("is not made again when the other device saw it and undid it", async () => {
    await ignoreAccount(DID, "did:plc:spammer");
    theirs(host.get("self")!.value, { ignored: [] });
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0] + RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
  });

  it("is not made again when undone here", async () => {
    await ignoreAccount(DID, "did:plc:spammer");
    await unignoreAccount(DID, "did:plc:spammer");
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0] + RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
  });

  it("writes seen from the record it read", async () => {
    await hideMessage(DID, MSG_A);
    const first = String(host.get("self")!.value.write);
    await hideMessage(DID, MSG_B);
    const second = String(host.get("self")!.value.write);
    expect(second).not.toBe(first);
    await unhideMessage(DID, MSG_B);
    expect(host.get("self")!.value.seen).toEqual([first, second]);
  });

  it("is made again when the other device saved twice before the check", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    theirs(before, { mutedChats: [CHAT_A] });
    theirs(host.get("self")!.value, { mutedChats: [CHAT_A, CHAT_B] });
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(true);
  });

  it("is not made again when undone here after the other device dropped it", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    theirs(before, { mutedChats: [CHAT_A] });
    // Already absent, so nothing is written, but it is still the latest change.
    await unignoreAccount(DID, "did:plc:spammer");
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0] + RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
  });

  it("keeps checking after a check that failed", async () => {
    const client = await import("./client");
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    theirs(before, { mutedChats: [CHAT_A] });
    // The hide's recheck and the block's, both at the first delay.
    vi.mocked(client.getRecord)
      .mockRejectedValueOnce(new XrpcError(502, "UpstreamFailure", "down"))
      .mockRejectedValueOnce(new XrpcError(502, "UpstreamFailure", "down"));
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(true);
  });

  it("is not made again when another tab undid it", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    theirs(before, { mutedChats: [CHAT_A] });
    // Another tab's unblock, which had nothing to write.
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      if (k.endsWith("ignored did:plc:spammer")) localStorage.setItem(k, "another-tab");
    }
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0] + RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
  });

  it("keeps checking a hide repeated when it was already so", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await hideMessage(DID, MSG_A);
    theirs({ ...before, hiddenMessages: [] , write: "older", seen: [] }, { mutedChats: [CHAT_A] });
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    expect(isHidden(await readPreferences(DID), MSG_A)).toBe(true);
  });

  it("is not made again once another tab's newer mark is cleared", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    theirs(before, { mutedChats: [CHAT_A] });
    for (const k of [...stored.keys()]) if (k.endsWith("ignored did:plc:spammer")) stored.delete(k);
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0] + RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
  });

  it("lets stand an undo by a device that made the same change on its own", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    // The other device also blocked, without seeing our save...
    theirs(before, { ignored: ["did:plc:spammer"] });
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    // ...then unblocked, based on its own block.
    theirs(host.get("self")!.value, { ignored: [] });
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
  });

  it("keeps checking when storage is full", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await ignoreAccount(DID, "did:plc:spammer");
    setItem.mockRestore();
    theirs(before, { mutedChats: [CHAT_A] });
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(true);
  });

  it("gives way to another tab's later mark after storage was full", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await ignoreAccount(DID, "did:plc:spammer");
    setItem.mockRestore();
    theirs(before, { mutedChats: [CHAT_A] });
    stored.set("computer.spaces.preferences.latest did:plc:me ignored did:plc:spammer", "another-tab");
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0] + RECHECK_AFTER_MS[1]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(false);
  });

  it("leaves other changes' checks alone", async () => {
    await hideMessage(DID, MSG_A);
    const before = { ...host.get("self")!.value };
    await ignoreAccount(DID, "did:plc:spammer");
    theirs(before, {});
    await unignoreAccount(DID, "did:plc:other");
    await vi.advanceTimersByTimeAsync(RECHECK_AFTER_MS[0]);
    expect(isIgnored(await readPreferences(DID), "did:plc:spammer")).toBe(true);
  });
});

describe("wroteOver", () => {
  const OURS = "w-ours";
  const AT = "2026-11-24T12:00:00.000Z";
  it("is false for our own record, or one that lists it in seen", () => {
    expect(wroteOver({ ...DEFAULT_PREFERENCES, updatedAt: AT, write: OURS }, [OURS])).toBe(false);
    expect(wroteOver({ ...DEFAULT_PREFERENCES, updatedAt: AT, write: "w2", seen: ["w0", OURS] }, [OURS])).toBe(false);
    // Based on the first save of the change, not the re-applied one.
    expect(wroteOver({ ...DEFAULT_PREFERENCES, updatedAt: AT, write: "w3", seen: [OURS] }, [OURS, "repair"])).toBe(false);
  });
  it("is true for one whose seen lacks it, even with the same stamp, or that says nothing", () => {
    expect(wroteOver({ ...DEFAULT_PREFERENCES, updatedAt: AT, write: "w2", seen: ["w0", "w1"] }, [OURS])).toBe(true);
    expect(wroteOver({ ...DEFAULT_PREFERENCES, updatedAt: AT }, [OURS])).toBe(true);
  });
});

describe("removeChat and restoreChat", () => {
  const DID = "did:plc:me";
  beforeEach(() => host.clear());

  it("mark a chat removed and unmuted, once, and clear the mark again", async () => {
    await muteChat(DID, CHAT_A);
    const removed = await removeChat(DID, CHAT_A);
    expect(isRemovedChat(removed, CHAT_A)).toBe(true);
    expect(isMuted(removed, CHAT_A)).toBe(false);
    expect(host.get("self")?.value.removedChats).toEqual([CHAT_A]);
    expect((await removeChat(DID, CHAT_A)).removedChats).toEqual([CHAT_A]);
    const restored = await restoreChat(DID, CHAT_A);
    // A full list drops its oldest entry to make room.
    const many = Array.from({ length: 1000 }, (_, i) => `at:space/did:plc:x/computer.spaces.chat/k${i}`);
    host.set("self", { value: { ...preferencesRecord({ ...DEFAULT_PREFERENCES, removedChats: many }) } });
    const full = await removeChat(DID, CHAT_B);
    expect(full.removedChats).toHaveLength(1000);
    expect(full.removedChats.at(-1)).toBe(CHAT_B);
    expect(full.removedChats).not.toContain(many[0]);
    host.clear();
    expect(isRemovedChat(restored, CHAT_A)).toBe(false);
    expect((await readPreferences(DID)).removedChats).toEqual([]);
  });
});

describe("stampAfter", () => {
  const now = Date.parse("2026-11-18T12:00:00.000Z");
  it("is now when the last save is older", () => {
    expect(stampAfter("2026-11-18T11:00:00.000Z", now)).toBe("2026-11-18T12:00:00.000Z");
    expect(stampAfter(undefined, now)).toBe("2026-11-18T12:00:00.000Z");
  });

  it("is just after the last save when this clock is behind it", () => {
    expect(stampAfter("2026-11-18T12:05:00.000Z", now)).toBe("2026-11-18T12:05:00.001Z");
    expect(stampAfter("2026-11-18T12:00:00.000Z", now)).toBe("2026-11-18T12:00:00.001Z");
  });
});

describe("pushMutedChats", () => {
  it("covers muted chats and chats taken off the list or left", () => {
    const p = { ...DEFAULT_PREFERENCES, mutedChats: ["at://a"], removedChats: ["at://b", "at://a", "at://c"] };
    expect(pushMutedChats(p)).toEqual(["at://a", "at://b", "at://c"]);
  });

  it("is not cut to the syncer's cap, so a list past it closes the filter", () => {
    const muted = Array.from({ length: 1000 }, (_, i) => `at://m${i}`);
    const p = { ...DEFAULT_PREFERENCES, mutedChats: muted, removedChats: ["at://gone"] };
    expect(pushMutedChats(p)).toHaveLength(1001);
  });
});
