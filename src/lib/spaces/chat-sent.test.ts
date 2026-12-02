import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return { ...actual, readNewestRecords: vi.fn(), createSpaceRecord: vi.fn() };
});
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { createSpaceRecord, readNewestRecords } from "./client";
import { MESSAGE_COLLECTION, findSentMessage, mayHaveLanded, sendMessage } from "./chat";
import { Refusal, XrpcError } from "./errors";

const ME = "did:plc:abc123";
const CHAT = `at:space/${ME}/computer.spaces.chat/3mabcdefghij2`;
const AT = "2026-11-26T12:00:00.123Z";
const row = (rkey: string, value: unknown) => ({ collection: MESSAGE_COLLECTION, rkey, cid: "c", value, rev: "", author: ME });

describe("a send whose answer was lost", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(async () => new Response());
  });

  it("sends the sent time it is given, so a later look can find it", async () => {
    vi.mocked(createSpaceRecord).mockResolvedValue({ uri: `${CHAT}/${ME}/${MESSAGE_COLLECTION}/3mabcdefghik2` });
    await sendMessage(ME, CHAT, "hi", { createdAt: AT, admitted: true });
    expect(vi.mocked(createSpaceRecord).mock.calls[0][1].record).toMatchObject({ text: "hi", createdAt: AT });
  });

  it("is found by its sent time and text among my newest", async () => {
    vi.mocked(readNewestRecords).mockResolvedValue({
      records: [row("3mk3", { text: "hi", createdAt: "2026-11-26T12:00:01.000Z" }), row("3mk2", { text: "hi", createdAt: AT })],
      cursor: null,
    });
    expect(await findSentMessage(ME, CHAT, AT, "hi")).toBe("3mk2");
    expect(vi.mocked(readNewestRecords).mock.calls[0][2]).toMatchObject({ space: CHAT, repo: ME, collection: MESSAGE_COLLECTION });
  });

  it("is not found when only the text or only the time matches", async () => {
    vi.mocked(readNewestRecords).mockResolvedValue({
      records: [row("3mk3", { text: "hi", createdAt: "2026-11-26T12:00:01.000Z" }), row("3mk2", { text: "hey", createdAt: AT })],
      cursor: null,
    });
    expect(await findSentMessage(ME, CHAT, AT, "hi")).toBeNull();
  });

  it("is looked for only when the host may have taken it", () => {
    expect(mayHaveLanded(new TypeError("Failed to fetch"))).toBe(true);
    expect(mayHaveLanded(new XrpcError(502, "UpstreamFailure", "no answer"))).toBe(true);
    expect(mayHaveLanded(new XrpcError(400, "InvalidRequest", "bad"))).toBe(false);
    expect(mayHaveLanded(new Refusal("Too long."))).toBe(false);
  });
});
