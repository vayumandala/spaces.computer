/**
 * Starting a chat reuses an existing one with just the two of us: mine if
 * its full member list shows that, otherwise theirs if its published member
 * list does. Mine is checked first. Either is reused only if its policy
 * limits reads to members.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return {
    ...actual,
    createSpace: vi.fn(),
    describeSpace: vi.fn(),
    listMembers: vi.fn(),
    listPublishedMembers: vi.fn(),
    putMember: vi.fn(),
    putSpaceRecord: vi.fn(),
    readRepoRecords: vi.fn(),
  };
});
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn(), forgetSpaceCredential: vi.fn() }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("@/stores/auth", () => ({ useActiveSession: () => null, useAuthStore: () => null }));
vi.mock("./preferences", () => ({ unmuteChat: vi.fn(async () => {}) }));
vi.mock("./live", () => ({ sendInvite: vi.fn(async () => {}), sendRoster: vi.fn(async () => true) }));
vi.mock("./half-made", () => ({ deleteHalfMade: vi.fn(async () => true) }));
vi.mock("./home", async (orig) => {
  const actual = await orig<typeof import("./home")>();
  return {
    ...actual,
    withHomeSpace: vi.fn(async (did: string, run: (ctx: { fetch: unknown; space: string }) => unknown) =>
      run({ fetch: vi.fn(), space: actual.homeSpaceUri(did) }),
    ),
  };
});
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { getSpaceCredential } from "./credential";
import { createSpace, describeSpace, listMembers, listPublishedMembers, putMember, putSpaceRecord, readRepoRecords } from "./client";
import { sendInvite, sendRoster } from "./live";
import { deleteHalfMade } from "./half-made";
import { CONVERSATION_COLLECTION, homeSpaceUri } from "./home";
import { acceptChatSpace, CHAT_TYPE, isOneToOne, startChat } from "./chat";
import { XrpcError } from "./errors";

const ME = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const PEER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const THIRD = "did:plc:cccccccccccccccccccccccc";
const MINE = `at:space/${ME}/${CHAT_TYPE}/3lmine0000000`;
const THEIRS = `at:space/${PEER}/${CHAT_TYPE}/3ltheirs00000`;
const NEW = `at:space/${ME}/${CHAT_TYPE}/3lnew00000000`;
const sessionFetch = vi.fn();

const member = (did: string, read = true, write = true) => ({ did, read, write, flagsKnown: true });

/** My home space lists these chats with PEER. */
function listed(...spaces: string[]) {
  vi.mocked(readRepoRecords).mockImplementation(async (_f, _host, { space }) => {
    if (space !== homeSpaceUri(ME)) throw new Error(`unexpected read of ${space}`);
    return {
      source: "listRecords",
      records: spaces.map((s, i) => ({
        collection: CONVERSATION_COLLECTION,
        rkey: `3lconv00000${i}a`,
        cid: null,
        rev: "",
        value: { space: s, peer: PEER, createdAt: "2026-09-01T10:00:00.000Z" },
      })),
    };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch as never);
  vi.mocked(getSpaceCredential).mockResolvedValue({ fetch: vi.fn() } as never);
  vi.mocked(resolveIdentity).mockResolvedValue({
    did: ME,
    pds: "https://pds.example",
    spaceHost: "https://pds.example",
  } as never);
  vi.mocked(createSpace).mockResolvedValue({ uri: NEW });
  vi.mocked(putMember).mockResolvedValue(undefined);
  readBy("member-list");
});

/** The read policy every chat's server returns. */
function readBy(policy: "member-list" | "public") {
  vi.mocked(describeSpace).mockResolvedValue({
    config: { kind: "member", policy, writePolicy: "member-list", raw: {} },
  });
}

describe("isOneToOne", () => {
  it("is me and them alone", () => {
    expect(isOneToOne([member(ME), member(PEER)], ME, PEER)).toBe(true);
    expect(isOneToOne([member(PEER)], ME, PEER)).toBe(true);
  });

  it("is not, with a reader who cannot write", () => {
    expect(isOneToOne([member(PEER), member(THIRD, true, false)], ME, PEER)).toBe(false);
  });

  it("is not, with someone whose flags the host left out", () => {
    const unknown = { did: THIRD, read: false, write: false, flagsKnown: false };
    expect(isOneToOne([member(PEER), unknown], ME, PEER)).toBe(false);
    // Explicitly neither reader nor writer: no longer a member.
    expect(isOneToOne([member(PEER), { ...unknown, flagsKnown: true }], ME, PEER)).toBe(true);
  });

  it("is not, once they are off the list", () => {
    expect(isOneToOne([member(ME)], ME, PEER)).toBe(false);
    expect(isOneToOne([member(ME), member(PEER, false, false)], ME, PEER)).toBe(false);
  });
});

describe("acceptChatSpace", () => {
  it("rechecks membership before saving a chat opened by link", async () => {
    const removed = new XrpcError(403, "NotSpaceMember", "No access");
    vi.mocked(getSpaceCredential).mockImplementation(async (_did, _fetch, space, opts) => {
      if (space === THEIRS && opts?.maxAgeMs === 0) throw removed;
      return { fetch: vi.fn() } as never;
    });
    await expect(acceptChatSpace(ME, THEIRS)).rejects.toBe(removed);
    expect(putSpaceRecord).not.toHaveBeenCalled();
  });
});

