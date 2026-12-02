"use client";

/**
 * Window listing the spaces under one space-type domain (e.g. tasked.at)
 * as icons.
 */

import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { useWindows, windowId, type OsWin } from "@/stores/windows";
import { OsWindowFrame } from "./os-window";
import { atprotoAtUrl, breakAtDots, opensOnSingleClick } from "./registry";
import { reverseDomain, useVolumes } from "./use-volumes";
import { useUi } from "./ui-context";
import { useActiveSession } from "@/stores/auth";
import { sessionCanManage } from "@/lib/spaces/scopes";
import { VolumeGlyph } from "./volumes";
import { copyText, useCtxMenu } from "./context-menu";
import { ErrorLine, failure } from "./error-line";
import { PlusIcon, SearchIcon } from "./icons";
import { useState } from "react";

export function DomainWindow({ win, front }: { win: OsWin; front: boolean }) {
  const { groups, query } = useVolumes();
  const wins = useWindows((s) => s.wins);
  const openSpace = useWindows((s) => s.openSpace);
  const close = useWindows((s) => s.close);
  const ctx = useCtxMenu();
  const ui = useUi();
  const session = useActiveSession();

  const domain = win.domain!;
  const group = groups.find((g) => g.domain === domain);
  const volumes = group?.volumes ?? [];
  const handles = useResolvedHandles(
    volumes.filter((v) => !v.hosted).map((v) => v.authority),
  );
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const shown = volumes.filter((v) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    const handle = handles.data?.[v.authority] ?? "";
    return (
      v.name.toLowerCase().includes(q) ||
      v.skey.toLowerCase().includes(q) ||
      v.spaceType.toLowerCase().includes(q) ||
      handle.toLowerCase().includes(q)
    );
  });

  // Prefill the composer with "com.example." so the user types the rest of the type.
  const newHere = () => ui.openNewSpace(`${domain}.`);

  const title = (
    <>
      <span className="min-w-0 text-[12.5px] font-semibold text-ink [overflow-wrap:anywhere]">
        {breakAtDots(reverseDomain(domain))}
      </span>
      <span className="font-mono text-[10px] text-faint">
        {volumes.length} space{volumes.length === 1 ? "" : "s"}
      </span>
      <div className="flex-1" />
      {sessionCanManage(session) && (
        <button type="button" className="os-btn !py-1" onClick={newHere}>
          <PlusIcon size={11} />
          new space
        </button>
      )}
      <span className="min-w-0 font-mono text-[9.5px] text-faint [overflow-wrap:anywhere]">
        {breakAtDots(`${domain}.*`)}
      </span>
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
      label={`Domain ${reverseDomain(domain)}`}
      title={title}
      onClose={() => close(win.id)}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-1.5">
        <SearchIcon size={11} className="shrink-0 text-faint" />
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="filter spaces"
          spellCheck={false}
          className="os-line-bare w-full text-[11px]"
        />
      </div>
      <div
        className="flex min-h-0 flex-1 flex-wrap content-start items-start gap-5 overflow-y-auto p-6"
        onContextMenu={(e) => {
          // Only the empty area. Space icons have their own menu.
          if ((e.target as HTMLElement).closest("button")) return;
          ctx.open(e, [
            { label: "Refresh", onSelect: () => void query.refetch(), disabled: !session },
            {
              label: `New space under ${domain}.*`,
              sep: true,
              onSelect: newHere,
              disabled: !sessionCanManage(session),
            },
          ]);
        }}
      >
        {query.isError && (
          <ErrorLine
            className="w-full"
            {...failure("Couldn't load your spaces.", query.error)}
            onRetry={() => void query.refetch()}
          />
        )}
        {volumes.length === 0 && !query.isPending && !query.isError && (
          <p className="text-[13px] text-mut [overflow-wrap:anywhere]">
            No spaces under {breakAtDots(`${domain}.*`)}.
          </p>
        )}
        {shown.length === 0 && volumes.length > 0 && (
          <p className="text-[13px] text-mut [overflow-wrap:anywhere]">No space matches &ldquo;{filter}&rdquo;.</p>
        )}
        {shown.map((v) => (
          <button
            key={v.uri}
            type="button"
            onClick={(e) => {
              if (opensOnSingleClick(e.detail)) openSpace(v.uri);
              else setSelected(v.uri);
            }}
            onDoubleClick={() => openSpace(v.uri)}
            onContextMenu={(e) =>
              ctx.open(e, [
                { label: "Open", onSelect: () => openSpace(v.uri) },
                { label: "Copy space URI", onSelect: () => void copyText(v.uri) },
                { label: "Inspect in Taproot", href: atprotoAtUrl(v.uri) },
              ])
            }
            className={`flex w-[118px] flex-col items-center gap-1.5 rounded-lg p-2 text-center ${selected === v.uri ? "bg-accent-soft" : "hover:bg-hover"}`}
          >
            <VolumeGlyph
              volume={v}
              open={wins.some((w) => w.id === windowId("space", v.uri))}
              authorityHandle={handles.data?.[v.authority] ?? null}
            />
          </button>
        ))}
      </div>
      {ctx.element}
    </OsWindowFrame>
  );
}
