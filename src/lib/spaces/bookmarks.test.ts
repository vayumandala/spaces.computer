import { describe, expect, it, vi } from "vitest";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import type { SessionFetch } from "./credential";
import {
  bookmarkFromRecord,
  bookmarkRecord,
  draftFollowing,
  draftOf,
  hostOf,
  isLinkable,
  normalizeUrl,
  parseTags,
  saveBookmark,
  sortBookmarks,
  tagsOf,
  type Bookmark,
} from "./bookmarks";
import { BOOKMARK_COLLECTION, TASK_COLLECTION } from "./home";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";

vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));

const ME = "did:plc:me";

function record(over: Partial<SpaceRecord> & { value?: unknown }): SpaceRecord {
  return {
    collection: BOOKMARK_COLLECTION,
    rkey: "3lk2vqm4c7s2n",
    cid: null,
    rev: "3lk2vqm4c7s2n",
    author: ME,
    value: {
      $type: BOOKMARK_COLLECTION,
      url: "https://example.com/page",
      createdAt: "2026-09-01T12:00:00.000Z",
    },
    ...over,
  };
}

function bookmark(over: Partial<Bookmark> & { rkey: string }): Bookmark {
  return { url: `https://${over.rkey}.example`, tags: [], createdAt: "2026-09-01T00:00:00.000Z", ...over };
}

describe("normalizeUrl", () => {
  it("keeps a bookmark saved without slashes, read as the host it showed", () => {
    const b = bookmarkFromRecord({
      collection: "computer.spaces.bookmark",
      rkey: "3lk2vqm4c7s2n",
      cid: null,
      rev: "",
      author: "did:plc:me",
      value: { url: "https:example.org/a", createdAt: "2026-11-01T00:00:00.000Z" },
    } as never);
    expect(b?.url).toBe("https://example.org/a");
  });

  it("refuses a scheme without its slashes, which a browser opens as a path on this site", () => {
    expect(normalizeUrl("https:evil.example/login")).toBeNull();
    expect(normalizeUrl("http:evil.example")).toBeNull();
    expect(isLinkable("https:evil.example/login")).toBe(false);
    expect(isLinkable("https:/uri/at://did:plc:x")).toBe(false);
    expect(isLinkable("https://example.com")).toBe(true);
  });

  it("adds https:// when there is no scheme", () => {
    expect(normalizeUrl("example.com")).toBe("https://example.com");
    expect(normalizeUrl("  example.com/a/b?c=1  ")).toBe("https://example.com/a/b?c=1");
  });

  it("keeps http and https as written", () => {
    expect(normalizeUrl("http://example.com/x")).toBe("http://example.com/x");
    expect(normalizeUrl("HTTPS://Example.com/X")).toBe("HTTPS://Example.com/X");
  });

  it("keeps an at:// URI as it is", () => {
    const space = "at:space/did:plc:me/computer.spaces.home/self";
    expect(normalizeUrl(space)).toBe(space);
    expect(normalizeUrl(" at://alice.example/app.bsky.feed.post/3abc ")).toBe(
      "at://alice.example/app.bsky.feed.post/3abc",
    );
  });

  it("rejects what is not a web link", () => {
    expect(normalizeUrl("")).toBeNull();
    expect(normalizeUrl("   ")).toBeNull();
    expect(normalizeUrl("hello")).toBeNull();
    expect(normalizeUrl("hello world.com")).toBeNull();
    expect(normalizeUrl("ftp://example.com")).toBeNull();
    expect(normalizeUrl("mailto:me@example.com")).toBeNull();
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("at://")).toBeNull();
    expect(normalizeUrl("at://not a did")).toBeNull();
  });

  it("reads a port as part of the host, not a scheme", () => {
    expect(normalizeUrl("localhost:3000/x")).toBe("https://localhost:3000/x");
    expect(normalizeUrl("example.com:8080")).toBe("https://example.com:8080");
  });
});

describe("hostOf", () => {
  it("is the host without www", () => {
    expect(hostOf("https://www.example.com/a?b")).toBe("example.com");
    expect(hostOf("http://sub.example.org")).toBe("sub.example.org");
  });

  it("is the account for an at:// URI", () => {
    expect(hostOf("at:space/did:plc:me/computer.spaces.home/self")).toBe("did:plc:me");
    expect(hostOf("at://alice.example/app.bsky.feed.post/3abc")).toBe("alice.example");
  });

  it("falls back to the link itself", () => {
    expect(hostOf("not a link")).toBe("not a link");
  });
});

