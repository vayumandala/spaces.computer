import { describe, expect, it, vi } from "vitest";
import { browseSpaceLink, resolveRecordAuthor } from "./record-link";

describe("resolveRecordAuthor", () => {
  it("passes a DID author through", async () => {
    const resolve = vi.fn(async (a: string) => (a.startsWith("did:") ? a : null));
    expect(await resolveRecordAuthor("did:plc:abc", resolve)).toEqual({ ok: true, did: "did:plc:abc" });
  });

  it("resolves a handle author to its DID", async () => {
    const resolve = vi.fn(async () => "did:plc:abc");
    expect(await resolveRecordAuthor("alice.example.com", resolve)).toEqual({ ok: true, did: "did:plc:abc" });
    expect(resolve).toHaveBeenCalledWith("alice.example.com");
  });

  it("names a handle that does not resolve", async () => {
    expect(await resolveRecordAuthor("nobody.example.com", async () => null)).toEqual({
      ok: false,
      message: "Couldn't find @nobody.example.com.",
    });
  });

  it("treats a failed lookup as not found", async () => {
    const resolve = async () => {
      throw new Error("offline");
    };
    expect(await resolveRecordAuthor("alice.example.com", resolve)).toMatchObject({ ok: false });
  });
});

describe("browsing links in content", () => {
  const space = "at:space/owner.example/computer.spaces.chat/room";
  const checkedSpace = "at:space/did:plc:owner/computer.spaces.chat/room";

  it("queues a chat as a space to browse and waits for the checked owner", () => {
    const open = vi.fn();
    const link = browseSpaceLink(space, open)!;
    expect(link).toMatchObject({ kind: "open", uri: space });
    expect(open).not.toHaveBeenCalled();
    link.onOpen(checkedSpace);
    expect(open).toHaveBeenCalledWith(checkedSpace);
  });

  it("defers a linked record and keeps its writer, collection and key", () => {
    const open = vi.fn();
    const link = browseSpaceLink(`${space}/writer.example/computer.spaces.message/message1`, open)!;
    expect(link).toMatchObject({ kind: "open", uri: space });
    expect(open).not.toHaveBeenCalled();
    link.onOpen(checkedSpace);
    expect(open).toHaveBeenCalledWith(checkedSpace, expect.objectContaining({
      author: { raw: "writer.example", isDid: false },
      collection: "computer.spaces.message",
      rkey: "message1",
    }));
  });

  it("leaves ordinary public repo links to the caller", () => {
    const open = vi.fn();
    expect(browseSpaceLink("at://writer.example/app.bsky.feed.post/post", open)).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });
});
