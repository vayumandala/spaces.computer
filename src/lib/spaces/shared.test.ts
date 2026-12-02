/**
 * Shared calendars and lists: name and mount records, and creating one
 * against a fake host, including cleanup of a partly created space.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceAccessState, SpaceRecord } from "@/lib/hooks/use-spaces";
import type { SessionFetch } from "./credential";
import { XrpcError } from "./errors";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return {
    ...actual,
    createSpace: vi.fn(),
    deleteSpace: vi.fn(),
    deleteSpaceRecord: vi.fn(),
    getRecord: vi.fn(),
    listMembers: vi.fn(),
    listAllMembers: vi.fn(),
    addMember: vi.fn(),
    readRepoRecords: vi.fn(),
    putMember: vi.fn(),
    putSpaceRecord: vi.fn(),
    removeMember: vi.fn(),
  };
});
vi.mock("./home", async (orig) => {
  const actual = await orig<typeof import("./home")>();
  return { ...actual, withHomeSpace: vi.fn(), readHomeRecords: vi.fn() };
});
vi.mock("./live", () => ({ sendInvite: vi.fn(), notifyMemberRemoved: vi.fn() }));
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn(), forgetSpaceCredential: vi.fn() }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("@/stores/auth", () => ({ useActiveSession: () => null, useAuthStore: () => null }));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { getSpaceCredential } from "./credential";
import { resolveIdentity } from "@/lib/identity/resolve";
import { spacePointerKey } from "./chat";
import {
  createSpace,
  deleteSpace,
  deleteSpaceRecord,
  getRecord,
  addMember,
  listAllMembers,
  listMembers,
  putMember,
  putSpaceRecord,
  readRepoRecords,
  removeMember,
  type SpaceMember,
} from "./client";
import { MOUNT_COLLECTION, homeReadError, homeSpaceUri, readHomeRecords, withHomeSpace } from "./home";
import { notifyMemberRemoved, sendInvite } from "./live";
import {
  ABOUT_COLLECTION,
  CALENDAR_TYPE,
  LIST_TYPE,
  MAX_NAME_GRAPHEMES,
  cleanName,
  createShared,
  acceptShared,
  addPeople,
  removePerson,
  endShared,
  leaveShared,
  listMounts,
  spaceListKey,
  listPeople,
  mountFromRecord,
  movableVersions,
  nameFromRecords,
  recordUriIn,
  renameShared,
  sharedKindOfType,
  sharedSpaceOf,
  startAdding,
} from "./shared";
import { hiddenVolumes } from "./leftovers";
import { dateToTid } from "./tid";
import { parseAtIdentifier } from "./uri";

const OWNER = "did:plc:abc123";
const PRIYA = "did:plc:priya456";
const SAM = "did:plc:sam789";
const SKEY = "3mabcdefghij2";
const CALENDAR = `at:space/${OWNER}/computer.spaces.calendar/${SKEY}`;
const LIST = `at:space/${OWNER}/computer.spaces.list/${SKEY}`;
const CHAT = `at:space/${OWNER}/computer.spaces.chat/${SKEY}`;
const FOLDER = `at:space/${OWNER}/computer.spaces.folder/${SKEY}`;
const HOME = `at:space/${OWNER}/computer.spaces.home/self`;
const EVENT_IN_CALENDAR = `${CALENDAR}/${PRIYA}/computer.spaces.event/3mabcdefghik2`;
const CREATED = "2026-10-01T12:00:00.000Z";

describe("sharedKindOfType", () => {
  it("names the three shared space types", () => {
    expect(sharedKindOfType(CALENDAR_TYPE)).toBe("calendar");
    expect(sharedKindOfType("computer.spaces.calendar")).toBe("calendar");
    expect(sharedKindOfType(LIST_TYPE)).toBe("list");
    expect(sharedKindOfType("computer.spaces.list")).toBe("list");
    expect(sharedKindOfType("computer.spaces.folder")).toBe("folder");
  });

  it("is null for every other space type", () => {
    for (const type of [
      "computer.spaces.chat",
      "computer.spaces.home",
      "com.example.calendar",
      "computer.spaces.calendar.v2",
      "Computer.Spaces.Calendar",
      "",
    ]) {
      expect(sharedKindOfType(type)).toBeNull();
    }
  });
});

describe("sharedSpaceOf", () => {
  it("reads a shared calendar and a shared list", () => {
    expect(sharedSpaceOf(CALENDAR)).toEqual({ uri: CALENDAR, authority: OWNER, skey: SKEY, kind: "calendar" });
    expect(sharedSpaceOf(LIST)).toEqual({ uri: LIST, authority: OWNER, skey: SKEY, kind: "list" });
    const folder = `at:space/${OWNER}/computer.spaces.folder/${SKEY}`;
    expect(sharedSpaceOf(folder)).toEqual({ uri: folder, authority: OWNER, skey: SKEY, kind: "folder" });
  });

  it("gives the canonical URI for a collapsed, padded or trailing-slash form", () => {
    expect(sharedSpaceOf(`at:/${OWNER}/space/computer.spaces.calendar/${SKEY}/`)?.uri).toBe(CALENDAR);
    expect(sharedSpaceOf(`  ${LIST}  `)?.uri).toBe(LIST);
  });

  it("keeps a handle authority as written, for the caller to resolve", () => {
    expect(sharedSpaceOf(`at:space/priya.example.com/computer.spaces.calendar/${SKEY}`)).toEqual({
      uri: `at:space/priya.example.com/computer.spaces.calendar/${SKEY}`,
      authority: "priya.example.com",
      skey: SKEY,
      kind: "calendar",
    });
  });

  it("is null for any other space, a record inside one, or anything that is not a space", () => {
    expect(sharedSpaceOf(CHAT)).toBeNull();
    expect(sharedSpaceOf(HOME)).toBeNull();
    expect(sharedSpaceOf(EVENT_IN_CALENDAR)).toBeNull();
    expect(sharedSpaceOf(`at://${OWNER}/computer.spaces.calendar/${SKEY}`)).toBeNull();
    expect(sharedSpaceOf(`at://${OWNER}`)).toBeNull();
    expect(sharedSpaceOf(`https://atproto.at/uri/${CALENDAR}`)).toBeNull();
    expect(sharedSpaceOf("")).toBeNull();
  });
});

describe("cleanName", () => {
  it("trims and folds every run of whitespace to one space", () => {
    expect(cleanName("  Family   dinners  ")).toBe("Family dinners");
    expect(cleanName("Climbing\tcrew\n\nSundays")).toBe("Climbing crew Sundays");
    expect(cleanName(" Groceries　")).toBe("Groceries");
  });

  it("is empty for a name of nothing but whitespace", () => {
    expect(cleanName("")).toBe("");
    expect(cleanName("   \n\t ")).toBe("");
  });

  it("keeps a name of exactly the cap whole", () => {
    expect(MAX_NAME_GRAPHEMES).toBe(64);
    const name = "a".repeat(MAX_NAME_GRAPHEMES);
    expect(cleanName(name)).toBe(name);
  });

  it("cuts a longer name to the cap", () => {
    expect(cleanName("b".repeat(100))).toBe("b".repeat(64));
  });

  it("counts graphemes, not code units, and never splits one", () => {
    // An e and a combining acute: one grapheme, two code units.
    const accented = "é";
    expect(cleanName(accented.repeat(64))).toBe(accented.repeat(64));
    expect(cleanName(accented.repeat(65))).toBe(accented.repeat(64));
    // A Hangul syllable written as three jamo: one grapheme, three code points.
    const syllable = "각";
    expect(cleanName(syllable.repeat(70))).toBe(syllable.repeat(64));
  });

  it("counts toward the cap after folding whitespace", () => {
    // 142 characters as typed, 62 after collapsing whitespace.
    const words = Array.from({ length: 21 }, () => "ab");
    expect(cleanName(words.join("     "))).toBe(words.join(" "));
  });

  it("drops a space the cut leaves at the end", () => {
    expect(cleanName(`${"a".repeat(63)} and more words`)).toBe("a".repeat(63));
  });

  // The about, mount and circle lexicons limit names to 64 graphemes and
  // 640 bytes. 64 long grapheme clusters exceed 640 bytes.
  it("keeps a name within the record's 640-byte limit", () => {
    // One grapheme: an a and ten combining acutes, 21 bytes.
    const heavy = `a${"́".repeat(10)}`;
    const out = cleanName(heavy.repeat(64));
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(640);
  });
});

describe("nameFromRecords", () => {
  function about(over: Partial<SpaceRecord>): SpaceRecord {
    return {
      collection: ABOUT_COLLECTION,
      rkey: "self",
      cid: null,
      rev: SKEY,
      author: OWNER,
      value: { $type: ABOUT_COLLECTION, name: "Family", createdAt: CREATED },
      ...over,
    };
  }

  it("reads the owner's about record", () => {
    expect(nameFromRecords([about({})], OWNER)).toBe("Family");
  });

  it("ignores the same record in anyone else's repo, wherever it comes in the list", () => {
    const forged = about({ author: PRIYA, value: { $type: ABOUT_COLLECTION, name: "Priya's now", createdAt: CREATED } });
    expect(nameFromRecords([forged], OWNER)).toBeNull();
    expect(nameFromRecords([forged, about({})], OWNER)).toBe("Family");
    expect(nameFromRecords([about({}), forged], OWNER)).toBe("Family");
  });

  it("ignores the owner's records under another key or in another collection", () => {
    expect(nameFromRecords([about({ rkey: "3mabcdefghik2" })], OWNER)).toBeNull();
    expect(nameFromRecords([about({ collection: "computer.spaces.event" })], OWNER)).toBeNull();
    expect(nameFromRecords([about({ collection: MOUNT_COLLECTION })], OWNER)).toBeNull();
  });

  it("trims the name, and skips one that is blank or not a string", () => {
    expect(nameFromRecords([about({ value: { name: "  Family  " } })], OWNER)).toBe("Family");
    expect(nameFromRecords([about({ value: { name: "   " } })], OWNER)).toBeNull();
    expect(nameFromRecords([about({ value: { name: 42 } })], OWNER)).toBeNull();
    expect(nameFromRecords([about({ value: {} })], OWNER)).toBeNull();
    expect(nameFromRecords([about({ value: null })], OWNER)).toBeNull();
    expect(nameFromRecords([about({ value: "Family" })], OWNER)).toBeNull();
  });

  it("is null when there are no records", () => {
    expect(nameFromRecords([], OWNER)).toBeNull();
  });
});

describe("mountFromRecord", () => {
  it("reads a mount of a shared calendar", () => {
    const rkey = spacePointerKey(CALENDAR);
    expect(
      mountFromRecord({
        rkey,
        value: { $type: MOUNT_COLLECTION, space: CALENDAR, name: "Family", createdAt: CREATED },
      }),
    ).toEqual({ rkey, space: CALENDAR, kind: "calendar", owner: OWNER, name: "Family", createdAt: CREATED });
  });

  it("reads a mount of someone else's list, owned by whoever owns the space", () => {
    const space = `at:space/${PRIYA}/computer.spaces.list/${SKEY}`;
    const m = mountFromRecord({ rkey: "k", value: { space, createdAt: CREATED } });
    expect(m).toEqual({ rkey: "k", space, kind: "list", owner: PRIYA, createdAt: CREATED });
    expect(m).not.toHaveProperty("name");
  });

  it("gives the space in its canonical form", () => {
    const m = mountFromRecord({
      rkey: "k",
      value: { space: `at:/${OWNER}/space/computer.spaces.calendar/${SKEY}/`, createdAt: CREATED },
    });
    expect(m?.space).toBe(CALENDAR);
  });

  it("trims the remembered name and leaves out one that is blank or not a string", () => {
    const named = (name: unknown) => mountFromRecord({ rkey: "k", value: { space: CALENDAR, name, createdAt: CREATED } });
    expect(named("  Family  ")?.name).toBe("Family");
    expect(named("   ")).not.toHaveProperty("name");
    expect(named(7)).not.toHaveProperty("name");
  });

  it("dates an undated mount by a TID key, else leaves the date empty", () => {
    const when = new Date("2026-10-01T12:00:00.000Z");
    expect(mountFromRecord({ rkey: dateToTid(when), value: { space: CALENDAR } })?.createdAt).toBe(when.toISOString());
    expect(mountFromRecord({ rkey: spacePointerKey(CALENDAR), value: { space: CALENDAR } })?.createdAt).toBe("");
    expect(mountFromRecord({ rkey: "k", value: { space: CALENDAR, createdAt: 1759320000000 } })?.createdAt).toBe("");
  });

  it("reads a mount of a space of any other type, owned by whoever owns it", () => {
    const space = `at:space/${PRIYA}/com.example.other/self`;
    expect(mountFromRecord({ rkey: "k", value: { space, createdAt: CREATED } })).toEqual({
      rkey: "k",
      space,
      kind: "space",
      owner: PRIYA,
      createdAt: CREATED,
    });
  });

  it("drops a mount of a chat, a home space, or no space", () => {
    for (const space of [CHAT, HOME, EVENT_IN_CALENDAR, `at://${OWNER}`, "https://example.com", "", 42, null, undefined]) {
      expect(mountFromRecord({ rkey: "k", value: { space, createdAt: CREATED } })).toBeNull();
    }
  });

  it("drops a mount whose owner is a handle, not a DID", () => {
    const space = `at:space/priya.example.com/computer.spaces.calendar/${SKEY}`;
    expect(mountFromRecord({ rkey: "k", value: { space, createdAt: CREATED } })).toBeNull();
  });

  it("drops a value that is not an object", () => {
    expect(mountFromRecord({ rkey: "k", value: null })).toBeNull();
    expect(mountFromRecord({ rkey: "k", value: CALENDAR })).toBeNull();
    expect(mountFromRecord({ rkey: "k", value: [CALENDAR] })).toBeNull();
  });
});

describe("spaceListKey", () => {
  it("keeps the key a calendar, list or folder always had", () => {
    expect(spaceListKey(CALENDAR)).toBe(spacePointerKey(CALENDAR));
  });

  it("tells apart spaces of other types that a short key would mix up", () => {
    const keys = [
      `at:space/${OWNER}/com.example.board/self`,
      `at:space/${OWNER}/org.example.board/self`,
      `at:space/${OWNER}/com.example.board/games.self`,
      `at:space/${OWNER}/com.example.board.games/self`,
      `at:space/${OWNER}/calendar.a.b/self`,
    ].map(spaceListKey);
    expect(new Set(keys).size).toBe(5);
    // Dots in a did:web owner and in the key do not produce the same key.
    expect(spaceListKey("at:space/did:web:b.c/com.x.board/a")).not.toBe(
      spaceListKey("at:space/did:web:c/com.x.board/a.b"),
    );
    // A long one fits a record key.
    expect(spaceListKey(`at:space/${OWNER}/com.x.board/${"k".repeat(500)}`)).toMatch(/^spacecut:.{494}~[0-9a-f]{8}$/);
    // A key that looks like a type plus a key stays distinct.
    expect(keys).not.toContain(spaceListKey(`at:space/${OWNER}/computer.spaces.calendar/a.b:self`));
  });
});

describe("recordUriIn", () => {
  it("places a record inside the space under its writer, and parses back", () => {
    const uri = recordUriIn(CALENDAR, PRIYA, "computer.spaces.event", "3mabcdefghik2");
    expect(uri).toBe(EVENT_IN_CALENDAR);
    const parsed = parseAtIdentifier(uri);
    expect(parsed.kind).toBe("space-record");
    if (parsed.kind !== "space-record") return;
    expect(parsed.space).toBe(CALENDAR);
    expect(parsed.author.raw).toBe(PRIYA);
    expect(parsed.collection).toBe("computer.spaces.event");
    expect(parsed.rkey).toBe("3mabcdefghik2");
  });
});

// ---- against a fake host ----------------------------------------------------

interface Written {
  space: string;
  repo: string;
  collection: string;
  rkey: string;
  record: unknown;
}

/** The fake host's records, by location. */
const host = new Map<string, Written>();
const placeOf = (w: Pick<Written, "space" | "repo" | "collection" | "rkey">) =>
  `${w.space} ${w.repo} ${w.collection} ${w.rkey}`;