describe("parseTags", () => {
  it("splits on commas and spaces, lowercased", () => {
    expect(parseTags("a, b  c")).toEqual(["a", "b", "c"]);
    expect(parseTags("Reading,Later")).toEqual(["reading", "later"]);
  });

  it("drops repeats and blanks", () => {
    expect(parseTags("a a, A ,, ")).toEqual(["a"]);
    expect(parseTags("")).toEqual([]);
  });

  it("keeps at most 20, each at most 64 characters", () => {
    const many = Array.from({ length: 25 }, (_, i) => `t${i}`).join(" ");
    expect(parseTags(many)).toHaveLength(20);
    expect(parseTags("x".repeat(80))[0]).toHaveLength(64);
  });
});

describe("tagsOf", () => {
  it("counts each tag, sorted by name", () => {
    expect(
      tagsOf([
        bookmark({ rkey: "a", tags: ["zed", "alpha"] }),
        bookmark({ rkey: "b", tags: ["alpha"] }),
        bookmark({ rkey: "c" }),
      ]),
    ).toEqual([
      { name: "alpha", count: 2 },
      { name: "zed", count: 1 },
    ]);
  });
});

describe("bookmarkFromRecord scheme guard", () => {
  it("drops a record whose url this app would not follow", () => {
    const rec = (url: string) => ({
      author: "did:plc:me",
      collection: BOOKMARK_COLLECTION,
      rkey: "3mv2abc",
      cid: null,
      rev: "",
      value: { url, createdAt: "2026-09-11T00:00:00.000Z" },
    });
    expect(bookmarkFromRecord(rec("javascript:alert(1)"))).toBeNull();
    expect(bookmarkFromRecord(rec("data:text/html,hi"))).toBeNull();
    expect(bookmarkFromRecord(rec("https://example.com/x"))?.url).toBe("https://example.com/x");
    expect(bookmarkFromRecord(rec("at:space/did:plc:a/computer.spaces.chat/k"))?.url).toContain("at:space/");
  });
});

describe("bookmarkFromRecord", () => {
  it("reads the fields", () => {
    const b = bookmarkFromRecord(
      record({
        value: {
          $type: BOOKMARK_COLLECTION,
          url: "https://example.com",
          title: " A page ",
          note: "why",
          tags: ["A", "b", "a"],
          createdAt: "2026-09-01T12:00:00.000Z",
          updatedAt: "2026-09-02T12:00:00.000Z",
        },
      }),
    );
    expect(b).toMatchObject({
      rkey: "3lk2vqm4c7s2n",
      url: "https://example.com",
      title: "A page",
      note: "why",
      tags: ["a", "b"],
      createdAt: "2026-09-01T12:00:00.000Z",
      updatedAt: "2026-09-02T12:00:00.000Z",
    });
  });

  it("tolerates missing and odd fields", () => {
    const b = bookmarkFromRecord(
      record({ value: { url: "https://example.com", title: "", tags: "no", note: 3 } }),
    );
    expect(b).toMatchObject({ url: "https://example.com", tags: [] });
    expect(b?.title).toBeUndefined();
    expect(b?.note).toBeUndefined();
    // No createdAt, so the date comes from the TID key.
    expect(b?.createdAt).toMatch(/^\d{4}-/);
  });

  it("is null for another collection or no url", () => {
    expect(bookmarkFromRecord(record({ collection: TASK_COLLECTION }))).toBeNull();
    expect(bookmarkFromRecord(record({ value: { title: "x" } }))).toBeNull();
    expect(bookmarkFromRecord(record({ value: null }))).toBeNull();
  });
});

describe("bookmarkRecord", () => {
  it("leaves empty fields out", () => {
    expect(
      bookmarkRecord(bookmark({ rkey: "a", url: "https://a.example", title: "  ", note: "", createdAt: "2026-09-01T00:00:00.000Z" })),
    ).toEqual({
      $type: BOOKMARK_COLLECTION,
      url: "https://a.example",
      createdAt: "2026-09-01T00:00:00.000Z",
    });
  });

  it("writes what is set", () => {
    expect(
      bookmarkRecord(
        bookmark({
          rkey: "a",
          url: "https://a.example",
          title: "A",
          note: "n",
          tags: ["x"],
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-02T00:00:00.000Z",
        }),
      ),
    ).toEqual({
      $type: BOOKMARK_COLLECTION,
      url: "https://a.example",
      title: "A",
      note: "n",
      tags: ["x"],
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-02T00:00:00.000Z",
    });
  });
});

describe("sortBookmarks", () => {
  it("is newest first, then by key", () => {
    const sorted = sortBookmarks([
      bookmark({ rkey: "a", createdAt: "2026-09-01T00:00:00.000Z" }),
      bookmark({ rkey: "c", createdAt: "2026-09-03T00:00:00.000Z" }),
      bookmark({ rkey: "b", createdAt: "2026-09-03T00:00:00.000Z" }),
    ]);
    expect(sorted.map((b) => b.rkey)).toEqual(["c", "b", "a"]);
  });
});