describe("startChat", () => {
  it("reuses a chat I started with them alone", async () => {
    listed(MINE);
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER)] });
    await expect(startChat(ME, PEER)).resolves.toBe(MINE);
    expect(createSpace).not.toHaveBeenCalled();
  });

  it("does not reuse mine once a read-only member is on the list", async () => {
    listed(MINE);
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER), member(THIRD, true, false)] });
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
  });

  it("does not reuse mine when the member list does not end", async () => {
    listed(MINE);
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER)], cursor: "more" });
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
  });

  /** The published member list for THEIRS. */
  const published = (...members: ReturnType<typeof member>[]) =>
    vi.mocked(listPublishedMembers).mockResolvedValue(members.length ? members : null);

  it("reuses theirs when its published member list is me alone", async () => {
    listed(THEIRS);
    published(member(ME));
    await expect(startChat(ME, PEER)).resolves.toBe(THEIRS);
    expect(listPublishedMembers).toHaveBeenCalledWith(expect.anything(), "https://pds.example", {
      space: THEIRS,
      authority: PEER,
    });
    expect(listMembers).not.toHaveBeenCalled();
    expect(createSpace).not.toHaveBeenCalled();
  });

  it("does not reuse theirs with a reader who never wrote", async () => {
    listed(THEIRS);
    published(member(ME), member(THIRD, true, false));
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
    expect(putMember).toHaveBeenCalledWith(sessionFetch, { space: NEW, did: PEER, read: true, write: true });
  });

  it("does not reuse theirs without a published member list", async () => {
    listed(THEIRS);
    published();
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
  });

  it.each(["MemberListTooLong", "MalformedResponse", "InvalidResponse"])(
    "does not reuse theirs when the published list is not a list to the end (%s)",
    async (error) => {
      listed(THEIRS);
      vi.mocked(listPublishedMembers).mockRejectedValue(new XrpcError(502, error, "cut short"));
      await expect(startChat(ME, PEER)).resolves.toBe(NEW);
    },
  );

  it("makes no second chat when the host fails reading the published list", async () => {
    for (const failure of [
      new XrpcError(503, "UpstreamFailure", "down"),
      new DOMException("The operation timed out.", "TimeoutError"),
      new TypeError("fetch failed"),
    ]) {
      listed(THEIRS);
      vi.mocked(listPublishedMembers).mockRejectedValue(failure);
      await expect(startChat(ME, PEER)).rejects.toBe(failure);
    }
    expect(createSpace).not.toHaveBeenCalled();
  });

  it("does not reuse theirs when I am not on its list", async () => {
    listed(THEIRS);
    published(member(THIRD, false, false));
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
  });

  it("makes a new chat with its members published, and names them to the syncer", async () => {
    listed();
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
    expect(createSpace).toHaveBeenCalledWith(sessionFetch, {
      type: CHAT_TYPE,
      policy: { kind: "members", publishMembers: true },
    });
    expect(sendRoster).toHaveBeenCalledWith(ME, NEW, [PEER]);
  });

  it("deletes a new chat its host refused to put in my list, uninvited", async () => {
    listed();
    vi.mocked(putSpaceRecord).mockRejectedValueOnce(new XrpcError(400, "InvalidRecord", "home refused"));
    await expect(startChat(ME, PEER)).rejects.toThrow("home refused");
    expect(deleteHalfMade).toHaveBeenCalledWith(ME, sessionFetch, NEW);
    expect(sendInvite).not.toHaveBeenCalled();
  });

  it("keeps a new chat whose bookmark may have been written", async () => {
    listed();
    vi.mocked(putSpaceRecord).mockRejectedValueOnce(new XrpcError(502, "UpstreamFailure", "no answer"));
    await expect(startChat(ME, PEER)).rejects.toThrow("no answer");
    expect(deleteHalfMade).not.toHaveBeenCalled();
  });

  it("does not reuse mine when they cannot read it", async () => {
    listed(MINE);
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER, false, true)] });
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
  });

  it("reuses neither mine nor theirs once anyone may read it", async () => {
    readBy("public");
    listed(MINE, THEIRS);
    published(member(ME));
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER)] });
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
  });

  it("does not reuse theirs when its host will not show the policy", async () => {
    listed(THEIRS);
    published(member(ME));
    vi.mocked(describeSpace).mockRejectedValue(new XrpcError(403, "Forbidden", "owner only"));
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
  });

  it("makes no second chat when the host fails reading the policy", async () => {
    listed(THEIRS);
    published(member(ME));
    const failure = new XrpcError(503, "UpstreamFailure", "down");
    vi.mocked(describeSpace).mockRejectedValue(failure);
    await expect(startChat(ME, PEER)).rejects.toBe(failure);
    expect(createSpace).not.toHaveBeenCalled();
  });

  it("makes no second chat when the host is too busy to show the policy", async () => {
    listed(MINE);
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER)] });
    const busy = new XrpcError(429, "RateLimitExceeded", "slow down");
    vi.mocked(describeSpace).mockRejectedValue(busy);
    await expect(startChat(ME, PEER)).rejects.toBe(busy);
    expect(createSpace).not.toHaveBeenCalled();
  });

  it("does not reuse a room a third account owns", async () => {
    listed(`at:space/${THIRD}/${CHAT_TYPE}/3lthird000000`);
    published(member(ME));
    await expect(startChat(ME, PEER)).resolves.toBe(NEW);
    expect(listPublishedMembers).not.toHaveBeenCalled();
  });

  it("picks mine over theirs", async () => {
    listed(THEIRS, MINE);
    published(member(ME));
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER)] });
    await expect(startChat(ME, PEER)).resolves.toBe(MINE);
    expect(listPublishedMembers).not.toHaveBeenCalled();
  });

  it("falls back to theirs when mine has grown", async () => {
    listed(MINE, THEIRS);
    published(member(ME));
    vi.mocked(listMembers).mockResolvedValue({ members: [member(PEER), member(THIRD, true, false)] });
    await expect(startChat(ME, PEER)).resolves.toBe(THEIRS);
  });
});
