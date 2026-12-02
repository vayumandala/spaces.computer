import { describe, expect, it, vi } from "vitest";
import { XrpcError } from "@/lib/spaces/errors";
import type { SessionFetch } from "@/lib/spaces/credential";
import { INITIAL_STATE, run, SYNCER_NOTICE_MS, type ConsoleApi, type ConsoleContext, type OpenTarget } from "./run";

const DID = "did:plc:7gm5ejhut7kia2kzglqfew5b";
const HOME = `at:space/${DID}/computer.spaces.home/self`;
const BOARD = `at:space/${DID}/at.atproto.test.board/self`;
const FRIEND = "did:plc:mdailwqaetwpqnysw6qllqwl";
const THEIRS = `at:space/${FRIEND}/at.atproto.test.board/self`;

const sessionFetch: SessionFetch = async () => new Response("{}");
const credFetch = async () => new Response("{}");

function fakeContext(over: Partial<ConsoleApi> = {}): ConsoleContext & { opened: OpenTarget[]; api: ConsoleApi } {
  const opened: OpenTarget[] = [];
  const api: ConsoleApi = {
    listSpaces: vi.fn(async () => ({
      spaces: [{ uri: BOARD, isOwner: true }, { uri: THEIRS, isMember: true }, { uri: HOME, isOwner: true }],
    })),
    describeSpace: vi.fn(async () => ({
      config: { kind: "member" as const, policy: "public" as const, writePolicy: "member-list" as const, raw: {} },
    })),
    listWriters: vi.fn(async (_f, _host, params) => params.cursor
      ? { repos: [] }
      : {
          repos: [
            { did: DID, repoRev: "1", spaceRev: "1", data: { $bytes: "YQ==" } },
            { did: FRIEND, repoRev: "2", spaceRev: "2", data: { $bytes: "Yg==" } },
          ],
          cursor: "2",
        }),
    readRepoRecords: vi.fn(async (_f, _host, params) => ({
      records:
        params.repo === DID
          ? [
              { collection: "computer.spaces.note", rkey: "3aaa", cid: "b1", rev: "r1", value: { text: "mine" } },
              { collection: "computer.spaces.task", rkey: "3bbb", cid: "b2", rev: "r2", value: { text: "task" } },
            ]
          : [{ collection: "computer.spaces.note", rkey: "3ccc", cid: "b3", rev: "r3", value: { text: "theirs" } }],
    })),
    getRecord: vi.fn(async () => ({ value: { text: "fetched" } })),
    listMembers: vi.fn(async () => ({ members: [{ did: FRIEND, read: true, write: false, flagsKnown: true }] })),
    putMember: vi.fn(async () => {}),
    deleteSpaceRecord: vi.fn(async () => {}),
    ...over,
  };
  return {
    did: DID,
    handle: "me.test",
    host: "https://pds.test",
    home: HOME,
    sessionFetch: async () => sessionFetch,
    credentialFor: vi.fn(async (space: string) => {
      if (space.endsWith("/missing")) throw new XrpcError(404, "SpaceNotFound", "nope");
      return { fetch: credFetch };
    }),
    resolve: async (actor: string) => {
      const did = actor === "friend.test" ? FRIEND : actor === "me.test" ? DID : actor.startsWith("did:") ? actor : null;
      if (!did) return null;
      return {
        did,
        handle: did === FRIEND ? "friend.test" : did === DID ? "me.test" : null,
        pds: "https://pds.test",
        spaceHost: "https://pds.test",
      };
    },
    api,
    opened,
    removePerson: vi.fn(async () => ({ notified: Promise.resolve(true) })),
    openOnDesktop: (t) => {
      opened.push(t);
    },
  };
}

const texts = (r: { lines: { text: string }[] }) => r.lines.map((l) => l.text);

