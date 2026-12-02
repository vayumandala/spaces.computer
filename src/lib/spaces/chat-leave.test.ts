/**
 * Leaving a chat first deletes my messages, read from my own repo with my
 * session. If that fails, the conversation stays in the list.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { XrpcError } from "./errors";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return { ...actual, createSpaceRecord: vi.fn(), deleteSpaceRecord: vi.fn(), readRepoRecords: vi.fn() };
});
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn(), forgetSpaceCredential: vi.fn() }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));
vi.mock("@/lib/identity/resolve", () => ({ resolveIdentity: vi.fn() }));
vi.mock("@/stores/auth", () => ({ useActiveSession: () => null, useAuthStore: () => null }));
vi.mock("./preferences", () => ({
  removeChat: vi.fn(async () => {}),
  restoreChat: vi.fn(async () => {}),
  readPreferences: vi.fn(),
  isRemovedChat: (p: { removedChats: string[] }, space: string) => p.removedChats.includes(space),
}));
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { getSpaceCredential } from "./credential";
import { createSpaceRecord, deleteSpaceRecord, readRepoRecords } from "./client";
import { CONVERSATION_COLLECTION, homeSpaceUri } from "./home";
import { resolveIdentity } from "@/lib/identity/resolve";
import {
  MESSAGE_COLLECTION,
  PREFERENCES_UNREADABLE,
  chatWrite,
  forgetConversation,
  leaveChat,
  rememberConversation,
  sendMessage,
} from "./chat";
import { readPreferences, removeChat, restoreChat } from "./preferences";
import { Refusal } from "./errors";

const ME = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const OWNER = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const CHAT = `at:space/${OWNER}/computer.spaces.chat/3lk2vqm4c7s2n`;
const sessionFetch = vi.fn();
const homeFetch = vi.fn();

const message = (rkey: string) => ({ collection: MESSAGE_COLLECTION, rkey, cid: null, rev: "", value: {} });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch as never);
  vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
  // The home space is readable. No credential is requested for the chat space.
  vi.mocked(getSpaceCredential).mockImplementation(async (_did, _f, space) => {
    if (space !== homeSpaceUri(ME)) throw new XrpcError(403, "NotAuthorized", "no");
    return { fetch: homeFetch } as never;
  });
  vi.mocked(resolveIdentity).mockResolvedValue({ did: ME, pds: "https://pds.example" } as never);
});

/** Home space reads list the conversation. Each test handles chat reads. */
function readsOf(chat: Awaited<ReturnType<typeof readRepoRecords>> | Error) {
  vi.mocked(readRepoRecords).mockImplementation(async (_f, _host, { space }) => {
    if (space === homeSpaceUri(ME)) {
      return {
        source: "listRecords",
        records: [
          {
            collection: CONVERSATION_COLLECTION,
            rkey: "3lconv000000a",
            cid: null,
            rev: "",
            value: { space: CHAT, peer: OWNER, createdAt: "2026-09-01T10:00:00.000Z" },
          },
        ],
      };
    }
    if (chat instanceof Error) throw chat;
    return chat;
  });
}

const deletedCollections = () => vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.collection);

