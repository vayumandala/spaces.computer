/**
 * Tests for the object URL cache. Two writers can use the same CID, and
 * each one's host sends its own bytes, so each gets its own URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  blobKey,
  blobUrlGeneration,
  cachedBlobUrl,
  clearBlobUrls,
  keepBlobUrl,
  onBlobUrlRevoked,
  releaseBlobUrl,
  retainBlobUrl,
  type BlobKey,
} from "./blob-url";

const ALICE = "did:plc:alice";
const MALLORY = "did:plc:mallory";
/** One CID, named by both writers' records. */
const CID = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

let made = 0;
/** A fake URL. Only the bookkeeping is under test. */
const newUrl = () => `blob:test/${++made}`;

let filler = 0;
/**
 * Add idle URLs from a third writer until one is evicted. Returns the
 * evicted blob's key.
 */
function nextRetired(): BlobKey {
  const gone: BlobKey[] = [];
  const stop = onBlobUrlRevoked((key) => gone.push(key));
  for (let i = 0; i < 1000 && gone.length === 0; i++) {
    keepBlobUrl(blobKey("did:plc:filler", `bafkfill${++filler}`), newUrl(), blobUrlGeneration());
  }
  stop();
  if (gone.length === 0) throw new Error("nothing was retired");
  return gone[0];
}

beforeEach(() => {
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  clearBlobUrls();
  vi.restoreAllMocks();
});

describe("blobKey", () => {
  it("tells writers apart under the same CID", () => {
    expect(blobKey(ALICE, CID)).toBe(blobKey(ALICE, CID));
    expect(blobKey(ALICE, CID)).not.toBe(blobKey(MALLORY, CID));
  });

  it("is never another writer and CID's key", () => {
    expect(blobKey("did:plc:a b", "c")).not.toBe(blobKey("did:plc:a", "b c"));
    expect(blobKey('did:plc:a","', "b")).not.toBe(blobKey("did:plc:a", '","b'));
  });
});

describe("the URL cache", () => {
  it("gives two writers with the same CID a URL each", () => {
    const alices = keepBlobUrl(blobKey(ALICE, CID), newUrl(), blobUrlGeneration());
    // Mallory's copy comes from Mallory's host, separate from Alice's.
    expect(cachedBlobUrl(blobKey(MALLORY, CID))).toBeNull();
    const mallorys = keepBlobUrl(blobKey(MALLORY, CID), newUrl(), blobUrlGeneration());
    expect(mallorys).not.toBe(alices);
    expect(cachedBlobUrl(blobKey(ALICE, CID))).toBe(alices);
    expect(cachedBlobUrl(blobKey(MALLORY, CID))).toBe(mallorys);
  });

  it("holds a URL while a view of that writer's blob retains it", () => {
    const alice = blobKey(ALICE, CID);
    const mallory = blobKey(MALLORY, CID);
    const alices = keepBlobUrl(alice, newUrl(), blobUrlGeneration());
    keepBlobUrl(mallory, newUrl(), blobUrlGeneration());
    retainBlobUrl(alice);
    retainBlobUrl(alice);
    // Alice's is oldest but shown twice, so Mallory's is evicted first.
    expect(nextRetired()).toBe(mallory);
    releaseBlobUrl(alice);
    expect(nextRetired()).not.toBe(alice);
    expect(cachedBlobUrl(alice)).toBe(alices);
    releaseBlobUrl(alice);
    expect(nextRetired()).toBe(alice);
    expect(cachedBlobUrl(alice)).toBeNull();
  });

  it("names the writer and the CID when a URL is retired", () => {
    const alice = blobKey(ALICE, CID);
    const mallory = blobKey(MALLORY, CID);
    const alices = keepBlobUrl(alice, newUrl(), blobUrlGeneration());
    const mallorys = keepBlobUrl(mallory, newUrl(), blobUrlGeneration());
    retainBlobUrl(mallory);
    const notices: BlobKey[] = [];
    const stop = onBlobUrlRevoked((key) => notices.push(key));
    nextRetired();
    stop();
    expect(notices).toEqual([alice]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(alices);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(mallorys);
    expect(cachedBlobUrl(mallory)).toBe(mallorys);
  });

  it("names every blob when all URLs go at sign-out", () => {
    keepBlobUrl(blobKey(ALICE, CID), newUrl(), blobUrlGeneration());
    keepBlobUrl(blobKey(MALLORY, CID), newUrl(), blobUrlGeneration());
    const notices: BlobKey[] = [];
    const stop = onBlobUrlRevoked((key) => notices.push(key));
    clearBlobUrls();
    stop();
    expect(notices).toEqual([blobKey(ALICE, CID), blobKey(MALLORY, CID)]);
  });
});

describe("a fetch that outlives the account", () => {
  it("is refused and revoked once the caches were cleared, and holds nothing", () => {
    const key = blobKey(ALICE, CID);
    // The fetch starts while Alice is signed in...
    const since = blobUrlGeneration();
    // ...and she signs out before its bytes arrive.
    clearBlobUrls();
    const late = newUrl();
    expect(() => keepBlobUrl(key, late, since)).toThrow();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(late);
    expect(cachedBlobUrl(key)).toBeNull();
  });

  it("is kept when it began after the clear", () => {
    clearBlobUrls();
    const key = blobKey(ALICE, CID);
    const since = blobUrlGeneration();
    const url = newUrl();
    expect(keepBlobUrl(key, url, since)).toBe(url);
    expect(cachedBlobUrl(key)).toBe(url);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(url);
  });

  it("does not take the place of the next account's copy", () => {
    const key = blobKey(ALICE, CID);
    const before = blobUrlGeneration();
    clearBlobUrls();
    const fresh = keepBlobUrl(key, newUrl(), blobUrlGeneration());
    expect(() => keepBlobUrl(key, newUrl(), before)).toThrow();
    expect(cachedBlobUrl(key)).toBe(fresh);
  });
});
