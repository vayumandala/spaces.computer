/**
 * Shared folders: reading everyone's files, the caps on mine, and adding
 * and deleting my files.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { XrpcError } from "./errors";

vi.mock("./client", async (orig) => {
  const actual = await orig<typeof import("./client")>();
  return { ...actual, createSpaceRecord: vi.fn(), deleteSpaceRecord: vi.fn(), readRepoRecords: vi.fn(), uploadBlob: vi.fn() };
});
vi.mock("./credential", () => ({ getSpaceCredential: vi.fn(), forgetSpaceCredential: vi.fn() }));
vi.mock("@/lib/auth/oauth-client", () => ({ getSessionFetch: vi.fn() }));

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { createSpaceRecord, deleteSpaceRecord, readRepoRecords, uploadBlob, type UploadedBlobRef } from "./client";
import { getSpaceCredential } from "./credential";
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from "./files";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  addFolderFile,
  folderRefusal,
  lastMyFolderRecords,
  myFolderRecordsQuery,
  readFolderFiles,
  readMyFolderRecords,
  removeFolderFile,
} from "./folders";
import { FILE_COLLECTION } from "./home";
import { dateToTid } from "./tid";
import type { SessionFetch } from "./credential";

const ME = "did:plc:me000";
const PRIYA = "did:plc:priya456";
const FOLDER = `at:space/${PRIYA}/computer.spaces.folder/3mabcdefghik2`;
const sessionFetch: SessionFetch = async () => new Response();
const blobRef: UploadedBlobRef = { $type: "blob", ref: { $link: "bafynew" }, mimeType: "text/plain", size: 2 };
/** Fixed read time so tests don't depend on the clock. */
const NOW = Date.parse("2026-10-23T12:00:00.000Z");

const fileRecord = (author: string, rkey: string, value: Record<string, unknown>) => ({
  collection: FILE_COLLECTION,
  author,
  rkey,
  value: {
    $type: FILE_COLLECTION,
    file: { $type: "blob", ref: { $link: `bafy${rkey}` }, mimeType: "image/png", size: 10 },
    ...value,
  },
});

/** A file blob with a valid CID unless another is given. */
const blobOf = (link = "bafkreiokay", more: Record<string, unknown> = {}) => ({
  $type: "blob",
  ref: { $link: link },
  mimeType: "image/png",
  size: 10,
  ...more,
});

/** The caps only look at name and size. */
const sized = (name: string, size: number) => ({ name, size }) as File;