const seed = (w: Written) => void host.set(placeOf(w), w);
const recordAt = (space: string, repo: string, collection: string, rkey: string) =>
  host.get(placeOf({ space, repo, collection, rkey }))?.record as Record<string, unknown> | undefined;

/** Records written to a collection, in order. */
const writesTo = (collection: string) =>
  vi.mocked(putSpaceRecord).mock.calls.map(([, input]) => input).filter((w) => w.collection === collection);
const membersPut = () => vi.mocked(putMember).mock.calls.map(([, m]) => m);

/** Create a shared space that fails, run out the delete retries, and return the error. */
async function thrownBy(...args: Parameters<typeof createShared>): Promise<unknown> {
  const thrown = createShared(...args).then(
    () => undefined,
    (e: unknown) => e,
  );
  await vi.runAllTimersAsync();
  return thrown;
}

/** The session fetch returned by the fake sign-in. */
const sessionFetch: SessionFetch = async () => new Response();

beforeEach(() => {
  vi.resetAllMocks();
  host.clear();
  vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
  vi.mocked(createSpace).mockResolvedValue({ uri: CALENDAR });
  vi.mocked(putSpaceRecord).mockImplementation(async (_f, input) => {
    host.set(placeOf(input), input);
    return { uri: recordUriIn(input.space, input.repo, input.collection, input.rkey), cid: "bafyreicid" };
  });
  vi.mocked(getRecord).mockImplementation(async (_f, _host, at) => {
    const value = recordAt(at.space, at.repo, at.collection, at.rkey);
    if (!value) throw new XrpcError(400, "RecordNotFound", "Could not locate record");
    return { uri: recordUriIn(at.space, at.repo, at.collection, at.rkey), cid: "bafyreicid", value };
  });
  vi.mocked(putMember).mockResolvedValue(undefined);
  vi.mocked(deleteSpace).mockResolvedValue(undefined);
  vi.mocked(sendInvite).mockResolvedValue(undefined);
  vi.mocked(withHomeSpace).mockImplementation(async (did, run) => run({ fetch: sessionFetch, space: homeSpaceUri(did) }));
  vi.mocked(readHomeRecords).mockImplementation(async (did) =>
    [...host.values()]
      .filter((w) => w.space === homeSpaceUri(did) && w.repo === did)
      .map((w) => ({ collection: w.collection, rkey: w.rkey, cid: null, rev: "", value: w.record })),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createShared", () => {
  it("makes the space, names it, adds each person once, remembers it and invites them", async () => {
    const out = await createShared(OWNER, "calendar", "  Family   dinners ", [PRIYA, SAM, PRIYA, OWNER]);
    expect(out).toEqual({ space: CALENDAR, notInvited: [] });
    expect(createSpace).toHaveBeenCalledWith(sessionFetch, { type: CALENDAR_TYPE, policy: { kind: "members", publishMembers: true } });
    expect(writesTo(ABOUT_COLLECTION)).toEqual([
      {
        space: CALENDAR,
        repo: OWNER,
        collection: ABOUT_COLLECTION,
        rkey: "self",
        record: { $type: ABOUT_COLLECTION, name: "Family dinners", createdAt: expect.any(String) },
      },
    ]);
    // The owner is not added as a member, and duplicates are added once.
    expect(membersPut()).toEqual([
      { space: CALENDAR, did: PRIYA, read: true, write: true },
      { space: CALENDAR, did: SAM, read: true, write: true },
    ]);
    expect(writesTo(MOUNT_COLLECTION)).toEqual([
      {
        space: homeSpaceUri(OWNER),
        repo: OWNER,
        collection: MOUNT_COLLECTION,
        rkey: spacePointerKey(CALENDAR),
        record: { $type: MOUNT_COLLECTION, space: CALENDAR, name: "Family dinners", createdAt: expect.any(String) },
      },
    ]);
    expect(vi.mocked(sendInvite).mock.calls).toEqual([
      [OWNER, PRIYA, CALENDAR],
      [OWNER, SAM, CALENDAR],
    ]);
    expect(deleteSpace).not.toHaveBeenCalled();
  });

  it("makes a list as a list space", async () => {
    vi.mocked(createSpace).mockResolvedValue({ uri: LIST });
    expect(await createShared(OWNER, "list", "Groceries", [])).toEqual({ space: LIST, notInvited: [] });
    expect(createSpace).toHaveBeenCalledWith(sessionFetch, { type: LIST_TYPE, policy: { kind: "members", publishMembers: true } });
    expect(putMember).not.toHaveBeenCalled();
    expect(sendInvite).not.toHaveBeenCalled();
  });

  it("remembers a calendar and a list that share a key as two mounts", async () => {
    await createShared(OWNER, "calendar", "Family", []);
    vi.mocked(createSpace).mockResolvedValue({ uri: LIST });
    await createShared(OWNER, "list", "Groceries", []);
    const mounts = await listMounts(OWNER);
    expect(mounts.map((m) => [m.kind, m.space, m.name])).toEqual(
      expect.arrayContaining([
        ["calendar", CALENDAR, "Family"],
        ["list", LIST, "Groceries"],
      ]),
    );
    expect(mounts).toHaveLength(2);
  });

  it("returns whoever the invite could not reach, and keeps the space", async () => {
    vi.mocked(sendInvite).mockImplementation(async (_from, to) => {
      if (to === SAM) throw new XrpcError(502, "UpstreamFailure", "The syncer did not answer");
    });
    expect(await createShared(OWNER, "calendar", "Family", [PRIYA, SAM])).toEqual({ space: CALENDAR, notInvited: [SAM] });
    expect(membersPut().map((m) => m.did)).toEqual([PRIYA, SAM]);
    expect(deleteSpace).not.toHaveBeenCalled();
  });

  it("goes on past a timeout or a dropped connection, and stops at the day's cap or a refused sign-in", async () => {
    const tried: string[] = [];
    const zed = "did:plc:zed000";
    const ann = "did:plc:ann000";
    vi.mocked(sendInvite).mockImplementation(async (_from, to) => {
      tried.push(to);
      if (to === PRIYA) throw new DOMException("The operation timed out.", "TimeoutError");
      if (to === SAM) throw new TypeError("Failed to fetch");
      if (to === zed) throw new XrpcError(429, "RateLimited", "No invites left today");
    });
    expect(await createShared(OWNER, "calendar", "Family", [PRIYA, SAM, zed, ann])).toEqual({
      space: CALENDAR,
      notInvited: [PRIYA, SAM, zed, ann],
    });
    expect(tried).toEqual([PRIYA, SAM, zed]);

    tried.length = 0;
    vi.mocked(sendInvite).mockImplementation(async (_from, to) => {
      tried.push(to);
      throw new Error("Your sign-in can't send invites. Sign out and sign in again.");
    });
    expect((await createShared(OWNER, "calendar", "Family", [PRIYA, SAM])).notInvited).toEqual([PRIYA, SAM]);
    expect(tried).toEqual([PRIYA]);
  });

  it("deletes the space and rethrows when a person cannot be added", async () => {
    const refused = new XrpcError(400, "InvalidRequest", "Not a member the host will take");
    vi.mocked(putMember).mockImplementation(async (_f, m) => {
      if (m.did === SAM) throw refused;
    });
    await expect(createShared(OWNER, "calendar", "Family", [PRIYA, SAM, "did:plc:zed000"])).rejects.toBe(refused);
    expect(deleteSpace).toHaveBeenCalledTimes(1);
    expect(deleteSpace).toHaveBeenCalledWith(sessionFetch, CALENDAR);
    // After the failure, no one else is added, no mount is saved, and no invites are sent.
    expect(membersPut().map((m) => m.did)).toEqual([PRIYA, SAM]);
    expect(writesTo(MOUNT_COLLECTION)).toEqual([]);
    expect(sendInvite).not.toHaveBeenCalled();
  });

  it("takes its place in my list back too when the mount landed but its answer was lost", async () => {
    const lost = new XrpcError(502, "UpstreamFailure", "no answer");
    vi.mocked(putSpaceRecord).mockImplementation(async (_f, input) => {
      host.set(placeOf(input), input);
      if (input.collection === MOUNT_COLLECTION) throw lost;
      return { uri: recordUriIn(input.space, input.repo, input.collection, input.rkey), cid: "bafyreicid" };
    });
    vi.mocked(deleteSpaceRecord).mockImplementation(async (_f, at) => {
      host.delete(placeOf(at));
    });
    await expect(createShared(OWNER, "calendar", "Family", [PRIYA])).rejects.toBe(lost);
    expect(deleteSpace).toHaveBeenCalledWith(sessionFetch, CALENDAR);
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.collection)).toEqual([MOUNT_COLLECTION]);
    expect(await listMounts(OWNER)).toEqual([]);
  });

  it("still throws the first error when deleting the half-made space fails too", async () => {
    vi.useFakeTimers();
    const refused = new XrpcError(400, "InvalidRequest", "Not a member the host will take");
    vi.mocked(putMember).mockRejectedValue(refused);
    vi.mocked(deleteSpace).mockRejectedValue(new XrpcError(500, "UpstreamFailure", "The host fell over"));
    expect(await thrownBy(OWNER, "calendar", "Family", [PRIYA])).toBe(refused);
    expect(deleteSpace).toHaveBeenCalledWith(sessionFetch, CALENDAR);
  });

  it("puts a half-made space it could not delete in my list, under the name asked for", async () => {
    vi.useFakeTimers();
    const refused = new XrpcError(400, "InvalidRequest", "Not a member the host will take");
    vi.mocked(putMember).mockRejectedValue(refused);
    vi.mocked(deleteSpace).mockRejectedValue(new XrpcError(500, "UpstreamFailure", "The host fell over"));
    expect(await thrownBy(OWNER, "calendar", "Family", [PRIYA])).toBe(refused);
    expect(deleteSpace).toHaveBeenCalledTimes(3);
    expect((await listMounts(OWNER)).map((m) => [m.space, m.name])).toEqual([[CALENDAR, "Family"]]);
    expect(sendInvite).not.toHaveBeenCalled();
  });

  it("deletes a half-made space on a later try and leaves nothing in my list", async () => {
    vi.useFakeTimers();
    const refused = new XrpcError(400, "InvalidRequest", "Not a member the host will take");
    vi.mocked(putMember).mockRejectedValue(refused);
    vi.mocked(deleteSpace).mockRejectedValueOnce(new XrpcError(500, "UpstreamFailure", "The host fell over"));
    expect(await thrownBy(OWNER, "calendar", "Family", [PRIYA])).toBe(refused);
    expect(deleteSpace).toHaveBeenCalledTimes(2);
    expect(await listMounts(OWNER)).toEqual([]);
  });

  describe("when the half-made space's delete fails", () => {
    const lost = new XrpcError(502, "UpstreamFailure", "no answer");
    beforeEach(() => {
      vi.useFakeTimers();
      vi.mocked(putSpaceRecord).mockImplementation(async (_f, input) => {
        host.set(placeOf(input), input);
        if (input.collection === MOUNT_COLLECTION) throw lost;
        return { uri: recordUriIn(input.space, input.repo, input.collection, input.rkey), cid: "bafyreicid" };
      });
      vi.mocked(deleteSpace).mockRejectedValue(new XrpcError(500, "UpstreamFailure", "The host fell over"));
      vi.mocked(deleteSpaceRecord).mockImplementation(async (_f, at) => {
        host.delete(placeOf(at));
      });
    });

    it("keeps its place in my list while its host still lets me in", async () => {
      vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
      expect(await thrownBy(OWNER, "calendar", "Family", [PRIYA])).toBe(lost);
      expect((await listMounts(OWNER)).map((m) => m.space)).toEqual([CALENDAR]);
    });

    it("takes it back when the host says the space is gone after all (the delete landed, its answer lost)", async () => {
      vi.mocked(getSpaceCredential).mockRejectedValue(new XrpcError(404, "SpaceNotFound", "No such space"));
      expect(await thrownBy(OWNER, "calendar", "Family", [PRIYA])).toBe(lost);
      expect(await listMounts(OWNER)).toEqual([]);
    });

    it("keeps it when the host cannot say", async () => {
      vi.mocked(getSpaceCredential).mockRejectedValue(new XrpcError(502, "UpstreamFailure", "no answer"));
      expect(await thrownBy(OWNER, "calendar", "Family", [PRIYA])).toBe(lost);
      expect((await listMounts(OWNER)).map((m) => m.space)).toEqual([CALENDAR]);
    });
  });

  it("deletes the space when its name cannot be written", async () => {
    const failed = new XrpcError(500, "UpstreamFailure", "The host fell over");
    vi.mocked(putSpaceRecord).mockRejectedValue(failed);
    await expect(createShared(OWNER, "calendar", "Family", [PRIYA])).rejects.toBe(failed);
    expect(putMember).not.toHaveBeenCalled();
    expect(deleteSpace).toHaveBeenCalledWith(sessionFetch, CALENDAR);
    expect(sendInvite).not.toHaveBeenCalled();
  });

  it("deletes the space when it cannot be remembered in home", async () => {
    const failed = new XrpcError(500, "UpstreamFailure", "The home space's host fell over");
    vi.mocked(withHomeSpace).mockRejectedValue(failed);
    await expect(createShared(OWNER, "calendar", "Family", [PRIYA])).rejects.toBe(failed);
    expect(deleteSpace).toHaveBeenCalledWith(sessionFetch, CALENDAR);
    expect(sendInvite).not.toHaveBeenCalled();
  });

  it("makes a shared folder as a folder space, read by its members only", async () => {
    const folder = `at:space/${OWNER}/computer.spaces.folder/${SKEY}`;
    vi.mocked(createSpace).mockResolvedValue({ uri: folder });
    expect((await createShared(OWNER, "folder", "Trip photos", [PRIYA])).space).toBe(folder);
    expect(createSpace).toHaveBeenCalledWith(sessionFetch, { type: "computer.spaces.folder", policy: { kind: "members", publishMembers: true } });
    expect(membersPut()).toEqual([{ space: folder, did: PRIYA, read: true, write: true }]);
  });

  it("asks for a name before making anything", async () => {
    await expect(createShared(OWNER, "calendar", "  \n ", [PRIYA])).rejects.toMatchObject({
      status: 400,
      error: "InvalidRequest",
    });
    expect(createSpace).not.toHaveBeenCalled();
  });

  it("asks to sign in again when there is no session", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(null);
    await expect(createShared(OWNER, "calendar", "Family", [PRIYA])).rejects.toMatchObject({
      status: 401,
      error: "SessionExpired",
    });
    expect(createSpace).not.toHaveBeenCalled();
  });

  it("fails when the host does not say which shared space it made", async () => {
    for (const uri of ["", CHAT]) {
      vi.mocked(createSpace).mockResolvedValue({ uri });
      await expect(createShared(OWNER, "calendar", "Family", [PRIYA])).rejects.toMatchObject({
        status: 502,
        error: "InvalidResponse",
      });
    }
    expect(putSpaceRecord).not.toHaveBeenCalled();
    expect(putMember).not.toHaveBeenCalled();
    expect(sendInvite).not.toHaveBeenCalled();
  });
});

