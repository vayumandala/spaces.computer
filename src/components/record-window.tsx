"use client";

/** A record in its own window, opened by double-clicking a file. Identifiers are in Get Info. */

import { useState } from "react";
import {
  useResolvedHandles,
  useSpaceAccess,
  useSpaceContents,
  wasRead,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { closeWindowSaved, useWindows, type OsWin } from "@/stores/windows";
import { OsWindowFrame } from "./os-window";
import { atprotoAtUrl, lastSegment } from "./registry";
import { RecordPreview } from "./record-preview";
import { Composer } from "./composer";
import { copyText, useCtxMenu } from "./context-menu";
import { ErrorLine, failure, type Failure } from "./error-line";
import { ExternalIcon, FileIcon } from "./icons";

export function RecordWindow({ win, front }: { win: OsWin; front: boolean }) {
  const close = useWindows((s) => s.close);
  const openInfo = useWindows((s) => s.openInfo);
  const [editing, setEditing] = useState<SpaceRecord | null>(null);
  const ctx = useCtxMenu();

  const access = useSpaceAccess(win.spaceUri);
  const contents = useSpaceContents(win.spaceUri, access.data);
  const ready = access.data?.state === "ready" ? access.data : null;

  const record = contents.data?.records.find(
    (r) =>
      r.author === win.author &&
      r.collection === win.collection &&
      r.rkey === win.rkey,
  );
  // The record is gone only if the writer's repo was read in full and it
  // wasn't there. A failed or unread repo doesn't count.
  const unread =
    !record &&
    !!ready &&
    (contents.isError ||
      (!!contents.data &&
        !wasRead(contents.data, win.author!) &&
        ready.repos.some((r) => r.did === win.author)));
  const readFailure: Failure = contents.isError
    ? failure("Couldn't load this file.", contents.error)
    : {
        text: "Couldn't load this file.",
        detail: contents.data?.failures.find((f) => f.did === win.author)?.message,
      };
  const handles = useResolvedHandles(record ? [record.author] : []);
  const authorHandle =
    record && handles.data?.[record.author] !== record.author
      ? (handles.data?.[record.author] ?? null)
      : null;

  const uri = formatSpaceRecordUri(
    win.spaceUri,
    win.author!,
    win.collection!,
    win.rkey!,
  );

  const title = (
    <>
      <FileIcon size={13} className="text-accent" />
      <span className="identifier min-w-0 text-[12px] font-semibold text-ink">
        {win.rkey}
      </span>
      <span className="identifier min-w-0 text-[10px] text-faint">
        {lastSegment(win.collection!)}
      </span>
      <div className="flex-1" />
      <a
        className="os-icon-btn"
        href={atprotoAtUrl(uri)}
        target="_blank"
        rel="noreferrer"
        title="Inspect in Taproot"
        aria-label="Inspect this record in Taproot"
      >
        <ExternalIcon size={13} />
      </a>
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
      label={`Record ${win.rkey}`}
      title={title}
      uri={{ value: uri, href: atprotoAtUrl(uri) }}
      level="record"
      onClose={() => void closeWindowSaved(win.id)}
    >
      {editing ? (
        <Composer
          spaceUri={win.spaceUri}
          collection={win.collection!}
          mode="edit"
          original={editing}
          winId={win.id}
          onDone={() => setEditing(null)}
          onCancel={() => setEditing(null)}
        />
      ) : access.isLoading || contents.isLoading ? (
        <div className="flex flex-col gap-3 p-5">
          <div className="h-3 w-40 animate-pulse rounded bg-panel" />
          <div className="h-20 animate-pulse rounded bg-panel" />
        </div>
      ) : !ready ? (
        access.data?.state === "error" ? (
          <ErrorLine
            className="p-5"
            {...failure("Couldn't open this space.", access.data.error)}
            onRetry={() => void access.refetch()}
          />
        ) : (
          <p className="p-5 text-[13px] text-mut">This space can&apos;t be read.</p>
        )
      ) : !record ? (
        unread ? (
          <ErrorLine className="p-5" {...readFailure} onRetry={() => void contents.refetch()} />
        ) : (
          <p className="p-5 text-[13px] text-mut">This file is gone.</p>
        )
      ) : (
        <div
          className="flex min-h-0 flex-1 flex-col"
          onContextMenu={(e) =>
            ctx.open(e, [
              {
                label: "Get Info",
                onSelect: () => openInfo(win.spaceUri, win.author!, win.collection!, win.rkey!),
              },
              { label: "Copy record URI", onSelect: () => void copyText(uri) },
              { label: "Inspect in Taproot", href: atprotoAtUrl(uri) },
            ])
          }
        >
          <RecordPreview
            record={record}
            spaceUri={win.spaceUri}
            credential={ready.credential}
            authorHandle={authorHandle}
            variant="window"
            onEdit={() => setEditing(record)}
            onDeleted={() => close(win.id)}
          />
        </div>
      )}
      {ctx.element}
    </OsWindowFrame>
  );
}