describe("readFolderFiles", () => {
  it("lists everyone's files, newest first", () => {
    const files = readFolderFiles([
      fileRecord(ME, "3maaa", { name: "old.png", createdAt: "2026-10-01T10:00:00.000Z" }),
      fileRecord(PRIYA, "3mbbb", { name: "new.png", createdAt: "2026-10-20T10:00:00.000Z" }),
      fileRecord(PRIYA, "3mccc", { name: "middle.png", createdAt: "2026-10-10T10:00:00+02:00" }),
    ], NOW);
    expect(files.map((f) => [f.author, f.name])).toEqual([
      [PRIYA, "new.png"],
      [PRIYA, "middle.png"],
      [ME, "old.png"],
    ]);
    expect(files[0]).toMatchObject({ cid: "bafy3mbbb", mimeType: "image/png", size: 10, rkey: "3mbbb" });
  });

  it("leaves out other records and files without a blob, and names a nameless file", () => {
    const files = readFolderFiles([
      { collection: "computer.spaces.about", author: PRIYA, rkey: "self", value: { name: "Trip" } },
      { collection: FILE_COLLECTION, author: ME, rkey: "3mnob", value: { name: "no blob" } },
      fileRecord(ME, "3mnon", { name: "  ", createdAt: "2026-10-01T10:00:00.000Z" }),
    ], NOW);
    expect(files.map((f) => f.name)).toEqual(["file"]);
  });

  it("holds one entry per writer and key, and puts a file with no time last", () => {
    const files = readFolderFiles([
      fileRecord(ME, "3maaa", { name: "undated" }),
      fileRecord(PRIYA, "3mbbb", { name: "dated", createdAt: "2026-10-20T10:00:00.000Z" }),
      fileRecord(PRIYA, "3mbbb", { name: "dated", createdAt: "2026-10-20T10:00:00.000Z" }),
    ], NOW);
    expect(files.map((f) => f.name)).toEqual(["dated", "undated"]);
  });

  it("leaves out a file whose key or blob CID does not read as one", () => {
    const files = readFolderFiles([
      fileRecord(PRIYA, "self.v1:a~b-c_d", { name: "odd key", file: blobOf() }),
      fileRecord(PRIYA, "k".repeat(512), { name: "long key", file: blobOf() }),
      fileRecord(PRIYA, "3mplain", { name: "plain" }),
      fileRecord(PRIYA, ".", { name: "dot", file: blobOf() }),
      fileRecord(PRIYA, "..", { name: "two dots", file: blobOf() }),
      fileRecord(PRIYA, "a b", { name: "space", file: blobOf() }),
      fileRecord(PRIYA, "a/b", { name: "slash", file: blobOf() }),
      fileRecord(PRIYA, "k".repeat(513), { name: "too long key", file: blobOf() }),
      { ...fileRecord(PRIYA, "3mnumkey", { name: "number key", file: blobOf() }), rkey: 12345678 as unknown as string },
      fileRecord(PRIYA, "3mshort", { name: "short cid", file: blobOf("bafy") }),
      fileRecord(PRIYA, "3mtoolong", { name: "long cid", file: blobOf("b".repeat(129)) }),
      fileRecord(PRIYA, "3mmarkup", { name: "markup cid", file: blobOf("bafy<img src=x>") }),
      fileRecord(PRIYA, "3mnumber", { name: "number cid", file: { ...blobOf(), ref: { $link: 12345678 } } }),
    ], NOW);
    expect(files.map((f) => f.name).sort()).toEqual(["long key", "odd key", "plain"]);
  });

  it("shows a name past the lexicon's caps as file", () => {
    // 60 graphemes, each an "a" with five accents, for 660 bytes.
    const heavy = `a${"\u0301".repeat(5)}`.repeat(60);
    const files = readFolderFiles([
      fileRecord(PRIYA, "3mfits", { name: "n".repeat(128), createdAt: "2026-10-03T10:00:00.000Z" }),
      fileRecord(PRIYA, "3mlong", { name: "n".repeat(129), createdAt: "2026-10-02T10:00:00.000Z" }),
      fileRecord(PRIYA, "3mheavy", { name: heavy, createdAt: "2026-10-01T10:00:00.000Z" }),
    ], NOW);
    expect(files.map((f) => f.name)).toEqual(["n".repeat(128), "file", "file"]);
  });

  it("goes by createdAt at most five minutes ahead, else the key's time, else no time", () => {
    const tid = (iso: string) => dateToTid(new Date(iso));
    const files = readFolderFiles([
      fileRecord(PRIYA, tid("2026-10-01T00:00:00.000Z"), { name: "ahead, keyed", createdAt: "2027-01-01T00:00:00.000Z" }),
      fileRecord(PRIYA, tid("2026-10-10T00:00:00.000Z"), { name: "unreadable, keyed", createdAt: "soon" }),
      fileRecord(ME, "3mfast", { name: "five minutes fast", createdAt: "2026-10-23T12:05:00.000Z" }),
      fileRecord(ME, "3mfaster", { name: "past five minutes", createdAt: "2026-10-23T12:05:00.001Z" }),
      fileRecord(ME, "3mdated", { name: "dated", createdAt: "2026-10-05T00:00:00.000Z" }),
      fileRecord(PRIYA, tid("2030-01-01T00:00:00.000Z"), { name: "key ahead too", createdAt: "2031-01-01T00:00:00.000Z" }),
    ], NOW);
    expect(files.map((f) => [f.name, f.createdAt])).toEqual([
      ["five minutes fast", "2026-10-23T12:05:00.000Z"],
      ["unreadable, keyed", "2026-10-10T00:00:00.000Z"],
      ["dated", "2026-10-05T00:00:00.000Z"],
      ["ahead, keyed", "2026-10-01T00:00:00.000Z"],
      // No time sorts last, later key first.
      ["key ahead too", null],
      ["past five minutes", null],
    ]);
  });

  it("shows each writer's newest files only, as many as anyone can add", () => {
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    const theirs = Array.from({ length: MAX_FILES + 1 }, (_, i) =>
      fileRecord(PRIYA, `3mp${String(i).padStart(3, "0")}`, {
        name: `p${i}`,
        createdAt: new Date(start + i * 60_000).toISOString(),
      }),
    );
    const files = readFolderFiles(
      [...theirs, fileRecord(ME, "3mmine", { name: "mine", createdAt: "2026-09-01T00:00:00.000Z" })],
      NOW,
    );
    expect(files.filter((f) => f.author === PRIYA)).toHaveLength(MAX_FILES);
    expect(files.map((f) => f.name)).not.toContain("p0");
    expect(files[0].name).toBe(`p${MAX_FILES}`);
    expect(files.at(-1)?.name).toBe("mine");
  });

  it("never holds back the viewer's own files, so each can be deleted", () => {
    const mine = Array.from({ length: MAX_FILES + 2 }, (_, i) =>
      fileRecord(ME, `3mm${String(i).padStart(3, "0")}`, { name: `m${i}`, createdAt: "2026-10-01T00:00:00.000Z" }),
    );
    expect(readFolderFiles(mine, NOW, ME)).toHaveLength(MAX_FILES + 2);
    expect(readFolderFiles(mine, NOW, PRIYA)).toHaveLength(MAX_FILES);
  });

  it("reads a size that is not a whole number of bytes as 0", () => {
    const files = readFolderFiles([
      fileRecord(PRIYA, "3mneg", { name: "negative", file: blobOf(undefined, { size: -5 }) }),
      fileRecord(PRIYA, "3mhalf", { name: "fraction", file: blobOf(undefined, { size: 1.5 }) }),
      fileRecord(PRIYA, "3mtext", { name: "text", file: blobOf(undefined, { size: "10" }) }),
      fileRecord(PRIYA, "3mwhole", { name: "whole", file: blobOf(undefined, { size: 2048 }) }),
    ], NOW);
    expect(Object.fromEntries(files.map((f) => [f.name, f.size]))).toEqual({
      negative: 0,
      fraction: 0,
      text: 0,
      whole: 2048,
    });
  });
});