describe("renameShared", () => {
  const MADE = "2026-10-01T12:00:00.000Z";
  const RENAMED = new Date("2026-10-22T15:00:00.000Z");

  it("writes the cleaned name to the owner's about record and to the mount, under the same key", async () => {
    await renameShared(OWNER, CALENDAR, "  Family   and friends ");
    expect(writesTo(ABOUT_COLLECTION)).toEqual([
      {
        space: CALENDAR,
        repo: OWNER,
        collection: ABOUT_COLLECTION,
        rkey: "self",
        record: {
          $type: ABOUT_COLLECTION,
          name: "Family and friends",
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        },
      },
    ]);
    const mounts = writesTo(MOUNT_COLLECTION);
    expect(mounts).toHaveLength(1);
    expect(mounts[0].rkey).toBe(spacePointerKey(CALENDAR));
    expect(mounts[0].record).toMatchObject({ space: CALENDAR, name: "Family and friends" });
  });

  it("is only for the person who made it, and needs a name", async () => {
    await expect(renameShared(PRIYA, CALENDAR, "Mine now")).rejects.toMatchObject({
      status: 403,
      error: "NotSpaceAuthority",
    });
    await expect(renameShared(OWNER, CHAT, "A chat")).rejects.toMatchObject({ status: 403 });
    await expect(renameShared(OWNER, CALENDAR, "   ")).rejects.toMatchObject({ status: 400, error: "InvalidRequest" });
    expect(putSpaceRecord).not.toHaveBeenCalled();
  });

  // The about record's createdAt is when the space was created, so a
  // rename keeps it.
  it("keeps the space's createdAt when it renames it", async () => {
    seed({
      space: CALENDAR,
      repo: OWNER,
      collection: ABOUT_COLLECTION,
      rkey: "self",
      record: { $type: ABOUT_COLLECTION, name: "Family", createdAt: MADE },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(RENAMED);
    await renameShared(OWNER, CALENDAR, "Family and friends");
    const about = recordAt(CALENDAR, OWNER, ABOUT_COLLECTION, "self");
    expect(about).toMatchObject({ name: "Family and friends", updatedAt: RENAMED.toISOString() });
    expect(about?.createdAt).toBe(MADE);
  });

  // Mounts are sorted by createdAt, so a rename must keep it or the space
  // moves to the end.
  it("keeps a renamed space in its place in the list", async () => {
    const climbing = `at:space/${PRIYA}/computer.spaces.calendar/3mabcdefghik2`;
    seed({
      space: homeSpaceUri(OWNER),
      repo: OWNER,
      collection: MOUNT_COLLECTION,
      rkey: spacePointerKey(CALENDAR),
      record: { $type: MOUNT_COLLECTION, space: CALENDAR, name: "Family", createdAt: MADE },
    });
    seed({
      space: homeSpaceUri(OWNER),
      repo: OWNER,
      collection: MOUNT_COLLECTION,
      rkey: spacePointerKey(climbing),
      record: { $type: MOUNT_COLLECTION, space: climbing, name: "Climbing", createdAt: "2026-10-05T12:00:00.000Z" },
    });
    expect((await listMounts(OWNER)).map((m) => m.space)).toEqual([CALENDAR, climbing]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(RENAMED);
    await renameShared(OWNER, CALENDAR, "Family and friends");
    const after = await listMounts(OWNER);
    expect(after.map((m) => m.name)).toEqual(["Family and friends", "Climbing"]);
  });
});

describe("leaveShared", () => {
  it("deletes my records there, read with my session, even once the space no longer lets me in", async () => {
    seed({
      space: homeSpaceUri(PRIYA),
      repo: PRIYA,
      collection: MOUNT_COLLECTION,
      rkey: spacePointerKey(CALENDAR),
      record: { $type: MOUNT_COLLECTION, space: CALENDAR, name: "Family", createdAt: CREATED },
    });
    vi.mocked(readRepoRecords).mockResolvedValue({
      source: "listRecords",
      records: [
        { collection: "computer.spaces.event", rkey: "3mevent222222", cid: null, rev: "", value: {} },
        { collection: "computer.spaces.rsvp", rkey: "3mabcdefghik2.priya456", cid: null, rev: "", value: {} },
      ],
    });
    vi.mocked(deleteSpaceRecord).mockImplementation(async (_f, at) => {
      host.delete(placeOf(at));
    });
    await leaveShared(PRIYA, CALENDAR);
    // The user's own repo is read with the session, without a space credential.
    expect(readRepoRecords).toHaveBeenCalledWith(sessionFetch, null, { space: CALENDAR, repo: PRIYA });
    const deleted = vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => [at.space, at.collection, at.rkey]);
    expect(deleted).toEqual([
      [CALENDAR, "computer.spaces.event", "3mevent222222"],
      [CALENDAR, "computer.spaces.rsvp", "3mabcdefghik2.priya456"],
      [homeSpaceUri(PRIYA), MOUNT_COLLECTION, spacePointerKey(CALENDAR)],
    ]);
  });

  it("still lets the space go from my list when there is nothing of mine in it", async () => {
    seed({
      space: homeSpaceUri(PRIYA),
      repo: PRIYA,
      collection: MOUNT_COLLECTION,
      rkey: spacePointerKey(CALENDAR),
      record: { $type: MOUNT_COLLECTION, space: CALENDAR, createdAt: CREATED },
    });
    vi.mocked(readRepoRecords).mockRejectedValue(new XrpcError(404, "RepoNotFound", "No repo for this space"));
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    await leaveShared(PRIYA, CALENDAR);
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.collection)).toEqual([MOUNT_COLLECTION]);
  });

  it("lets the mount go when the space itself is gone", async () => {
    seed({
      space: homeSpaceUri(PRIYA),
      repo: PRIYA,
      collection: MOUNT_COLLECTION,
      rkey: spacePointerKey(CALENDAR),
      record: { $type: MOUNT_COLLECTION, space: CALENDAR, createdAt: CREATED },
    });
    vi.mocked(readRepoRecords).mockRejectedValue(new XrpcError(404, "SpaceNotFound", "gone"));
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    await leaveShared(PRIYA, CALENDAR);
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.collection)).toEqual([MOUNT_COLLECTION]);
  });

  it.each([
    ["a refusal", new XrpcError(403, "NotAuthorized", "no")],
    ["a generic 404", new XrpcError(404, "NotFound", "no such method")],
    ["an unexpected failure", new XrpcError(500, "UpstreamFailure", "boom")],
  ])("keeps the mount and throws on %s", async (_name, error) => {
    vi.mocked(readRepoRecords).mockRejectedValue(error);
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    await expect(leaveShared(PRIYA, CALENDAR)).rejects.toBe(error);
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });
});

