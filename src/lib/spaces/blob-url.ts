"use client";

/**
 * One object URL per blob, shared by every view that shows it. The oldest
 * idle URL is revoked first. A blob is keyed by writer and CID. Each
 * writer's host can send any bytes under any CID, so the same CID from two
 * writers gets two URLs.
 */

import { blobUrlType } from "./blobs";

/** The repo a blob was fetched from plus its CID. Made by blobKey. */
export type BlobKey = string & { readonly __brand: "BlobKey" };

/** Encoded as a tuple so two different writer/CID pairs can't collide. */
export function blobKey(author: string, cid: string): BlobKey {
  return JSON.stringify([author, cid]) as BlobKey;
}

const MAX_URLS = 60;
/** blobKey → object URL, in insertion order. */
const urls = new Map<BlobKey, string>();
/** blobKey → number of mounted views showing it. */
const refs = new Map<BlobKey, number>();

/** The cached URL for this blob, if any. */
export function cachedBlobUrl(key: BlobKey): string | null {
  return urls.get(key) ?? null;
}

/** Call when a view shows this blob. Pair with releaseBlobUrl on unmount. */
export function retainBlobUrl(key: BlobKey): void {
  refs.set(key, (refs.get(key) ?? 0) + 1);
}

/** Call when a view stops showing it. The URL can be evicted at zero. */
export function releaseBlobUrl(key: BlobKey): void {
  const left = (refs.get(key) ?? 0) - 1;
  if (left > 0) refs.set(key, left);
  else refs.delete(key);
}

/**
 * Revoke the oldest URLs that no view is showing. If every URL is on
 * screen, go over the cap rather than break an image. The excess drains
 * when those views unmount.
 */
function evictIdle() {
  while (urls.size >= MAX_URLS) {
    let victim: BlobKey | null = null;
    for (const key of urls.keys()) {
      if (!refs.has(key)) {
        victim = key;
        break;
      }
    }
    if (!victim) return;
    const url = urls.get(victim);
    if (url) URL.revokeObjectURL(url);
    urls.delete(victim);
    for (const fn of revoked) fn(victim);
  }
}

/**
 * Called with the blobKey of each revoked URL. The query layer subscribes
 * so it can drop results that hold a revoked URL.
 */
const revoked = new Set<(key: BlobKey) => void>();
export function onBlobUrlRevoked(fn: (key: BlobKey) => void): () => void {
  revoked.add(fn);
  return () => {
    revoked.delete(fn);
  };
}

/**
 * Make an object URL for a blob. The type comes from the record
 * (blobUrlType), not from what the host sent.
 */
export function makeBlobUrl(bytes: Blob, mimeType: string): string {
  const type = blobUrlType(mimeType);
  return URL.createObjectURL(bytes.type === type ? bytes : new Blob([bytes], { type }));
}

/** Bumped by clearBlobUrls so in-flight fetches can detect a clear. */
let generation = 0;

/** Read before fetching a blob and pass the value to keepBlobUrl. */
export function blobUrlGeneration(): number {
  return generation;
}

/**
 * Cache a new URL, evicting idle ones to stay under the cap.
 * `since` is blobUrlGeneration() from before the fetch. If the cache was
 * cleared in between (sign-out or account switch), the URL is revoked and
 * an error is thrown, so the old account's bytes aren't kept.
 */
export function keepBlobUrl(key: BlobKey, url: string, since: number): string {
  if (since !== generation) {
    URL.revokeObjectURL(url);
    throw new Error("Signed out while the file was loading.");
  }
  const existing = urls.get(key);
  if (existing && existing !== url) {
    // Another fetch for the same blob finished first. Keep its URL.
    URL.revokeObjectURL(url);
    return existing;
  }
  if (!existing) evictIdle();
  urls.set(key, url);
  return url;
}

/** Revoke every URL. Used at sign-out. */
export function clearBlobUrls(): void {
  generation += 1;
  for (const url of urls.values()) URL.revokeObjectURL(url);
  const gone = [...urls.keys()];
  urls.clear();
  refs.clear();
  for (const key of gone) for (const fn of revoked) fn(key);
}