describe("folderRefusal", () => {
  it("takes a file that fits", () => {
    expect(folderRefusal([], sized("a.txt", 2), null)).toBeNull();
  });

  it("stops at the count, the size per file and the total, mine only", () => {
    const full = Array.from({ length: MAX_FILES }, () => ({ size: 1 }));
    expect(folderRefusal(full, sized("a.txt", 2), null)).toBe(`You have ${MAX_FILES} files here. Delete one to make room.`);
    expect(folderRefusal([], sized("big.mov", MAX_FILE_BYTES + 1), null)).toMatch(/^big\.mov is .*The limit is 10 MB per file\.$/);
    expect(folderRefusal([], sized("a.mov", 6 * 1024 * 1024), 5 * 1024 * 1024)).toMatch(/The limit is 5\.0 MB per file\.$/);
    const heavy = [{ size: MAX_TOTAL_BYTES - 1 }];
    expect(folderRefusal(heavy, sized("a.txt", 2), null)).toMatch(
      /^Not enough space for a\.txt\. .* of 100 MB used\.$/,
    );
  });

  it("names a file without a name as file", () => {
    expect(folderRefusal([], sized("", MAX_FILE_BYTES + 1), null)).toMatch(/^file is /);
  });

  it("refuses a name past the file lexicon's cap", () => {
    const name = `${"n".repeat(129)}.txt`;
    expect(folderRefusal([], sized(name, 2), null)).toBe(`The name ${name} is too long.`);
  });
});

