"use client";

/**
 * Window for a desktop file. The bytes are fetched with the space
 * credential and shown here instead of in a new browser tab, since a blob:
 * URL tab would leave the desktop and the file needs this page's credential.
 */

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { useSpaceAccess, useSpaceContents, wasRead } from "@/lib/hooks/use-spaces";
import { getBlob } from "@/lib/spaces/client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { FILE_COLLECTION } from "@/lib/spaces/home";
import { blobKey, blobUrlGeneration, cachedBlobUrl, keepBlobUrl, makeBlobUrl, retainBlobUrl, releaseBlobUrl } from "@/lib/spaces/blob-url";
import { INLINE_TEXT_MAX, isPicture } from "@/lib/spaces/blobs";
import { formatBytes, readDesktopFiles } from "@/lib/spaces/files";
import { lastMyFolderRecords, myFolderRecordsQuery } from "@/lib/spaces/folders";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { useWindows, type OsWin } from "@/stores/windows";
import { ErrorLine, failure, type Failure } from "./error-line";
import { OsWindowFrame } from "./os-window";
import { atprotoAtUrl } from "./registry";

/** What can be previewed inline, based on the blob's MIME type. */
function shapeOf(mime: string): "image" | "video" | "audio" | "pdf" | "text" | "none" {
  if (isPicture(mime)) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("text/") || mime === "application/json") return "text";
  return "none";
}