describe("leaveChat", () => {
  it("deletes my messages, read from my own repo, then the conversation", async () => {
    readsOf({ source: "listRecords", records: [message("3lmsg0000000a"), message("3lmsg0000000b")] });
    await leaveChat(ME, CHAT);
    expect(readRepoRecords).toHaveBeenCalledWith(sessionFetch, null, { space: CHAT, repo: ME });
    expect(getSpaceCredential).not.toHaveBeenCalledWith(ME, sessionFetch, CHAT);
    expect(deletedCollections()).toEqual([MESSAGE_COLLECTION, MESSAGE_COLLECTION, CONVERSATION_COLLECTION]);
  });

  it("marks the chat removed before its record goes, so it is not filed again from my spaces", async () => {
    readsOf({ source: "listRecords", records: [] });
    let removedFirst = false;
    vi.mocked(removeChat).mockImplementation(async () => {
      removedFirst = vi.mocked(deleteSpaceRecord).mock.calls.length === 0;
      return {} as never;
    });
    await forgetConversation(ME, CHAT);
    expect(removeChat).toHaveBeenCalledWith(ME, CHAT);
    expect(removedFirst).toBe(true);
    expect(deletedCollections()).toEqual([CONVERSATION_COLLECTION]);
  });

  it("still takes the chat off the list when the removed mark cannot be saved", async () => {
    readsOf({ source: "listRecords", records: [] });
    vi.mocked(removeChat).mockRejectedValue(new Error("The removed chats list is full."));
    await forgetConversation(ME, CHAT);
    expect(deletedCollections()).toEqual([CONVERSATION_COLLECTION]);
  });

  it("lists a chat accepted again, but not one only found among my spaces", async () => {
    readsOf({ source: "listRecords", records: [] });
    vi.mocked(restoreChat).mockResolvedValue({} as never);
    vi.mocked(readPreferences).mockResolvedValue({ removedChats: [] } as never);
    await rememberConversation(ME, CHAT, OWNER, { restore: false }).catch(() => {});
    expect(restoreChat).not.toHaveBeenCalled();
    await rememberConversation(ME, CHAT, OWNER).catch(() => {});
    expect(restoreChat).toHaveBeenCalledWith(ME, CHAT);
  });

  it("files nothing from my spaces for a chat removed since it was found, or when that cannot be read", async () => {
    readsOf({ source: "listRecords", records: [] });
    vi.mocked(readPreferences).mockResolvedValue({ removedChats: [CHAT] } as never);
    await expect(rememberConversation(ME, CHAT, OWNER, { restore: false })).rejects.toThrow(Refusal);
    vi.mocked(readPreferences).mockRejectedValue(new Error("offline"));
    // Unreadable preferences are not a refusal, so the caller retries later.
    await expect(rememberConversation(ME, CHAT, OWNER, { restore: false })).rejects.toMatchObject({
      error: PREFERENCES_UNREADABLE,
    });
    expect(restoreChat).not.toHaveBeenCalled();
  });

  it("still finds and deletes my messages once the owner has revoked my read access", async () => {
    readsOf({ source: "listRecords", records: [message("3lmsg0000000a")] });
    await leaveChat(ME, CHAT);
    expect(deletedCollections()).toEqual([MESSAGE_COLLECTION, CONVERSATION_COLLECTION]);
  });

  it("treats a space that is gone as nothing to delete", async () => {
    readsOf(new XrpcError(404, "SpaceNotFound", "gone"));
    await leaveChat(ME, CHAT);
    expect(deletedCollections()).toEqual([CONVERSATION_COLLECTION]);
  });

  it.each([
    ["a refusal", new XrpcError(403, "NotAuthorized", "no")],
    ["a generic 404", new XrpcError(404, "NotFound", "no such method")],
    ["an unexpected failure", new XrpcError(500, "UpstreamFailure", "boom")],
  ])("keeps the conversation and throws on %s", async (_name, error) => {
    readsOf(error);
    await expect(leaveChat(ME, CHAT)).rejects.toBe(error);
    expect(deleteSpaceRecord).not.toHaveBeenCalled();
  });

  it("keeps the conversation when a message fails to delete", async () => {
    readsOf({ source: "listRecords", records: [message("3lmsg0000000a")] });
    const error = new XrpcError(500, "UpstreamFailure", "boom");
    vi.mocked(deleteSpaceRecord).mockRejectedValue(error);
    await expect(leaveChat(ME, CHAT)).rejects.toBe(error);
    expect(deletedCollections()).toEqual([MESSAGE_COLLECTION]);
  });
});