describe("addFolderFile", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    vi.mocked(getSpaceCredential).mockResolvedValue({} as Awaited<ReturnType<typeof getSpaceCredential>>);
    vi.mocked(uploadBlob).mockResolvedValue(blobRef);
    vi.mocked(createSpaceRecord).mockResolvedValue({ uri: `${FOLDER}/${ME}/computer.spaces.file/3mnewkey`, cid: "bafyrec" } as Awaited<
      ReturnType<typeof createSpaceRecord>
    >);
  });

  it("asks the host first, then puts the blob on my PDS and the record in my repo there", async () => {
    const file = new File(["hi"], "notes.txt", { type: "text/plain" });
    expect(await addFolderFile(ME, FOLDER, file)).toBe("3mnewkey");
    expect(getSpaceCredential).toHaveBeenCalledWith(ME, sessionFetch, FOLDER, { maxAgeMs: 30_000 });
    // Checked before the upload and again before the record.
    const asked = vi.mocked(getSpaceCredential).mock.invocationCallOrder;
    expect(asked).toHaveLength(2);
    expect(asked[0]).toBeLessThan(vi.mocked(uploadBlob).mock.invocationCallOrder[0]);
    expect(asked[1]).toBeGreaterThan(vi.mocked(uploadBlob).mock.invocationCallOrder[0]);
    expect(asked[1]).toBeLessThan(vi.mocked(createSpaceRecord).mock.invocationCallOrder[0]);
    expect(uploadBlob).toHaveBeenCalledWith(sessionFetch, file, "text/plain");
    expect(createSpaceRecord).toHaveBeenCalledWith(sessionFetch, {
      space: FOLDER,
      repo: ME,
      collection: FILE_COLLECTION,
      record: { $type: FILE_COLLECTION, file: blobRef, name: "notes.txt", createdAt: expect.any(String) },
    });
  });

  it("uploads nothing into a folder that no longer lets me in", async () => {
    vi.mocked(getSpaceCredential).mockRejectedValue(new XrpcError(403, "NotAuthorized", "Not a member"));
    await expect(addFolderFile(ME, FOLDER, new File(["hi"], "a.txt"))).rejects.toMatchObject({ error: "NotAuthorized" });
    expect(uploadBlob).not.toHaveBeenCalled();
    expect(createSpaceRecord).not.toHaveBeenCalled();
  });

  it("writes no record when I was removed while the file uploaded", async () => {
    vi.mocked(getSpaceCredential)
      .mockResolvedValueOnce({} as Awaited<ReturnType<typeof getSpaceCredential>>)
      .mockRejectedValueOnce(new XrpcError(403, "NotAuthorized", "Not a member"));
    await expect(addFolderFile(ME, FOLDER, new File(["hi"], "a.txt"))).rejects.toMatchObject({ error: "NotAuthorized" });
    expect(uploadBlob).toHaveBeenCalledTimes(1);
    expect(createSpaceRecord).not.toHaveBeenCalled();
  });

  it("refuses a name too long before uploading anything", async () => {
    const name = `${"n".repeat(129)}.txt`;
    await expect(addFolderFile(ME, FOLDER, new File(["hi"], name))).rejects.toMatchObject({
      message: `The name ${name} is too long.`,
    });
    expect(uploadBlob).not.toHaveBeenCalled();
  });

  it("asks to sign in again when there is no session", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(null);
    await expect(addFolderFile(ME, FOLDER, new File(["hi"], "a.txt"))).rejects.toMatchObject({ status: 401 });
    expect(uploadBlob).not.toHaveBeenCalled();
  });
});