describe("listPeople", () => {
  const member = (did: string): SpaceMember => ({ did, read: true, write: true, flagsKnown: true });

  it("reads the owner's member list without trying to publish it in a read-only session", async () => {
    const fetchSession = vi.fn(sessionFetch);
    vi.mocked(getSessionFetch).mockResolvedValue(fetchSession);
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PRIYA)] });
    expect(await listPeople(OWNER, CALENDAR, false)).toEqual({ people: [OWNER, PRIYA], fromMemberList: true });
    // The list request is mocked above. Backfilling the published list would call getSpace next.
    expect(fetchSession).not.toHaveBeenCalled();
  });

  it("reads the owner's member list page by page", async () => {
    vi.mocked(listMembers).mockImplementation(async (_f, { cursor }) =>
      cursor === undefined ? { members: [member(PRIYA)], cursor: "p2" } : { members: [member(SAM)] },
    );
    expect(await listPeople(OWNER, CALENDAR, true)).toEqual({ people: [OWNER, PRIYA, SAM], fromMemberList: true });
  });

  it("shows a member who has added something, and the owner, but never claims the whole list", async () => {
    vi.mocked(resolveIdentity).mockResolvedValue({ did: OWNER, pds: "https://pds.example", spaceHost: "https://pds.example" } as never);
    const pages: Record<string, unknown> = {
      first: {
        repos: [
          { $type: "com.atproto.space.defs#repoWrite", repo: SAM, repoRev: "3m1", spaceRev: "3m1" },
          { $type: "com.atproto.space.defs#repoWrite", repo: OWNER, repoRev: "3m2", spaceRev: "3m2" },
        ],
        cursor: "c2",
      },
      c2: { repos: [] },
    };
    const fetch = async (url: string) => {
      const cursor = new URL(url).searchParams.get("cursor") ?? "first";
      return new Response(JSON.stringify(pages[cursor]), { status: 200, headers: { "content-type": "application/json" } });
    };
    vi.mocked(getSpaceCredential).mockResolvedValue({ fetch } as never);
    // Priya has written nothing, so she is not in the writer list.
    expect(await listPeople(PRIYA, CALENDAR, false)).toEqual({ people: [OWNER, SAM], fromMemberList: false });
  });

  it("shows a member the list the host publishes, counted, with the owner first", async () => {
    vi.mocked(resolveIdentity).mockResolvedValue({ did: OWNER, pds: "https://pds.example", spaceHost: "https://pds.example" } as never);
    const fetch = async (url: string) => {
      const params = new URL(url).searchParams;
      expect(url).toContain("com.atproto.space.listRecords");
      expect(params.get("repo")).toBe(OWNER);
      return new Response(
        JSON.stringify({
          records: [
            { collection: "com.atproto.memberspace.member", rkey: PRIYA, cid: "c", value: { read: true, write: true } },
            { collection: "com.atproto.memberspace.member", rkey: SAM, cid: "c", value: { read: true, write: false } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    vi.mocked(getSpaceCredential).mockResolvedValue({ fetch } as never);
    expect(await listPeople(PRIYA, CALENDAR, false)).toEqual({ people: [OWNER, PRIYA, SAM], fromMemberList: true });
  });

  it("refuses a member list whose host repeats a page, rather than showing part of it", async () => {
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PRIYA)], cursor: "same" });
    await expect(listPeople(OWNER, CALENDAR, true)).rejects.toMatchObject({ error: "MemberListTooLong" });
  });

  it("refuses a member list longer than it reads", async () => {
    let n = 0;
    vi.mocked(listMembers).mockImplementation(async () => {
      n++;
      return { members: [member(`did:plc:m${n}`)], cursor: `c${n}` };
    });
    await expect(listPeople(OWNER, CALENDAR, true)).rejects.toMatchObject({ error: "MemberListTooLong" });
    expect(n).toBe(20);
  });
});

