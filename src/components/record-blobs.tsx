"use client";

/**
 * Lists the files a record points to, with name, size and actions. View
 * opens a preview window and download saves the file. Bytes are fetched
 * only on request, with the space credential.
 */

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getBlob } from "@/lib/spaces/client";
import type { SpaceCredential } from "@/lib/spaces/credential";
import { resolveIdentity } from "@/lib/identity/resolve";
import { blobKey, blobUrlGeneration, cachedBlobUrl, keepBlobUrl, makeBlobUrl, retainBlobUrl, releaseBlobUrl } from "@/lib/spaces/blob-url";
import type { RecordBlob } from "@/lib/spaces/blobs";
import { formatBytes } from "@/lib/spaces/files";
import { useWindows } from "@/stores/windows";
import { ErrorLine, failure } from "./error-line";
import { FileIcon } from "./icons";

export function RecordBlobs({
  blobs,
  spaceUri,
  author,
  credential,
}: {
  blobs: RecordBlob[];
  spaceUri: string;
  author: string;
  credential: SpaceCredential;
}) {
  if (blobs.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      <span className="font-mono text-[10px] uppercase tracking-wider text-faint">
        {blobs.length === 1 ? "file" : `${blobs.length} files`}
      </span>
      {blobs.map((b) => (
        <BlobRow key={b.cid} blob={b} spaceUri={spaceUri} author={author} credential={credential} />
      ))}
    </div>
  );
}

function BlobRow({
  blob,
  spaceUri,
  author,
  credential,
}: {
  blob: RecordBlob;
  spaceUri: string;
  author: string;
  credential: SpaceCredential;
}) {
  const openPreview = useWindows((s) => s.openPreview);
  /** Download click count. The bytes are fetched on the first click. */
  const [attempt, setAttempt] = useState(0);
  const wanted = attempt > 0;
  const key = blobKey(author, blob.cid);

  useEffect(() => {
    if (!wanted) return;
    retainBlobUrl(key);
    return () => releaseBlobUrl(key);
  }, [wanted, key]);

  const url = useQuery({
    queryKey: ["blob", spaceUri, author, blob.cid],
    enabled: wanted,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const since = blobUrlGeneration();
      const cached = cachedBlobUrl(key);
      if (cached) return cached;
      const identity = await resolveIdentity(author);
      if (!identity?.pds) throw new Error(`No PDS for ${author}`);
      const res = await getBlob(credential.fetch, identity.pds, { space: spaceUri, repo: author, cid: blob.cid });
      return keepBlobUrl(key, makeBlobUrl(await res.blob(), blob.mimeType), since);
    },
  });

  // Each click saves the file once the bytes arrive. A click after a
  // failure fetches again, since the query doesn't retry.
  const [handed, setHanded] = useState(0);
  const { refetch } = url;
  useEffect(() => {
    if (attempt === 0 || handed === attempt) return;
    if (url.isError) {
      setHanded(attempt);
      void refetch().then((r) => {
        if (r.data) setHanded(0);
      });
      return;
    }
    if (!url.data) return;
    setHanded(attempt);
    const a = document.createElement("a");
    a.href = url.data;
    a.download = blob.name ?? blob.cid;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [attempt, url.data, url.isError, handed, refetch, blob.name, blob.cid]);

  // Name on its own line, with the type and actions below.
  return (
    <div className="flex items-start gap-2 rounded-lg border border-line bg-panel/40 px-3 py-2">
      <FileIcon size={14} className="mt-0.5 shrink-0 text-blue/85" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span
          className={`text-[12.5px] text-ink ${blob.name ? "[overflow-wrap:anywhere]" : "identifier"}`}
        >
          {blob.name ?? blob.cid}
        </span>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
            {blob.mimeType}
            {blob.size !== null ? ` · ${formatBytes(blob.size)}` : ""}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              className="os-btn-quiet !py-0.5 font-mono text-[10px]"
              onClick={() => openPreview(spaceUri, author, blob.cid, blob.name ?? blob.cid, blob.mimeType, blob.size ?? undefined)}
            >
              view
            </button>
            <button
              type="button"
              className="os-btn-quiet !py-0.5 font-mono text-[10px]"
              disabled={wanted && (url.isLoading || url.isFetching)}
              onClick={() => setAttempt((n) => n + 1)}
            >
              {wanted && (url.isLoading || url.isFetching) ? "fetching" : "download"}
            </button>
          </span>
        </div>
        {wanted && url.isError && (
          <ErrorLine {...failure("Couldn't download this file.", url.error)} />
        )}
      </div>
    </div>
  );
}
