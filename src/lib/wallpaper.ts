"use client";

/**
 * The wallpaper is stored in the user's home space,
 * at:space/{did}/computer.spaces.home/self. localStorage is only a
 * per-device cache.
 */

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { getSpaceCredential } from "@/lib/spaces/credential";
import {
  createSpace,
  deleteSpaceRecord,
  getBlob,
  interpretMintFailure,
  putSpaceRecord,
  readRepoRecords,
  uploadBlob,
} from "@/lib/spaces/client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { homeSpaceUri as homeUri, withHomeSpace } from "@/lib/spaces/home";
import {
  blobKey,
  blobUrlGeneration,
  cachedBlobUrl,
  keepBlobUrl,
  makeBlobUrl,
  releaseBlobUrl,
  retainBlobUrl,
  type BlobKey,
} from "@/lib/spaces/blob-url";
import { XrpcError, isRecordNotFound } from "@/lib/spaces/errors";

const WALLPAPER_COLLECTION = "computer.spaces.wallpaper";

/**
 * Allowed wallpaper types, raster only. An SVG read back from the home
 * space has a plain bytes URL (blobUrlType) and would not render.
 */
export const WALLPAPER_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

export { homeSpaceUri } from "./spaces/home";

/** Reads the wallpaper from the home space, or null if there is none. */
export async function fetchSpaceWallpaper(did: string): Promise<string | null> {
  const startedIn = epoch;
  const since = blobUrlGeneration();
  const f = await getSessionFetch(did);
  if (!f) return null;
  const space = homeUri(did);

  let credential;
  try {
    credential = await getSpaceCredential(did, f, space);
  } catch (e) {
    if (interpretMintFailure(e) === "absent") return null; // no home space yet
    throw e;
  }

  const identity = await resolveIdentity(did);
  if (!identity?.pds) return null;
  const { records } = await readRepoRecords(credential.fetch, identity.pds, {
    space,
    repo: did,
  });
  const rec = records.find(
    (r) => r.collection === WALLPAPER_COLLECTION && r.rkey === "self",
  );
  const image = (rec?.value as { image?: { ref?: { $link?: string }; cid?: string; mimeType?: string } } | undefined)
    ?.image;
  const cid = image?.ref?.$link ?? image?.cid;
  if (!cid) return null;
  // A non-raster image such as SVG would not render, so keep the local copy.
  if (image?.mimeType && !WALLPAPER_TYPES.includes(image.mimeType.split(";")[0].trim().toLowerCase())) return null;

  const key = blobKey(did, cid);
  let url = cachedBlobUrl(key);
  if (!url) {
    const res = await getBlob(credential.fetch, identity.pds, { space, repo: did, cid });
    url = keepBlobUrl(key, makeBlobUrl(await res.blob(), image?.mimeType ?? ""), since);
  }
  // Pin the URL while it is the wallpaper so it is not evicted for other
  // blobs. Only one pin is kept. A fetch that started before sign-out or an
  // account switch (forgetWallpaper bumps the epoch) does not pin.
  if (epoch === startedIn && heldWallpaper !== key) {
    if (heldWallpaper) releaseBlobUrl(heldWallpaper);
    retainBlobUrl(key);
    heldWallpaper = key;
  }
  return url;
}

/** The blob currently held as the wallpaper, if any. */
let heldWallpaper: BlobKey | null = null;
/** Incremented when the wallpaper is released, so stale fetches can detect it. */
let epoch = 0;

/** Releases the current wallpaper URL after clearing it or signing out. */
export function forgetWallpaper(): void {
  if (heldWallpaper) releaseBlobUrl(heldWallpaper);
  heldWallpaper = null;
  epoch += 1;
}

/** Saves the wallpaper to the home space, creating the space if needed. */
export async function saveSpaceWallpaper(did: string, file: File): Promise<void> {
  // Uses withHomeSpace rather than ensureHomeSpace because a space deleted
  // elsewhere still looks present behind a cached credential, and the write
  // would fail. Release the previous image's pin first.
  forgetWallpaper();
  await withHomeSpace(did, async ({ fetch: f, space }) => {
    const blob = await uploadBlob(f, file, file.type);
    await putSpaceRecord(f, {
      space,
      repo: did,
      collection: WALLPAPER_COLLECTION,
      rkey: "self",
      record: {
        $type: WALLPAPER_COLLECTION,
        image: blob,
        fit: "cover",
        createdAt: new Date().toISOString(),
      },
    });
  });
}

export async function clearSpaceWallpaper(did: string): Promise<void> {
  forgetWallpaper();
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again to remove the wallpaper.");
  try {
    await deleteSpaceRecord(f, {
      space: homeUri(did),
      repo: did,
      collection: WALLPAPER_COLLECTION,
      rkey: "self",
    });
  } catch (e) {
    // A missing space or record means it is already cleared. Any other
    // error (credential, authorization, network) is a real failure.
    if (interpretMintFailure(e) === "absent") return;
    if (isRecordNotFound(e)) return;
    throw e;
  }
}