describe("homeReadError", () => {
  const contents = (failures: { did: string; message: string }[] = []) => ({
    data: { records: [], collections: {}, failures, readRepos: [OWNER], oplogRepos: [], usedOplogFallback: false, truncatedRepos: 0, refused: [] },
    error: null,
  });
  const refused = new XrpcError(403, "NotSpaceMember", "No access");

  it("is nothing for a home read in full, or one that is not there yet", () => {
    expect(homeReadError(OWNER, { data: undefined, error: null }, contents())).toBeNull();
    expect(homeReadError(OWNER, { data: { state: "absent", error: refused }, error: null }, contents())).toBeNull();
  });

  it("is the failure when my own records could not be read, so an empty list is not taken for none", () => {
    const e = homeReadError(OWNER, { data: undefined, error: null }, contents([{ did: OWNER, message: "host answered 502" }]));
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe("host answered 502");
    // Another account's repo in the home space does not count as a failure.
    expect(homeReadError(OWNER, { data: undefined, error: null }, contents([{ did: PRIYA, message: "x" }]))).toBeNull();
  });

  it("is the access answer when the home could not be opened", () => {
    expect(homeReadError(OWNER, { data: { state: "denied", error: refused }, error: null }, contents())).toBe(refused);
  });

  it("counts a read through the oplog, the alpha host's only read, and is an error when my records were not read", () => {
    const ready = { state: "ready", repos: [{ did: OWNER, repoRev: "3m", spaceRev: "3m" }] } as unknown as SpaceAccessState;
    const fromOplog = { ...contents(), data: { ...contents().data, readRepos: [], oplogRepos: [OWNER], usedOplogFallback: true } };
    expect(homeReadError(OWNER, { data: ready, error: null }, fromOplog)).toBeNull();
    expect(homeReadError(OWNER, { data: ready, error: null }, contents())).toBeNull();
    // Written to but in neither list (past the read limit), so the list is incomplete.
    const unread = { ...contents(), data: { ...contents().data, readRepos: [], oplogRepos: [] } };
    expect(homeReadError(OWNER, { data: ready, error: null }, unread)).toBeInstanceOf(Error);
    // A home space with no writes from the user has nothing to read.
    const notMine = { state: "ready", repos: [] } as unknown as SpaceAccessState;
    expect(homeReadError(OWNER, { data: notMine, error: null }, unread)).toBeNull();
  });
});

