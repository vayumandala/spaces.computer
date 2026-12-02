"use client";

/**
 * Readable view of a record: content, owner and time. Identifiers (URI,
 * cid, rev, DIDs) are in Get Info. Used in the folder side pane and the
 * record window.
 */

import { useState } from "react";

/** Images shown before "show more". Each one is a full download held in memory. */
export const IMAGES_AT_ONCE = 4;
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { deleteSpaceRecord } from "@/lib/spaces/client";
import type { SpaceCredential } from "@/lib/spaces/credential";
import { recordDate, relativeTime } from "@/lib/spaces/tid";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { XrpcError } from "@/lib/spaces/errors";
import type { SpaceRecord } from "@/lib/hooks/use-spaces";
import { dominantText } from "./registry";
import { parseAtIdentifier, SPACE_URI_PREFIX } from "@/lib/spaces/uri";
import { useUi } from "./ui-context";
import { BlobImage, findImageBlobs } from "./blob-image";
import { ErrorLine, failure, type Failure } from "./error-line";
import { RecordBlobs } from "./record-blobs";
import { blobShape, findBlobs } from "@/lib/spaces/blobs";

export function RecordPreview({
  record,
  spaceUri,
  credential,
  authorHandle,
  variant,
  onEdit,
  onDeleted,
}: {
  record: SpaceRecord;
  spaceUri: string;
  credential: SpaceCredential;
  authorHandle: string | null;
  variant: "pane" | "window";
  onEdit: () => void;
  onDeleted?: () => void;
}) {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [showJson, setShowJson] = useState(false);

  const isMine = session?.did === record.author;
  const canEdit = isMine && sessionCanWrite(session);
  const text = dominantText(record.value);
  const blobs = findImageBlobs(record.value);
  // Track the count per record, since the pane stays mounted across records.
  const at = `${record.author}/${record.collection}/${record.rkey}`;
  const [shown, setShown] = useState({ at, count: IMAGES_AT_ONCE });
  // Reset when the record changes, including when returning to this one.
  if (shown.at !== at) setShown({ at, count: IMAGES_AT_ONCE });
  const imageCount = shown.at === at ? shown.count : IMAGES_AT_ONCE;
  const moreImages = blobs.length - imageCount;
  // Images are shown above. Other blobs are listed as files, wherever they
  // appear in the record.
  const files = findBlobs(record.value).filter((b) => blobShape(b.mimeType) !== "image");
  const date = recordDate(record);
  const wide = variant === "window";

  const kvEntries =
    !text && typeof record.value === "object" && record.value !== null
      ? Object.entries(record.value as Record<string, unknown>).filter(([k]) => k !== "$type")
      : [];
  const kvRows = kvEntries.slice(0, 8);
  const kvMore = kvEntries.length - kvRows.length;

  const doDelete = async () => {
    if (!session || !canEdit) return;
    setPending(true);
    setError(null);
    try {
      const f = await getSessionFetch(session.did);
      if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
      await deleteSpaceRecord(f, {
        space: spaceUri,
        repo: session.did,
        collection: record.collection,
        rkey: record.rkey,
      });
      await queryClient.invalidateQueries({ queryKey: ["space-access"] });
      await queryClient.invalidateQueries({ queryKey: ["space-contents"] });
      // Reset first, since the component may stay mounted for the next record.
      setPending(false);
      setConfirming(false);
      onDeleted?.();
    } catch (e) {
      setError(failure("Couldn't delete this file.", e));
      setPending(false);
      setConfirming(false);
    }
  };

  return (
    <div
      className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${wide ? "gap-4 p-5" : "gap-3.5 p-4"}`}
    >
      {/* byline: owner and time */}
      <div className="flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 font-mono text-[10.5px] text-faint">
        <span className="identifier text-mut">
          {authorHandle ? `@${authorHandle}` : record.author}
        </span>
        {date && (
          <>
            <span>&middot;</span>
            <span title={date.toISOString()}>{relativeTime(date)}</span>
          </>
        )}
        {isMine && <span className="os-chip !text-[8.5px]">you</span>}
      </div>

      {text && (
        <p
          className={`shrink-0 whitespace-pre-wrap leading-relaxed text-ink [overflow-wrap:anywhere] ${wide ? "text-[15.5px]" : "text-[13.5px]"}`}
        >
          {text}
        </p>
      )}

      {blobs.slice(0, imageCount).map((blob) => (
        <div key={blob.cid} className="shrink-0">
          <BlobImage
            spaceUri={spaceUri}
            author={record.author}
            blob={blob}
            credential={credential}
            standalone
          />
        </div>
      ))}
      {moreImages > 0 && (
        <button
          type="button"
          className="os-btn-quiet shrink-0 self-start"
          onClick={() => setShown({ at, count: imageCount + IMAGES_AT_ONCE })}
        >
          {moreImages === 1 ? "show 1 more image" : `show ${Math.min(moreImages, IMAGES_AT_ONCE)} more images`}
        </button>
      )}

      <RecordBlobs blobs={files} spaceUri={spaceUri} author={record.author} credential={credential} />

      {!text && kvRows.length > 0 && (
        <div className="flex shrink-0 flex-col gap-1.5">
          {kvRows.map(([k, v]) => (
            <div key={k} className="flex gap-2 text-[12px] leading-relaxed">
              <span className="shrink-0 font-mono text-faint">{k}:</span>
              <span className="identifier min-w-0 text-ink-2">
                {typeof v === "string"
                  ? <AtValue value={v} />
                  : Array.isArray(v)
                    ? `[${v.length} item${v.length === 1 ? "" : "s"}]`
                    : typeof v === "object" && v !== null
                      ? `{${Object.keys(v).length} field${Object.keys(v).length === 1 ? "" : "s"}}`
                      : String(v)}
              </span>
            </div>
          ))}
          {kvMore > 0 && (
            <span className="font-mono text-[10.5px] text-faint">{kvMore} more</span>
          )}
        </div>
      )}

      <button
        type="button"
        className={`os-chip shrink-0 self-start ${showJson ? "on" : ""}`}
        onClick={() => setShowJson(!showJson)}
      >
        json
      </button>
      {showJson && (
        <pre className="os-well identifier shrink-0 whitespace-pre-wrap p-3 text-[11px] leading-relaxed">
          {JSON.stringify(record.value, null, 2)}
        </pre>
      )}

      {error && <ErrorLine className="shrink-0" text={error.text} detail={error.detail} />}

      {canEdit && (
        <div className="mt-auto flex shrink-0 flex-wrap items-center gap-2 pt-2">
          {confirming ? (
            <>
              <span className="font-mono text-[10px] text-red">delete this file?</span>
              <button type="button" className="os-btn-danger" disabled={pending} onClick={doDelete}>
                yes
              </button>
              <button type="button" className="os-btn-quiet" onClick={() => setConfirming(false)}>
                no
              </button>
            </>
          ) : (
            <>
              <button type="button" className="os-btn-quiet" disabled={record.value === undefined} onClick={onEdit}>
                edit
              </button>
              <button type="button" className="os-btn-danger" onClick={() => setConfirming(true)}>
                delete
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** A string value. at:// values render as links that open a window. */
function AtValue({ value }: { value: string }) {
  const { browseLink } = useUi();
  if (!value.startsWith("at://") && !value.startsWith(SPACE_URI_PREFIX)) return <>{value}</>;
  const parsed = parseAtIdentifier(value);
  if (parsed.kind !== "space" && parsed.kind !== "space-record") return <>{value}</>;
  return (
    <button
      type="button"
      className="os-link cursor-pointer text-left"
      onClick={() => browseLink(value)}
    >
      {value}
    </button>
  );
}