describe("ls at root", () => {
  it("lists spaces as paths cd takes, with owner and role, home first", async () => {
    const ctx = fakeContext();
    const r = await run(INITIAL_STATE, "ls", ctx);
    expect(r.lines[0]).toEqual({ text: "space                                   owner        role", kind: "muted" });
    expect(texts(r).slice(1)).toEqual([
      "computer.spaces.home/self               me.test      yours, home (~)",
      "at.atproto.test.board/self              me.test      yours",
      "friend.test/at.atproto.test.board/self  friend.test  member",
    ]);
    expect(r.state.loc).toEqual({ space: null, collection: null });
  });

  it("filters output after a pipe", async () => {
    const r = await run(INITIAL_STATE, "ls | friend", fakeContext());
    expect(texts(r).filter((_, i) => r.lines[i].kind !== "muted")).toEqual([
      "friend.test/at.atproto.test.board/self  friend.test  member",
    ]);
    const none = await run(INITIAL_STATE, "ls | zzz", fakeContext());
    expect(none.lines.at(-1)).toEqual({ text: "No lines match zzz.", kind: "muted" });
  });
});

describe("cd", () => {
  it("enters a space by type/key, a collection by name, and walks back up", async () => {
    const ctx = fakeContext();
    let r = await run(INITIAL_STATE, "cd at.atproto.test.board/self", ctx);
    expect(r.lines).toEqual([]);
    expect(r.state.loc).toEqual({ space: BOARD, collection: null });
    expect(ctx.credentialFor).toHaveBeenCalledWith(BOARD);

    r = await run(r.state, "cd computer.spaces.note", ctx);
    expect(r.state.loc).toEqual({ space: BOARD, collection: "computer.spaces.note" });

    r = await run(r.state, "cd ..", ctx);
    expect(r.state.loc).toEqual({ space: BOARD, collection: null });
    r = await run(r.state, "cd ..", ctx);
    expect(r.state.loc).toEqual({ space: null, collection: null });

    r = await run(r.state, "cd ~", ctx);
    expect(r.state.loc.space).toBe(HOME);
  });

  it("says when the space is not there and stays put", async () => {
    const ctx = fakeContext();
    const r = await run(INITIAL_STATE, `cd at:space/${DID}/computer.spaces.thing/missing`, ctx);
    expect(r.lines).toEqual([{ text: "No such space.", kind: "error" }]);
    expect(r.state.loc).toEqual({ space: null, collection: null });
  });
});

describe("inside a space", () => {
  it("ls counts records per collection across writers and remembers them for Tab", async () => {
    const ctx = fakeContext();
    const inSpace = { ...INITIAL_STATE, loc: { space: HOME, collection: null } };
    const r = await run(inSpace, "ls", ctx);
    expect(texts(r)).toEqual(["folder                holds", "computer.spaces.note  2 records", "computer.spaces.task  1 record"]);
    expect(r.lines[0].kind).toBe("muted");
    expect(r.state.collections).toEqual(["computer.spaces.note", "computer.spaces.task"]);
  });

  it("ls in a collection shows rkey and author, with handles", async () => {
    const ctx = fakeContext();
    const inSpace = { ...INITIAL_STATE, loc: { space: HOME, collection: null } };
    const r = await run(inSpace, "ls computer.spaces.note", ctx);
    expect(texts(r)).toEqual(["record  written by", "3ccc    friend.test", "3aaa    me.test"]);
  });

  it("reads each writer once when it reappears during pagination", async () => {
    const ctx = fakeContext({
      listWriters: vi.fn(async (_f, _host, { cursor }) => {
        if (cursor === "2") return { repos: [] };
        const rev = cursor === "1" ? "2" : "1";
        return { repos: [{ did: DID, repoRev: rev, spaceRev: rev, data: { $bytes: "YQ==" } }], cursor: rev };
      }),
    });
    const r = await run({ ...INITIAL_STATE, loc: { space: HOME, collection: null } }, "ls", ctx);
    expect(texts(r)).toEqual(["folder                holds", "computer.spaces.note  1 record", "computer.spaces.task  1 record"]);
    expect(ctx.api.listWriters).toHaveBeenCalledTimes(3);
    expect(ctx.api.readRepoRecords).toHaveBeenCalledTimes(1);
  });

  it("cat prints the record with its URI", async () => {
    const ctx = fakeContext();
    const inCollection = { ...INITIAL_STATE, loc: { space: HOME, collection: "computer.spaces.note" } };
    const r = await run(inCollection, "cat 3ccc", ctx);
    expect(texts(r)).toEqual([`${HOME}/${FRIEND}/computer.spaces.note/3ccc`, "{", '  "text": "theirs"', "}"]);
    const uri = await run(INITIAL_STATE, `cat ${HOME}/${FRIEND}/computer.spaces.note/3ccc`, ctx);
    expect(texts(uri)[2]).toBe('  "text": "fetched"');
  });

  it("space describes the policies", async () => {
    const r = await run({ ...INITIAL_STATE, loc: { space: HOME, collection: null } }, "space", fakeContext());
    expect(texts(r)).toEqual([
      `space         ${HOME}`,
      "policy        memberspace",
      "read policy   public",
      "write policy  member list",
      "app access    open",
    ]);
  });

  it("space asks the owner's own host, and refuses for others", async () => {
    const ctx = fakeContext();
    await run({ ...INITIAL_STATE, loc: { space: HOME, collection: null } }, "space", ctx);
    expect(vi.mocked(ctx.api.describeSpace).mock.calls[0]?.[1]).toBeNull();
    const theirs = await run({ ...INITIAL_STATE, loc: { space: THEIRS, collection: null } }, "space", ctx);
    expect(theirs.lines).toEqual([{ text: "Only the owner can view this space's settings.", kind: "error" }]);
    expect(ctx.api.describeSpace).toHaveBeenCalledTimes(1);
  });
});