describe("addPeople", () => {
  beforeEach(() => {
    vi.mocked(listAllMembers).mockResolvedValue([]);
    // Lost-response recovery is tested in client.test. This tests the write.
    vi.mocked(addMember).mockImplementation((f, m) => putMember(f, m));
  });

  it("leaves whoever the host lists already as they are, read only included", async () => {
    vi.mocked(listAllMembers).mockResolvedValue([{ did: SAM, read: true, write: false, flagsKnown: true }]);
    expect(await addPeople(OWNER, CALENDAR, [PRIYA, SAM])).toEqual({ notInvited: [], notAdded: [] });
    expect(membersPut().map((m) => m.did)).toEqual([PRIYA]);
    expect(vi.mocked(sendInvite).mock.calls.map(([, to]) => to)).toEqual([PRIYA]);
  });

  it("adds nobody when the list cannot be read", async () => {
    vi.mocked(listAllMembers).mockRejectedValue(new XrpcError(502, "MemberListTooLong", "cut short"));
    await expect(addPeople(OWNER, CALENDAR, [PRIYA])).rejects.toMatchObject({ error: "MemberListTooLong" });
    expect(putMember).not.toHaveBeenCalled();
  });

  it("puts each person on the list, then invites them", async () => {
    expect(await addPeople(OWNER, CALENDAR, [PRIYA, SAM, PRIYA, OWNER])).toEqual({ notInvited: [], notAdded: [] });
    expect(membersPut().map((m) => m.did)).toEqual([PRIYA, SAM]);
    expect(vi.mocked(sendInvite).mock.calls.map(([, to]) => to)).toEqual([PRIYA, SAM]);
  });

  it("stops at one who cannot be added, still invites everyone added before, and says who was not", async () => {
    const refused = new XrpcError(500, "InternalServerError", "boom");
    const zed = "did:plc:zed000";
    vi.mocked(putMember).mockImplementation(async (_f, m) => {
      if (m.did === SAM) throw refused;
    });
    expect(await addPeople(OWNER, CALENDAR, [PRIYA, SAM, zed])).toEqual({
      notInvited: [],
      notAdded: [SAM, zed],
      stopped: refused,
    });
    expect(membersPut().map((m) => m.did)).toEqual([PRIYA, SAM]);
    expect(vi.mocked(sendInvite).mock.calls.map(([, to]) => to)).toEqual([PRIYA]);
  });

  it("invites nobody when the first cannot be added", async () => {
    vi.mocked(putMember).mockRejectedValue(new XrpcError(500, "InternalServerError", "boom"));
    expect((await addPeople(OWNER, CALENDAR, [PRIYA])).notAdded).toEqual([PRIYA]);
    expect(sendInvite).not.toHaveBeenCalled();
  });
});

