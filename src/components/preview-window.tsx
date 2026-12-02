"use client";

/**
 * Shows a single blob from a space, like an image sent in chat or a text
 * file a record points to. Fetched with the reader's credential, fitted to
 * the window, with a download link. Opens in a window, not a browser tab.
 */

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSpaceAccess } from "@/lib/hooks/use-spaces";
import { blobKey, blobUrlGeneration, cachedBlobUrl, keepBlobUrl, makeBlobUrl, releaseBlobUrl, retainBlobUrl } from "@/lib/spaces/blob-url";
import { blobShape, INLINE_TEXT_MAX } from "@/lib/spaces/blobs";
import { formatBytes } from "@/lib/spaces/files";
import { getBlob } from "@/lib/spaces/client";
import type { SpaceCredential } from "@/lib/spaces/credential";
import { resolveIdentity } from "@/lib/identity/resolve";
import { useWindows, type OsWin } from "@/stores/windows";
import { OsWindowFrame } from "./os-window";
import { BlobImage } from "./blob-image";
import { ErrorLine, failure } from "./error-line";

/**
 * Reads the blob as text with the space credential, stopping at the size
 * limit. Another writer's record can point at a blob of any size, so it
 * must not be read into memory whole. Larger blobs are download only.
 */
function BlobText({
  spaceUri,
  author,
  cid,
  credential,
  size,
}: {
  spaceUri: string;
  author: string;
  cid: string;
  credential: SpaceCredential;
  size: number | null;
}) {
  const tooBig = size !== null && size > INLINE_TEXT_MAX;
  const text = useQuery({
    queryKey: ["blob-text", spaceUri, author, cid, INLINE_TEXT_MAX],
    enabled: !tooBig,
    staleTime: Infinity,
    retry: false,
    /** The text, or null if it exceeds the limit. */
    queryFn: async (): Promise<string | null> => {
      const identity = await resolveIdentity(author);
      if (!identity?.pds) throw new Error(`No PDS for ${author}`);
      const res = await getBlob(credential.fetch, identity.pds, { space: spaceUri, repo: author, cid });
      const reader = res.body?.getReader();
      if (!reader) {
        const all = await res.text();
        return all.length > INLINE_TEXT_MAX ? null : all;
      }
      const chunks: Uint8Array[] = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > INLINE_TEXT_MAX) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
        got += value.length;
      }
      const bytes = new Uint8Array(got);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.length;
      }
      return new TextDecoder().decode(bytes);
    },
  });
  if (tooBig || text.data === null) {
    return (
      <p className="p-6 text-center text-[13px] text-mut">Too large to show.</p>
    );
  }
  if (text.isError) {
    return (
      <ErrorLine
        className="p-4"
        {...failure("Couldn't load this file.", text.error)}
        onRetry={() => void text.refetch()}
      />
    );
  }
  if (text.data === undefined) return <div className="m-4 h-24 w-full animate-pulse rounded-lg bg-panel" />;
  return (
    <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-[12px] leading-relaxed text-ink">
      {text.data}
    </pre>
  );
}

export function PreviewWindow({ win, front }: { win: OsWin; front: boolean }) {
  const close = useWindows((s) => s.close);
  const access = useSpaceAccess(win.spaceUri);
  const ready = access.data?.state === "ready" ? access.data : null;
  const cid = win.rkey ?? "";
  const author = win.author ?? "";
  const name = win.title || "file";
  const shape = blobShape(win.mime ?? "image/*");

  /**
   * Counts download clicks. The first fetches the bytes (cached for an image
   * already shown), each click saves them, and a click after a failure
   * fetches again.
   */
  const [attempt, setAttempt] = useState(0);
  const wanted = attempt > 0;
  const key = blobKey(author, cid);
  useEffect(() => {
    if (!wanted) return;
    retainBlobUrl(key);
    return () => releaseBlobUrl(key);
  }, [wanted, key]);
  const bytes = useQuery({
    queryKey: ["blob", win.spaceUri, author, cid],
    enabled: wanted && !!ready,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const since = blobUrlGeneration();
      const cached = cachedBlobUrl(key);
      if (cached) return cached;
      const identity = await resolveIdentity(author);
      if (!identity?.pds) throw new Error(`No PDS for ${author}`);
      const res = await getBlob(ready!.credential.fetch, identity.pds, { space: win.spaceUri, repo: author, cid });
      return keepBlobUrl(key, makeBlobUrl(await res.blob(), win.mime ?? ""), since);
    },
  });
  const [handed, setHanded] = useState(0);
  const { refetch } = bytes;
  useEffect(() => {
    if (attempt === 0 || handed === attempt) return;
    if (bytes.isError) {
      setHanded(attempt);
      void refetch().then((r) => {
        if (r.data) setHanded(0);
      });
      return;
    }
    if (!bytes.data) return;
    setHanded(attempt);
    const a = document.createElement("a");
    a.href = bytes.data;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [attempt, bytes.data, bytes.isError, handed, refetch, name]);
  const download = () => setAttempt((n) => n + 1);
  const fetching = wanted && (bytes.isLoading || bytes.isFetching);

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
      label={`Preview ${name}`}
      title={
        <span
          className={`min-w-0 flex-1 text-[12.5px] font-semibold text-ink ${name === cid ? "identifier" : "[overflow-wrap:anywhere]"}`}
        >
          {name}
        </span>
      }
      onClose={() => close(win.id)}
    >
      {/* Scrolls instead of clipping, since error details can be taller than
          a small window. Safe centering keeps overflow scrollable from the top. */}
      <div
        className={
          shape === "image"
            ? "flex min-h-0 flex-1 items-center items-center-safe justify-center justify-center-safe overflow-auto bg-panel/40 p-3 [&>.animate-pulse]:h-40 [&>.animate-pulse]:w-64 [&_img]:h-full [&_img]:max-h-full [&_img]:w-auto [&_img]:max-w-full [&_img]:border-0 [&_img]:object-contain"
            : "flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto bg-panel/40"
        }
      >
        {access.isLoading && <div className="m-4 h-40 w-64 animate-pulse rounded-lg bg-panel" />}
        {access.data &&
          !ready &&
          (access.data.state === "error" ? (
            <ErrorLine
              className="p-6"
              {...failure("Couldn't open this file.", access.data.error)}
              onRetry={() => void access.refetch()}
            />
          ) : (
            <p className="p-6 text-[13px] text-mut">Couldn&apos;t open this file.</p>
          ))}
        {ready && shape === "image" && (
          <BlobImage
            spaceUri={win.spaceUri}
            author={author}
            credential={ready.credential}
            blob={{ cid, mimeType: win.mime ?? "image/*", alt: null }}
            standalone
          />
        )}
        {ready && shape === "text" && (
          <BlobText spaceUri={win.spaceUri} author={author} cid={cid} credential={ready.credential} size={win.size ?? null} />
        )}
        {ready && shape === "other" && (
          <p className="p-6 text-center text-[13px] text-mut">No preview for this type.</p>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-3 py-2 font-mono text-[10px] text-faint">
        <span className="min-w-0 [overflow-wrap:anywhere]">{win.mime ?? "image"}</span>
        <span className="flex-1" />
        {win.size !== undefined && <span>{formatBytes(win.size)}</span>}
        <button type="button" className="os-link cursor-pointer" disabled={fetching} onClick={download}>
          {fetching ? "fetching" : "download"}
        </button>
        {/* Download errors for every type show here. */}
        {wanted && bytes.isError && (
          <ErrorLine className="basis-full" {...failure("Couldn't download this file.", bytes.error)} />
        )}
      </div>
    </OsWindowFrame>
  );
}