describe("draftFollowing", () => {
  const base: Bookmark = { rkey: "k", url: "https://example.com", title: "Old", tags: ["a"], note: "old", createdAt: "2026-09-01T12:00:00.000Z" };
  const opened = draftOf(base);
  const opening = JSON.stringify(opened);

  it("takes the newer note and title of a pristine draft", () => {
    const remote = { ...base, title: "New", note: "new", tags: ["a", "b"] };
    expect(draftFollowing(opened, opening, remote)).toEqual({ title: "New", tags: "a, b", note: "new" });
  });

  it("keeps a draft with typing in it", () => {
    const typed = { ...opened, title: "Mine" };
    expect(draftFollowing(typed, opening, { ...base, note: "new" })).toBeNull();
  });

  it("leaves a draft alone when the record is what it was", () => {
    expect(draftFollowing(opened, opening, base)).toBeNull();
  });

  it("does not take the app's own tidying for a change from elsewhere", () => {
    const typed = { title: " Old ", tags: "a,  ", note: "old" };
    expect(draftFollowing(typed, JSON.stringify(typed), base)).toBeNull();
  });

  it("takes a remote note that differs only by trailing whitespace", () => {
    expect(draftFollowing(opened, opening, { ...base, note: "old\n" })?.note).toBe("old\n");
  });

  it("takes a blank remote note as none", () => {
    expect(draftFollowing({ ...opened, note: "  " }, JSON.stringify({ ...opened, note: "  " }), { ...base, note: undefined })).toBeNull();
  });

  it("an edit after a remote update starts from the new note", () => {
    const remote = { ...base, note: "new" };
    const fresh = draftFollowing(opened, opening, remote)!;
    expect({ ...fresh, title: "Edited" }.note).toBe("new");
  });
});


describe("saving bookmark drafts", () => {
  const raw = {
    $type: BOOKMARK_COLLECTION, title: "Original", url: "https://example.com", note: "Original note ",
    tags: ["Work", "work"], createdAt: "2026-09-01T12:00:00Z", preview: { color: "teal" },
  };
  const open = (cid: string | null) => bookmarkFromRecord(record({ value: raw, cid }))!;

  it.each(["revision-a", null])("refuses a changed or deleted bookmark with original CID %s", async (cid) => {
    for (const response of [
      Response.json({ value: { ...raw, note: "Newer note", tags: ["newer"] }, cid: "revision-b" }),
      Response.json({ error: "RecordNotFound" }, { status: 400 }),
    ]) {
      const read: SessionFetch = async (path) => {
        expect(path).toContain("com.atproto.space.getRecord?");
        return response;
      };
      vi.mocked(getSessionFetch).mockResolvedValue(read);
      const opened = open(cid);
      await expect(saveBookmark(ME, opened, { ...draftOf(opened), title: "Local title" })).rejects.toThrow(/changed|deleted/);
    }
  });

  it("preserves untouched wire fields and uses the acknowledged record after a lost response", async () => {
    const opened = open(null);
    let stored = { value: raw, cid: "revision-a" };
    let puts = 0;
    const fetch: SessionFetch = async (path, init) => {
      if (path.includes("getRecord?")) return Response.json(stored);
      expect(path).toContain("com.atproto.space.putRecord");
      const { record } = JSON.parse(String(init?.body));
      stored = { value: record, cid: `saved-${++puts}` };
      if (puts === 1) throw new Error("Lost response");
      return Response.json({ cid: stored.cid });
    };
    vi.mocked(getSessionFetch).mockResolvedValue(fetch);
    const draft = { ...draftOf(opened), title: "New title" };
    await expect(saveBookmark(ME, opened, draft)).rejects.toThrow("Lost response");
    const { saved: landed } = await saveBookmark(ME, opened, draft);
    expect(puts).toBe(1);
    expect(stored.value).toEqual({ ...raw, title: "New title", updatedAt: expect.any(String) });
    expect(landed.original).toMatchObject({ value: stored.value, cid: "saved-1" });
    const { saved: next, over } = await saveBookmark(ME, landed, { ...draftOf(landed), note: "", tags: "Later" });
    expect(next.original).toMatchObject({ value: { title: "New title", tags: ["later"], preview: { color: "teal" } }, cid: "saved-2" });
    // The save reports the version it replaced.
    expect(over).toMatchObject({ cid: "saved-1" });
    expect(stored.value).not.toHaveProperty("note");
  });
});