describe("deleting or leaving while files go in", () => {
  beforeEach(() => {
    vi.mocked(readRepoRecords).mockResolvedValue({ source: "listRecords", records: [] });
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
  });

  it("waits for a run of files to finish before the folder can be left or deleted", async () => {
    const release = startAdding(FOLDER);
    await expect(leaveShared(PRIYA, FOLDER)).rejects.toThrow("Wait for the files to finish adding.");
    await expect(endShared(OWNER, FOLDER)).rejects.toThrow("Wait for the files to finish adding.");
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
    expect(deleteSpace).not.toHaveBeenCalled();
    release();
    await leaveShared(PRIYA, FOLDER);
    expect(readRepoRecords).toHaveBeenCalled();
  });

  it("starts no run of files while the folder is being left, and lets one start after", async () => {
    let finish!: () => void;
    vi.mocked(readRepoRecords).mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve({ source: "listRecords", records: [] }))),
    );
    const leaving = leaveShared(PRIYA, FOLDER);
    await vi.waitFor(() => expect(readRepoRecords).toHaveBeenCalled());
    expect(() => startAdding(FOLDER)).toThrow("This folder is being deleted or left.");
    await expect(leaveShared(PRIYA, FOLDER)).rejects.toThrow("Already being deleted or left.");
    finish();
    await leaving;
    startAdding(FOLDER)();
  });

  it("holds the folder until every run has let go, however often each lets go", async () => {
    const first = startAdding(FOLDER);
    const second = startAdding(FOLDER);
    first();
    first();
    await expect(leaveShared(PRIYA, FOLDER)).rejects.toThrow("Wait for the files to finish adding.");
    second();
    await leaveShared(PRIYA, FOLDER);
  });

  it("lets a run of files go into another folder meanwhile", () => {
    const release = startAdding(FOLDER);
    startAdding(CALENDAR)();
    release();
  });
});