describe("leaveChat with writes going", () => {
  it("waits for a send already going, so its message is among those deleted", async () => {
    let land!: () => void;
    const landed: string[] = [];
    const going = chatWrite(ME, CHAT, async () => {
      await new Promise<void>((resolve) => (land = resolve));
      landed.push("3lmsg0000000c");
    });
    vi.mocked(readRepoRecords).mockImplementation(async (_f, _host, { space }) => {
      if (space === homeSpaceUri(ME)) return { source: "listRecords", records: [] };
      return { source: "listRecords", records: landed.map(message) };
    });
    const leaving = leaveChat(ME, CHAT);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readRepoRecords).not.toHaveBeenCalled();
    land();
    await going;
    await leaving;
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual(["3lmsg0000000c"]);
  });

  it("lets a send whose upload was going when leaving started land, then deletes it", async () => {
    let uploaded!: () => void;
    const landed: string[] = [];
    vi.mocked(createSpaceRecord).mockImplementation(async () => {
      landed.push("3lmsg0000000d");
      return { uri: `at://${ME}/${MESSAGE_COLLECTION}/3lmsg0000000d` } as never;
    });
    vi.mocked(readRepoRecords).mockImplementation(async (_f, _host, { space }) => {
      if (space === homeSpaceUri(ME)) return { source: "listRecords", records: [] };
      return { source: "listRecords", records: landed.map(message) };
    });
    const sending = chatWrite(ME, CHAT, async () => {
      await new Promise<void>((resolve) => (uploaded = resolve));
      return sendMessage(ME, CHAT, "with a file", { admitted: true });
    });
    const leaving = leaveChat(ME, CHAT);
    await new Promise((resolve) => setTimeout(resolve, 20));
    uploaded();
    await expect(sending).resolves.toBe("3lmsg0000000d");
    await leaving;
    expect(vi.mocked(deleteSpaceRecord).mock.calls.map(([, at]) => at.rkey)).toEqual(["3lmsg0000000d"]);
    // A plain send (no uploads) is also refused while leaving.
    vi.mocked(readRepoRecords).mockClear();
    let fail!: (e: Error) => void;
    vi.mocked(readRepoRecords).mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
    const again = leaveChat(ME, CHAT);
    await vi.waitFor(() => expect(readRepoRecords).toHaveBeenCalled());
    await expect(sendMessage(ME, CHAT, "late")).rejects.toBeInstanceOf(Refusal);
    const error = new XrpcError(500, "UpstreamFailure", "boom");
    fail(error);
    await expect(again).rejects.toBe(error);
  });

  it("refuses a write that starts while leaving, and allows one once leaving has failed", async () => {
    let fail!: (e: Error) => void;
    vi.mocked(readRepoRecords).mockImplementation(
      () => new Promise((_resolve, reject) => (fail = reject)),
    );
    const leaving = leaveChat(ME, CHAT);
    await vi.waitFor(() => expect(readRepoRecords).toHaveBeenCalled());
    const run = vi.fn(async () => "sent");
    await expect(chatWrite(ME, CHAT, run)).rejects.toBeInstanceOf(Refusal);
    expect(run).not.toHaveBeenCalled();
    // Other chats and accounts are not blocked.
    await expect(chatWrite(OWNER, CHAT, run)).resolves.toBe("sent");
    const error = new XrpcError(500, "UpstreamFailure", "boom");
    fail(error);
    await expect(leaving).rejects.toBe(error);
    await expect(chatWrite(ME, CHAT, run)).resolves.toBe("sent");
  });

  it("refuses writes until the last of two overlapping leaves settles", async () => {
    const fails: ((e: Error) => void)[] = [];
    vi.mocked(readRepoRecords).mockImplementation(
      () => new Promise((_resolve, reject) => fails.push(reject)),
    );
    const first = leaveChat(ME, CHAT);
    const second = leaveChat(ME, CHAT);
    await vi.waitFor(() => expect(fails).toHaveLength(2));
    const run = vi.fn(async () => "sent");
    const error = new XrpcError(500, "UpstreamFailure", "boom");
    fails[0](error);
    await expect(first).rejects.toBe(error);
    await expect(chatWrite(ME, CHAT, run)).rejects.toBeInstanceOf(Refusal);
    expect(run).not.toHaveBeenCalled();
    fails[1](error);
    await expect(second).rejects.toBe(error);
    await expect(chatWrite(ME, CHAT, run)).resolves.toBe("sent");
  });
});
