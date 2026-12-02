"use client";

/**
 * Images stored as blobs in space records. A plain <img> can't send the
 * DPoP header, so we fetch the bytes from the author's PDS with the space
 * credential and show them through object URLs. The URLs live in a
 * module-level FIFO cache and are revoked on eviction.
 */

import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { getBlob } from "@/lib/spaces/client";
import type { SpaceCredential } from "@/lib/spaces/credential";
import { resolveIdentity } from "@/lib/identity/resolve";
import { blobKey, blobUrlGeneration, cachedBlobUrl, keepBlobUrl, makeBlobUrl, retainBlobUrl, releaseBlobUrl } from "@/lib/spaces/blob-url";
import { isPicture } from "@/lib/spaces/blobs";
import { ErrorLine, failure, type Failure } from "./error-line";

export interface ImageBlobRef {
  cid: string;
  mimeType: string;
  alt: string | null;
}

/** Find image blob refs in a record value, with their alt text. */
export function findImageBlobs(value: unknown): ImageBlobRef[] {
  const out: ImageBlobRef[] = [];
  const seen = new Set<string>();

  // Records from other writers can nest arbitrarily deep, so cap the walk.
  const walk = (node: unknown, siblingAlt: string | null, depth = 0) => {
    if (depth > 12) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, siblingAlt, depth + 1);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const obj = node as Record<string, unknown>;

    const alt =
      typeof obj.alt === "string"
        ? obj.alt
        : typeof obj.imageAlt === "string"
          ? obj.imageAlt
          : siblingAlt;

    const mime = typeof obj.mimeType === "string" ? obj.mimeType : null;
    if (mime && isPicture(mime)) {
      const ref = obj.ref as Record<string, unknown> | undefined;
      const cid =
        (typeof ref?.$link === "string" && ref.$link) ||
        (typeof obj.cid === "string" && obj.cid) ||
        null;
      if (cid && !seen.has(cid)) {
        seen.add(cid);
        out.push({ cid, mimeType: mime, alt });
        return;
      }
    }
    for (const v of Object.values(obj)) walk(v, alt, depth + 1);
  };

  walk(value, null);
  return out;
}

export function BlobImage({
  spaceUri,
  author,
  blob,
  credential,
  standalone = false,
}: {
  spaceUri: string;
  author: string;
  blob: ImageBlobRef;
  credential: SpaceCredential;
  /**
   * Set when the image isn't inside a button. A failed load can then show
   * the retry and details buttons.
   */
  standalone?: boolean;
}) {
  const key = blobKey(author, blob.cid);
  // Keep the URL out of eviction while the image is mounted.
  useEffect(() => {
    retainBlobUrl(key);
    return () => releaseBlobUrl(key);
  }, [key]);

  const image = useQuery({
    queryKey: ["blob", spaceUri, author, blob.cid],
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const since = blobUrlGeneration();
      const cached = cachedBlobUrl(key);
      if (cached) return cached;
      const identity = await resolveIdentity(author);
      if (!identity?.pds) throw new Error(`No PDS for ${author}`);
      const res = await getBlob(credential.fetch, identity.pds, {
        space: spaceUri,
        repo: author,
        cid: blob.cid,
      });
      return keepBlobUrl(key, makeBlobUrl(await res.blob(), blob.mimeType), since);
    },
  });

  if (image.isLoading) {
    return <div className="h-32 w-full animate-pulse rounded-lg bg-panel" />;
  }
  if (image.isError || !image.data) {
    const failed: Failure = image.isError
      ? failure("Couldn't load this image.", image.error)
      : { text: "Couldn't load this image." };
    return standalone ? (
      <ErrorLine {...failed} onRetry={() => void image.refetch()} />
    ) : (
      <p className="font-mono text-[10px] text-faint">{failed.text}</p>
    );
  }
  return (
    <img
      src={image.data}
      alt={blob.alt ?? ""}
      className="max-h-64 w-full rounded-lg border border-line object-contain"
    />
  );
}