describe("a folder left on this device", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
    });
    vi.mocked(readRepoRecords).mockResolvedValue({ source: "listRecords", records: [] });
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is hidden from the drive, which may go on listing it, and shown again once rejoined", async () => {
    await leaveShared(PRIYA, FOLDER);
    expect(hiddenVolumes(PRIYA).has(FOLDER)).toBe(true);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    await acceptShared(PRIYA, FOLDER);
    expect(hiddenVolumes(PRIYA).has(FOLDER)).toBe(false);
  });

  it("is hidden for the account that left it only, not another signed in here", async () => {
    await leaveShared(PRIYA, FOLDER);
    expect(hiddenVolumes(SAM).has(FOLDER)).toBe(false);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    await acceptShared(SAM, FOLDER);
    expect(hiddenVolumes(PRIYA).has(FOLDER)).toBe(true);
  });

  it("keeps two joined spaces whose types end in the same word", async () => {
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    const a = `at:space/${OWNER}/com.example.board/self`;
    const b = `at:space/${OWNER}/org.example.board/self`;
    await acceptShared(PRIYA, a);
    await acceptShared(PRIYA, b);
    expect((await listMounts(PRIYA)).map((m) => m.space).sort()).toEqual([a, b]);
  });

  it("still hides, for every account, what the list kept before it was per account", () => {
    stored.set("os-hidden-volumes", JSON.stringify([CALENDAR]));
    expect(hiddenVolumes(PRIYA).has(CALENDAR)).toBe(true);
    expect(hiddenVolumes(SAM).has(CALENDAR)).toBe(true);
  });

  it("stays in the drive when leaving it fails", async () => {
    vi.mocked(deleteSpaceRecord).mockRejectedValue(new XrpcError(500, "InternalServerError", "down"));
    vi.mocked(readRepoRecords).mockResolvedValue({
      source: "listRecords",
      records: [{ collection: "computer.spaces.file", rkey: "3mfile2222222", cid: null, rev: "", value: {} }],
    });
    await expect(leaveShared(PRIYA, FOLDER)).rejects.toThrow("down");
    expect(hiddenVolumes(PRIYA).has(FOLDER)).toBe(false);
  });
});

describe("acceptShared", () => {
  it("asks the space's host afresh before it lists the space, so an old link cannot bring back one I was taken off", async () => {
    vi.mocked(getSpaceCredential).mockRejectedValue(new XrpcError(403, "NotAuthorized", "Not a member"));
    await expect(acceptShared(PRIYA, CALENDAR)).rejects.toMatchObject({ status: 403 });
    expect(getSpaceCredential).toHaveBeenLastCalledWith(PRIYA, expect.anything(), CALENDAR, { maxAgeMs: 0 });
    expect(putSpaceRecord).not.toHaveBeenCalled();
  });
});

describe("removePerson", () => {
  const sessionFetch: SessionFetch = async () => new Response();
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
  });

  it("takes them off, then tells the syncer and hands back whether it took it", async () => {
    vi.mocked(removeMember).mockResolvedValue(undefined);
    vi.mocked(notifyMemberRemoved).mockResolvedValue(false);
    const { notified } = await removePerson(OWNER, CALENDAR, PRIYA);
    expect(removeMember).toHaveBeenCalledWith(sessionFetch, { space: CALENDAR, member: PRIYA });
    expect(notifyMemberRemoved).toHaveBeenCalledWith(OWNER, CALENDAR, PRIYA);
    expect(vi.mocked(removeMember).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(notifyMemberRemoved).mock.invocationCallOrder[0],
    );
    await expect(notified).resolves.toBe(false);
  });

  it("tells the syncer nothing when the host did not take them off", async () => {
    vi.mocked(removeMember).mockRejectedValue(new XrpcError(403, "NotSpaceAuthority", "no"));
    await expect(removePerson(OWNER, CALENDAR, PRIYA)).rejects.toMatchObject({ status: 403 });
    expect(notifyMemberRemoved).not.toHaveBeenCalled();
  });
});

describe("movableVersions", () => {
  const same = (v: { text: string }) => v.text === "draft";

  it("accepts the version the payload was built from and saves of that payload over it", () => {
    const writes = [
      { cid: "w1", from: "opened", value: { text: "draft" } },
      { cid: "w2", from: "w1", value: { text: "draft" } },
    ];
    expect(movableVersions("opened", writes, same)).toEqual(["opened", "w1", "w2"]);
  });

  it("does not accept a newer version read after the payload was built", () => {
    // A refetch brought "remote". A save over it took in its changes too.
    const writes = [{ cid: "w1", from: "remote", value: { text: "draft" } }];
    expect(movableVersions("opened", writes, same)).toEqual(["opened"]);
  });

  it("does not accept a write whose content is not the payload", () => {
    const writes = [{ cid: "w1", from: "opened", value: { text: "older draft" } }];
    expect(movableVersions("opened", writes, same)).toEqual(["opened"]);
  });

  it("accepts nothing without a built version", () => {
    expect(movableVersions(undefined, [{ cid: "w1", from: undefined, value: { text: "draft" } }], same)).toEqual([]);
  });
});