export function FileWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const close = useWindows((s) => s.close);
  const queryClient = useQueryClient();
  const space = win.spaceUri;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);

  // Use the author stored on the window, so switching sessions later doesn't
  // point the lookup and blob fetch at a different repo.
  const did = win.author ?? session?.did ?? "";
  const ready = access.data?.state === "ready" ? access.data : null;
  // A shared folder read is capped by writer count and can fail per writer.
  // In that case read the user's own files from their repo, using the same
  // query as the folder window.
  const myRepo = ready?.repos.find((r) => r.did === did);
  const apartWanted =
    !!session &&
    did === session.did &&
    !!myRepo &&
    !!contents.data &&
    !contents.isError &&
    !wasRead(contents.data, did);
  const mineApart = useQuery(myFolderRecordsQuery(did, space, myRepo?.repoRev ?? null, apartWanted));
  // Fall back to the last good read while refetching or after a failure, so
  // an open file stays open.
  const apart = apartWanted ? (mineApart.data ?? lastMyFolderRecords(queryClient, did, space) ?? undefined) : undefined;
  /**
   * The user's own files are still loading, either the first time or after
   * a write. A file missing from the stale result may not be deleted.
   */
  const apartPending = apartWanted && (mineApart.isPending || mineApart.isPlaceholderData);
  const records = contents.data?.records ?? [];
  const file = readDesktopFiles(apart ? [...records, ...apart] : records, did).find(
    (f) => f.rkey === win.rkey,
  );
  const shape = file ? shapeOf(file.mimeType) : "none";
  // Only treat the file as deleted if the writer's whole repo was read without it.
  const unread =
    !file &&
    !!ready &&
    (contents.isError ||
      (apartWanted
        ? mineApart.isError
        : !!contents.data && !wasRead(contents.data, did) && ready.repos.some((r) => r.did === did)));
  const readFailure: Failure = contents.isError
    ? failure("Couldn't load this file.", contents.error)
    : apartWanted && mineApart.isError
      ? failure("Couldn't load this file.", mineApart.error)
      : {
          text: "Couldn't load this file.",
          detail: contents.data?.failures.find((f) => f.did === did)?.message,
        };
  // Text files over the inline limit are download-only.
  const textTooBig = shape === "text" && !!file && file.size > INLINE_TEXT_MAX;
  /** No preview. Bytes are fetched only when downloading. */
  const downloadOnly = shape === "none" || textTooBig;

  // Keep the blob URL alive while the window is open, including for the download link.
  const key = file ? blobKey(did, file.cid) : null;
  useEffect(() => {
    if (!key) return;
    retainBlobUrl(key);
    return () => releaseBlobUrl(key);
  }, [key]);

  // Files without a preview are fetched only when the user clicks download,
  // and the download then starts automatically. The request is tied to a
  // CID because the window stays mounted when the record refreshes, and an
  // old click shouldn't download a newer blob.
  const [wantCid, setWantCid] = useState<string | null>(null);
  const wantBytes = !!file && wantCid === file.cid;
  const blob = useQuery({
    queryKey: ["blob", space, did, file?.cid],
    enabled: !!file && !!ready && (!downloadOnly || wantBytes),
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const since = blobUrlGeneration();
      const cached = cachedBlobUrl(key!);
      if (cached) return cached;
      const identity = await resolveIdentity(did);
      if (!identity?.pds) throw new Error(`No PDS for ${did}`);
      const res = await getBlob(ready!.credential.fetch, identity.pds, {
        space,
        repo: did,
        cid: file!.cid,
      });
      return keepBlobUrl(key!, makeBlobUrl(await res.blob(), file!.mimeType), since);
    },
  });
  // Start the download as soon as the requested bytes arrive.
  const handed = useRef<string | null>(null);
  useEffect(() => {
    if (!wantBytes || !blob.data || !file || handed.current === blob.data) return;
    handed.current = blob.data;
    const a = document.createElement("a");
    a.href = blob.data;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [wantBytes, blob.data, file]);

  const text = useQuery({
    queryKey: ["blob-text", space, did, file?.cid],
    enabled: shape === "text" && !!blob.data && !textTooBig,
    staleTime: Infinity,
    retry: false,
    // null if the text is over the inline limit (the record's size was wrong).
    queryFn: async () => {
      const all = await (await fetch(blob.data!)).text();
      return all.length > INLINE_TEXT_MAX ? null : all;
    },
  });

  const uri = file
    ? formatSpaceRecordUri(space, did, FILE_COLLECTION, file.rkey)
    : null;

  const title = (
    <>
      <span className="min-w-0 text-[12.5px] font-semibold text-ink [overflow-wrap:anywhere]">
        {file?.name ?? win.title ?? win.rkey}
      </span>
      {file && (
        <span className="min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
          {file.mimeType} · {formatBytes(file.size)}
        </span>
      )}
      <div className="flex-1" />
      {blob.data && file ? (
        <a className="os-btn-quiet" href={blob.data} download={file.name}>
          download
        </a>
      ) : file && downloadOnly ? (
        <button
          type="button"
          className="os-btn-quiet"
          disabled={blob.isFetching}
          onClick={() => {
            // Retry after a failure. The first click enables the query.
            if (blob.isError) void blob.refetch();
            else setWantCid(file.cid);
          }}
        >
          {blob.isFetching ? "fetching" : blob.isError ? "try again" : "download"}
        </button>
      ) : null}
    </>
  );

  return (
    <OsWindowFrame
      id={win.id}
      x={win.x}
      y={win.y}
      z={win.z}
      front={front}
      width={win.w}
      height={win.h}
      max={win.max}
      label={`File ${file?.name ?? ""}`}
      title={title}
      uri={uri ? { value: uri, href: atprotoAtUrl(uri) } : undefined}
      onClose={() => close(win.id)}
    >
      {/* Safe centering, so overflowing content starts at the top and can be scrolled. */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center justify-center-safe gap-2 overflow-auto bg-panel/40 p-3">
        {access.data &&
          !ready &&
          (access.data.state === "error" ? (
            <ErrorLine
              {...failure("Couldn't open this file.", access.data.error)}
              onRetry={() => void access.refetch()}
            />
          ) : (
            <p className="text-[13px] text-mut">Couldn&apos;t open this file.</p>
          ))}
        {!file &&
          ready &&
          !contents.isPending &&
          !apartPending &&
          (unread ? (
            <ErrorLine {...readFailure} onRetry={() => void (apartWanted ? mineApart.refetch() : contents.refetch())} />
          ) : (
            <p className="text-[13px] text-mut">This file is gone.</p>
          ))}
        {/* A disabled query also reports pending, so only pulse when a preview is loading. */}
        {blob.isPending && file && !downloadOnly && (
          <div className="h-40 w-2/3 animate-pulse rounded-lg bg-panel" />
        )}
        {blob.isError &&
          (downloadOnly ? (
            <ErrorLine {...failure("Couldn't download this file.", blob.error)} />
          ) : (
            <ErrorLine
              {...failure("Couldn't load this file.", blob.error)}
              onRetry={() => void blob.refetch()}
            />
          ))}
        {file && shape === "none" && (
          <p className="max-w-[280px] text-center text-[13px] text-mut [overflow-wrap:anywhere]">
            No preview for {file.mimeType}.
          </p>
        )}
        {blob.data && shape === "image" && (
          <img
            src={blob.data}
            alt={file?.alt ?? file?.name ?? ""}
            className="max-h-full max-w-full rounded-md object-contain"
          />
        )}
        {blob.data && shape === "video" && (
          <video src={blob.data} controls className="max-h-full max-w-full rounded-md" />
        )}
        {blob.data && shape === "audio" && (
          <audio src={blob.data} controls className="w-full max-w-[420px]" />
        )}
        {blob.data && shape === "pdf" && (
          <iframe src={blob.data} title={file?.name ?? "file"} className="h-full w-full rounded-md" />
        )}
        {shape === "text" &&
          (textTooBig || blob.data) &&
          (textTooBig || text.data === null ? (
            <p className="text-[13px] text-mut">Too large to show.</p>
          ) : text.isError ? (
            <ErrorLine
              {...failure("Couldn't load this file.", text.error)}
              onRetry={() => void text.refetch()}
            />
          ) : (
            <pre className="h-full w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-sheet p-3 font-mono text-[11.5px] leading-relaxed text-ink">
              {text.data ?? ""}
            </pre>
          ))}
      </div>
    </OsWindowFrame>
  );
}