describe("removeFolderFile", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
  });

  it("deletes my record in the folder", async () => {
    vi.mocked(deleteSpaceRecord).mockResolvedValue(undefined);
    await removeFolderFile(ME, FOLDER, "3maaa");
    expect(deleteSpaceRecord).toHaveBeenCalledWith(sessionFetch, {
      space: FOLDER,
      repo: ME,
      collection: FILE_COLLECTION,
      rkey: "3maaa",
    });
  });

  it("counts a file already gone as deleted, and rethrows anything else", async () => {
    vi.mocked(deleteSpaceRecord).mockRejectedValueOnce(new XrpcError(400, "RecordNotFound", "Could not locate record"));
    await expect(removeFolderFile(ME, FOLDER, "3maaa")).resolves.toBeUndefined();
    vi.mocked(deleteSpaceRecord).mockRejectedValueOnce(new XrpcError(500, "UpstreamFailure", "The host fell over"));
    await expect(removeFolderFile(ME, FOLDER, "3maaa")).rejects.toMatchObject({ status: 500 });
  });
});

describe("readMyFolderRecords", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
  });

  it("reads my repo in the folder with my own session, as my records", async () => {
    vi.mocked(readRepoRecords).mockResolvedValue({
      records: [{ collection: FILE_COLLECTION, rkey: "3maaa", cid: "bafyrec", rev: "", value: { name: "a.txt" } }],
      source: "listRecords",
    } as Awaited<ReturnType<typeof readRepoRecords>>);
    expect(await readMyFolderRecords(ME, FOLDER)).toEqual([
      { collection: FILE_COLLECTION, author: ME, rkey: "3maaa", value: { name: "a.txt" } },
    ]);
    expect(readRepoRecords).toHaveBeenCalledWith(sessionFetch, null, { space: FOLDER, repo: ME });
  });

  it("asks to sign in again when there is no session", async () => {
    vi.mocked(getSessionFetch).mockResolvedValue(null);
    await expect(readMyFolderRecords(ME, FOLDER)).rejects.toMatchObject({ status: 401 });
    expect(readRepoRecords).not.toHaveBeenCalled();
  });
});

