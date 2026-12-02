"use client";

/** Get Info window for a file. Values are mono, wrapped and copyable. */

import {
  useResolvedHandles,
  useSpaceAccess,
  useSpaceContents,
  wasRead,
} from "@/lib/hooks/use-spaces";
import { formatSpaceRecordUri } from "@/lib/spaces/uri";
import { recordDate } from "@/lib/spaces/tid";
import { useWindows, type OsWin } from "@/stores/windows";
import { OsWindowFrame } from "./os-window";
import { atprotoAtUrl, lastSegment } from "./registry";
import { copyText } from "./context-menu";
import { CopyButton } from "./copy-button";
import { ErrorLine, failure, type Failure } from "./error-line";
import { InfoIcon } from "./icons";

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="group flex items-center gap-1">
    <button
      type="button"
      className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-1 py-0.5 text-left hover:bg-hover"
      onClick={() => void copyText(value)}
    >
      <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-faint">
        {label}
      </span>
      <span className="identifier text-[11px] leading-relaxed text-ink-2 group-hover:text-ink">
        {value}
      </span>
    </button>
    <CopyButton value={value} label={`Copy ${label}`} size={10} className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" />
    </div>
  );
}

export function InfoWindow({ win, front }: { win: OsWin; front: boolean }) {
  const close = useWindows((s) => s.close);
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
  const handles = useResolvedHandles(win.author ? [win.author] : []);
  const handle = handles.data?.[win.author ?? ""];

  const uri = formatSpaceRecordUri(
    win.spaceUri,
    win.author!,
    win.collection!,
    win.rkey!,
  );
  const date = record ? recordDate(record) : null;

  const title = (
    <>
      <InfoIcon size={13} className="text-accent" />
      <span className="identifier min-w-0 text-[12px] font-semibold text-ink">
        {win.rkey}
      </span>
      <span className="font-mono text-[10px] text-faint">info</span>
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
      label={`Info for ${win.rkey}`}
      title={title}
      uri={{ value: uri, href: atprotoAtUrl(uri) }}
      onClose={() => close(win.id)}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-4">
        {/* Why the rows that need the record (created, cid, rev) are missing. */}
        {access.data && !ready ? (
          access.data.state === "error" ? (
            <ErrorLine
              className="px-1"
              {...failure("Couldn't open this space.", access.data.error)}
              onRetry={() => void access.refetch()}
            />
          ) : (
            <p className="px-1 text-[13px] text-mut">This space can&apos;t be read.</p>
          )
        ) : ready && !record && !contents.isPending ? (
          unread ? (
            <ErrorLine className="px-1" {...readFailure} onRetry={() => void contents.refetch()} />
          ) : (
            <p className="px-1 text-[13px] text-mut">This file is gone.</p>
          )
        ) : null}
        <Row label="name" value={win.rkey!} />
        <Row label="kind" value={`${lastSegment(win.collection!)} · ${win.collection!}`} />
        <Row
          label="owner"
          value={
            handle && handle !== win.author
              ? `@${handle} · ${win.author!}`
              : win.author!
          }
        />
        {date && <Row label="created" value={date.toISOString()} />}
        {record?.cid && <Row label="cid" value={record.cid} />}
        {record?.rev && <Row label="rev" value={record.rev} />}
        <Row label="record uri" value={uri} />
        <Row label="space" value={win.spaceUri} />
        <a
          className="os-btn-quiet self-start"
          href={atprotoAtUrl(uri)}
          target="_blank"
          rel="noreferrer"
        >
          inspect in taproot
        </a>
      </div>
    </OsWindowFrame>
  );
}