describe("members", () => {
  it("lists for the owner and refuses for others", async () => {
    const ctx = fakeContext();
    const mine = await run({ ...INITIAL_STATE, loc: { space: HOME, collection: null } }, "members", ctx);
    expect(texts(mine)).toEqual([`${FRIEND}  friend.test  read`]);
    const theirs = await run({ ...INITIAL_STATE, loc: { space: THEIRS, collection: null } }, "members", ctx);
    expect(theirs.lines).toEqual([{ text: "Only the owner can list members.", kind: "error" }]);
  });

  it("adds after a y, and not otherwise", async () => {
    const ctx = fakeContext();
    vi.mocked(ctx.api.listMembers).mockResolvedValue({ members: [] });
    const inSpace = { ...INITIAL_STATE, loc: { space: BOARD, collection: null } };
    let r = await run(inSpace, "members add friend.test read-only", ctx);
    expect(r.state.pending).not.toBeNull();
    expect(texts(r)).toEqual([`Give friend.test (${FRIEND}) read access? y to confirm.`]);
    r = await run(r.state, "n", ctx);
    expect(texts(r)).toEqual(["Cancelled."]);
    expect(ctx.api.putMember).not.toHaveBeenCalled();
    // The flag form also means read only.
    r = await run(inSpace, "members add friend.test --read-only", ctx);
    r = await run(r.state, "y", ctx);
    expect(ctx.api.putMember).toHaveBeenCalledWith(sessionFetch, { space: BOARD, did: FRIEND, read: true, write: false });

    r = await run(inSpace, "members add friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(ctx.api.putMember).toHaveBeenCalledWith(sessionFetch, { space: BOARD, did: FRIEND, read: true, write: true });
    expect(texts(r)).toEqual([`Added ${FRIEND}.`]);
    expect(r.state.pending).toBeNull();

    r = await run(inSpace, "members remove friend.test", ctx);
    r = await run(r.state, "yes", ctx);
    expect(ctx.removePerson).toHaveBeenCalledWith(FRIEND, BOARD);
  });

  it("leaves the flags of someone already on the list as they are", async () => {
    const ctx = fakeContext();
    const inSpace = { ...INITIAL_STATE, loc: { space: BOARD, collection: null } };
    // Already a read-only member in the fake.
    let r = await run(inSpace, "members add friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(texts(r)).toEqual([`friend.test (${FRIEND}) is already a member.`]);
    expect(ctx.api.putMember).not.toHaveBeenCalled();
  });

  it("invites someone whose add was taken with its answer lost", async () => {
    const invite = vi.fn(async () => {});
    const ctx = { ...fakeContext(), invite };
    vi.mocked(ctx.api.listMembers)
      .mockResolvedValueOnce({ members: [] })
      .mockResolvedValueOnce({ members: [{ did: FRIEND, read: true, write: true, flagsKnown: true }] });
    vi.mocked(ctx.api.putMember).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const inSpace = { ...INITIAL_STATE, loc: { space: BOARD, collection: null } };
    let r = await run(inSpace, "members add friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(texts(r)).toEqual([`Added ${FRIEND}.`]);
    expect(invite).toHaveBeenCalledWith(FRIEND, BOARD);
  });

  it("looks a handle up afresh before giving it access", async () => {
    const ctx = fakeContext();
    vi.mocked(ctx.api.listMembers).mockResolvedValue({ members: [] });
    const resolve = vi.spyOn(ctx, "resolve");
    await run({ ...INITIAL_STATE, loc: { space: BOARD, collection: null } }, "members add friend.test", ctx);
    expect(resolve).toHaveBeenCalledWith("friend.test", { fresh: true });
  });

  it("removes only after a y, through removePerson, and says when the syncer was not told", async () => {
    const ctx = fakeContext();
    const remove = vi.mocked(ctx.removePerson);
    const inSpace = { ...INITIAL_STATE, loc: { space: BOARD, collection: null } };
    let r = await run(inSpace, "members remove friend.test", ctx);
    expect(texts(r)).toEqual([
      `Remove friend.test (${FRIEND})? Their records here will be hidden. y to confirm.`,
    ]);
    r = await run(r.state, "n", ctx);
    expect(remove).not.toHaveBeenCalled();

    r = await run(inSpace, "members remove friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(r.lines).toEqual([{ text: `Removed ${FRIEND}.` }]);

    remove.mockResolvedValueOnce({ notified: Promise.resolve(false) });
    r = await run(inSpace, "members remove friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(r.lines).toEqual([
      { text: `Removed ${FRIEND}.` },
      { text: "Couldn't notify the syncer.", kind: "error" },
    ]);

    // A syncer that has not answered yet is still pending, not failed.
    vi.useFakeTimers();
    try {
      remove.mockResolvedValueOnce({ notified: new Promise<boolean>(() => {}) });
      r = await run(inSpace, "members remove friend.test", ctx);
      const confirming = run(r.state, "y", ctx);
      await vi.advanceTimersByTimeAsync(SYNCER_NOTICE_MS);
      r = await confirming;
    } finally {
      vi.useRealTimers();
    }
    expect(r.lines).toEqual([
      { text: `Removed ${FRIEND}.` },
      { text: "No reply from the syncer yet.", kind: "muted" },
    ]);

    // If the host refuses, nothing says removed.
    remove.mockRejectedValueOnce(new XrpcError(403, "NotSpaceAuthority", "Only the owner can remove people."));
    r = await run(inSpace, "members remove friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(r.lines.every((l) => l.kind === "error")).toBe(true);
    expect(texts(r).join(" ")).not.toContain("Removed");
  });

  it("sends an invite after adding, and says so when it could not be sent", async () => {
    const invite = vi.fn(async () => {});
    const ctx = { ...fakeContext(), invite };
    vi.mocked(ctx.api.listMembers).mockResolvedValue({ members: [] });
    const inSpace = { ...INITIAL_STATE, loc: { space: BOARD, collection: null } };
    let r = await run(inSpace, "members add friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(invite).toHaveBeenCalledWith(FRIEND, BOARD);
    expect(texts(r)).toEqual([`Added ${FRIEND}.`]);

    invite.mockRejectedValueOnce(new Error("down"));
    r = await run(inSpace, "members add friend.test", ctx);
    r = await run(r.state, "y", ctx);
    expect(r.lines).toEqual([
      { text: `Added ${FRIEND}.` },
      { text: "Couldn't send the invite.", kind: "error" },
    ]);
  });
});

describe("rm", () => {
  it("deletes only my own record, after a y", async () => {
    const ctx = fakeContext();
    const inCollection = { ...INITIAL_STATE, loc: { space: HOME, collection: "computer.spaces.note" } };
    const theirs = await run(inCollection, "rm 3ccc", ctx);
    expect(theirs.lines[0].kind).toBe("error");
    expect(theirs.state.pending).toBeNull();

    let r = await run(inCollection, "rm 3aaa", ctx);
    expect(texts(r)).toEqual([`Delete ${HOME}/${DID}/computer.spaces.note/3aaa? y to confirm.`]);
    r = await run(r.state, "y", ctx);
    expect(ctx.api.deleteSpaceRecord).toHaveBeenCalledWith(sessionFetch, {
      space: HOME,
      repo: DID,
      collection: "computer.spaces.note",
      rkey: "3aaa",
    });
    expect(texts(r)).toEqual([`Deleted ${HOME}/${DID}/computer.spaces.note/3aaa.`]);
  });
});

describe("open", () => {
  it("opens spaces and records on the desktop", async () => {
    const ctx = fakeContext();
    await run(INITIAL_STATE, `open ${THEIRS}`, ctx);
    await run({ ...INITIAL_STATE, loc: { space: HOME, collection: "computer.spaces.note" } }, "open 3aaa", ctx);
    expect(ctx.opened).toEqual([
      { kind: "space", uri: THEIRS },
      { kind: "record", space: HOME, author: DID, collection: "computer.spaces.note", rkey: "3aaa", value: { text: "mine" } },
    ]);
  });
});

describe("the rest", () => {
  it("answers whoami, pwd, help, clear and an unknown command", async () => {
    const ctx = fakeContext();
    expect(texts(await run(INITIAL_STATE, "whoami", ctx))).toEqual([
      "handle  me.test",
      `did     ${DID}`,
      "pds     https://pds.test",
    ]);
    expect(texts(await run(INITIAL_STATE, "pwd", ctx))).toEqual(["/"]);
    expect(
      texts(await run({ ...INITIAL_STATE, loc: { space: HOME, collection: "computer.spaces.note" } }, "pwd", ctx)),
    ).toEqual(["~/computer.spaces.note", HOME, "computer.spaces.note"]);
    expect(
      texts(await run({ ...INITIAL_STATE, loc: { space: THEIRS, collection: null } }, "pwd", ctx)),
    ).toEqual(["friend.test/at.atproto.test.board/self", THEIRS]);
    const help = texts(await run(INITIAL_STATE, "help", ctx));
    expect(help[0]).toBe("Commands");
    expect(texts(await run({ ...INITIAL_STATE, loc: { space: THEIRS, collection: "a.b.c" } }, "cd", ctx))).toEqual([]);
    expect((await run({ ...INITIAL_STATE, loc: { space: THEIRS, collection: "a.b.c" } }, "cd", ctx)).state.loc).toEqual({
      space: null,
      collection: null,
    });
    expect(help).toContain("Paths");
    expect(texts(await run(INITIAL_STATE, "help members", ctx))[0]).toMatch(/^members/);
    expect((await run(INITIAL_STATE, "clear", ctx)).clear).toBe(true);
    expect((await run(INITIAL_STATE, "frobnicate", ctx)).lines).toEqual([
      { text: "No command frobnicate. Type help for the list.", kind: "error" },
    ]);
    expect((await run(INITIAL_STATE, "ls -ltr", ctx)).lines).toEqual([
      { text: "ls takes no options. Add | text to filter.", kind: "error" },
    ]);
    expect((await run(INITIAL_STATE, "lss", ctx)).lines).toEqual([
      { text: "No command lss. Did you mean ls?", kind: "error" },
    ]);
    expect((await run(INITIAL_STATE, "   ", ctx)).lines).toEqual([]);
  });
});