describe("myFolderRecordsQuery", () => {
  const OTHER = `at:space/${PRIYA}/computer.spaces.folder/3mabcdefghik3`;
  const mine = (...rkeys: string[]) =>
    ({
      records: rkeys.map((rkey) => ({ collection: FILE_COLLECTION, rkey, cid: "bafyrec", rev: "", value: {} })),
      source: "listRecords",
    }) as Awaited<ReturnType<typeof readRepoRecords>>;
  let client: QueryClient;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getSessionFetch).mockResolvedValue(sessionFetch);
    client = new QueryClient();
  });

  it("reads my files again when my repo's revision changes, the last read standing in meanwhile", async () => {
    vi.mocked(readRepoRecords).mockResolvedValueOnce(mine("3maaa")).mockResolvedValueOnce(mine("3maaa", "3mbbb"));
    const observer = new QueryObserver(client, myFolderRecordsQuery(ME, FOLDER, "3mrev1", true));
    const stop = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(1));

    observer.setOptions(myFolderRecordsQuery(ME, FOLDER, "3mrev2", true));
    expect(observer.getCurrentResult()).toMatchObject({ isPlaceholderData: true, isPending: false });
    expect(observer.getCurrentResult().data).toHaveLength(1);
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(2));
    expect(observer.getCurrentResult().isPlaceholderData).toBe(false);
    expect(readRepoRecords).toHaveBeenCalledTimes(2);
    stop();
  });

  it("lets no other folder's or account's read stand in", async () => {
    vi.mocked(readRepoRecords).mockResolvedValue(mine("3maaa"));
    const observer = new QueryObserver(client, myFolderRecordsQuery(ME, FOLDER, "3mrev1", true));
    const stop = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(1));

    observer.setOptions(myFolderRecordsQuery(ME, OTHER, "3mrev1", true));
    expect(observer.getCurrentResult()).toMatchObject({ isPending: true, data: undefined });
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(1));

    observer.setOptions(myFolderRecordsQuery(PRIYA, OTHER, "3mrev1", true));
    expect(observer.getCurrentResult()).toMatchObject({ isPending: true, data: undefined });
    stop();
  });

  it("reads nothing while it is not wanted", async () => {
    const observer = new QueryObserver(client, myFolderRecordsQuery(ME, FOLDER, "3mrev1", false));
    const stop = observer.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(observer.getCurrentResult().fetchStatus).toBe("idle");
    expect(getSessionFetch).not.toHaveBeenCalled();
    expect(readRepoRecords).not.toHaveBeenCalled();
    stop();
  });

  it("keeps the last good read for when a fresh one fails, for this folder and account only", async () => {
    vi.mocked(readRepoRecords).mockResolvedValueOnce(mine("3maaa")).mockRejectedValueOnce(new Error("Bad Gateway (HTTP 502)"));
    const observer = new QueryObserver(client, myFolderRecordsQuery(ME, FOLDER, "3mrev1", true));
    const stop = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(1));

    observer.setOptions(myFolderRecordsQuery(ME, FOLDER, "3mrev2", true));
    await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
    // The failed read has no data, but the last good read is still available.
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(lastMyFolderRecords(client, ME, FOLDER)).toEqual([{ collection: FILE_COLLECTION, author: ME, rkey: "3maaa", value: {} }]);
    expect(lastMyFolderRecords(client, ME, OTHER)).toBeNull();
    expect(lastMyFolderRecords(client, PRIYA, FOLDER)).toBeNull();
    stop();
  });

  it("keeps the last good read past the cache's few minutes, until a newer good read is in", async () => {
    vi.useFakeTimers();
    try {
      // The app's cache drops unused queries after five minutes.
      const app = new QueryClient({ defaultOptions: { queries: { gcTime: 5 * 60_000 } } });
      vi.mocked(readRepoRecords)
        .mockResolvedValueOnce(mine("3maaa"))
        .mockRejectedValueOnce(new Error("Bad Gateway (HTTP 502)"))
        .mockResolvedValueOnce(mine("3maaa", "3mbbb"));
      const observer = new QueryObserver(app, myFolderRecordsQuery(ME, FOLDER, "3mrev1", true));
      const stop = observer.subscribe(() => {});
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(1));
      observer.setOptions(myFolderRecordsQuery(ME, FOLDER, "3mrev2", true));
      await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(lastMyFolderRecords(app, ME, FOLDER)).toHaveLength(1);

      observer.setOptions(myFolderRecordsQuery(ME, FOLDER, "3mrev3", true));
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(2));
      // Both older revisions (the good one and the failed one) are gone.
      expect(app.getQueryCache().findAll({ queryKey: ["folder-mine", ME, FOLDER] }).map((q) => q.queryKey[3])).toEqual(["3mrev3"]);
      expect(lastMyFolderRecords(app, ME, FOLDER)).toHaveLength(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the newest of several good reads", () => {
    const one = [{ collection: FILE_COLLECTION, author: ME, rkey: "3maaa", value: {} }];
    const two = [...one, { collection: FILE_COLLECTION, author: ME, rkey: "3mbbb", value: {} }];
    client.setQueryData(["folder-mine", ME, FOLDER, "3mrev2"], two, { updatedAt: 2_000 });
    client.setQueryData(["folder-mine", ME, FOLDER, "3mrev1"], one, { updatedAt: 1_000 });
    expect(lastMyFolderRecords(client, ME, FOLDER)).toBe(two);
  });
});
