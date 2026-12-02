"use client";

/**
 * The Spaces window, a network drive listing every space you host or have
 * mounted. Spaces are volumes on other machines, so they live here rather
 * than on the desktop. The desktop holds your home space and the files you
 * drop on it.
 */

import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useResolvedHandles } from "@/lib/hooks/use-spaces";
import { useViewMode } from "@/lib/view-mode";
import { HOME_TYPE } from "@/lib/spaces/home";
import { afterSharedGone, endShared, leaveShared, mountedSpaceOf, sharedSpaceOf, useSharedViews } from "@/lib/spaces/shared";
import { useWindows, windowId, type OsWin } from "@/stores/windows";
import { useActiveSession } from "@/stores/auth";
import { sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { OsWindowFrame } from "./os-window";
import { atprotoAtUrl, breakAtDots, opensOnSingleClick } from "./registry";
import { reverseDomain, useVolumes } from "./use-volumes";
import { VolumeGlyph } from "./volumes";
import { ViewToggle } from "./space-window";
import { useUi } from "./ui-context";
import { copyText, useCtxMenu, type CtxItem } from "./context-menu";
import { ErrorLine, failure, type Failure } from "./error-line";
import { NewSharedSheet, Sheet, useSharedLabels } from "./share-sheet";
import { ChevronDownIcon, FolderIcon, MountIcon, PlusIcon, SearchIcon } from "./icons";

/** localStorage key for folded domains. */
const FOLDED_KEY = "os-drive-folded";

function readFolded(): Set<string> {
  try {
    const raw = localStorage.getItem(FOLDED_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((d): d is string => typeof d === "string") : []);
  } catch {
    return new Set();
  }
}

function writeFolded(folded: Set<string>): void {
  try {
    localStorage.setItem(FOLDED_KEY, JSON.stringify([...folded]));
  } catch {
    // Storage unavailable.
  }
}

export function DriveWindow({ win, front }: { win: OsWin; front: boolean }) {
  const { groups, volumes, query } = useVolumes();
  const wins = useWindows((s) => s.wins);
  const openSpace = useWindows((s) => s.openSpace);
  const close = useWindows((s) => s.close);
  const session = useActiveSession();
  const canManage = sessionCanManage(session);
  const canWrite = sessionCanWrite(session);
  const canEnd = (space: string) => canWrite && (mountedSpaceOf(space)?.authority !== session?.did || canManage);
  const ui = useUi();
  const ctx = useCtxMenu();
  const openSharedFolder = useWindows((s) => s.openSharedFolder);
  const queryClient = useQueryClient();
  const { views: folderViews, refreshMounts } = useSharedViews("folder");
  const labelFor = useSharedLabels(folderViews, session?.did);
  const [making, setMaking] = useState(false);
  /** The folder or space pending delete or leave, with its label. */
  const [ending, setEnding] = useState<{ space: string; label: string; noun: "folder" | "space" } | null>(null);
  /** Shared folders open as folders, other volumes as spaces. */
  const openVolume = (uri: string) =>
    sharedSpaceOf(uri)?.kind === "folder" ? openSharedFolder(uri) : openSpace(uri);
  /** Menu item to delete your shared folder or leave someone else's, with confirmation. */
  const endItem = (space: string): CtxItem => {
    const view = folderViews.find((f) => f.mount.space === space);
    return {
      label: sharedSpaceOf(space)?.authority === session?.did ? "Delete folder…" : "Leave folder…",
      sep: true,
      danger: true,
      disabled: !canEnd(space),
      onSelect: () => setEnding({ space, label: view ? labelFor(view) : "Shared folder", noun: "folder" }),
    };
  };
  /** Menu item to delete your space or leave one you were added to, with confirmation. */
  const leaveItem = (space: string, label: string): CtxItem => ({
    label: mountedSpaceOf(space)?.authority === session?.did ? "Delete space…" : "Leave space…",
    sep: true,
    danger: true,
    disabled: !canEnd(space),
    onSelect: () => setEnding({ space, label, noun: "space" }),
  });

  /** True for your own spaces (other than home and chats) and for other-type spaces you were added to. */
  const endsHere = (v: { uri: string; hosted: boolean }) => {
    const m = mountedSpaceOf(v.uri);
    return !!m && (m.authority === session?.did || (!v.hosted && m.kind === "space"));
  };

  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  /**
   * Domains collapsed to their heading, so the window reads as a list of
   * apps. Loaded after mount because storage is browser-only. A filter
   * shows all matches, collapsed or not.
   */
  const [folded, setFolded] = useState<Set<string>>(new Set());
  useLayoutEffect(() => {
    setFolded(readFolded());
  }, []);
  const setFold = (next: Set<string>) => {
    setFolded(next);
    writeFolded(next);
  };
  const toggleFold = (domain: string) => {
    const next = new Set(folded);
    if (next.has(domain)) next.delete(domain);
    else next.add(domain);
    setFold(next);
  };
  const contentRef = useRef<HTMLDivElement>(null);
  const view = useViewMode("drive", contentRef);
  const list = view.mode === "list";

  const handles = useResolvedHandles(
    volumes.filter((v) => !v.hosted).map((v) => v.authority),
  );

  /** Volumes grouped under their domain heading, like a file manager groups by kind. */
  const q = filter.trim().toLowerCase();
  const sections = groups
    .map((g) => ({
      domain: g.domain,
      volumes: g.volumes.filter((v) => {
        if (!q) return true;
        const handle = handles.data?.[v.authority] ?? "";
        return (
          v.name.toLowerCase().includes(q) ||
          v.skey.toLowerCase().includes(q) ||
          v.spaceType.toLowerCase().includes(q) ||
          handle.toLowerCase().includes(q)
        );
      }),
    }))
    .filter((g) => g.volumes.length > 0);

  /** The domain of your home space, which is listed first. */
  const homeDomain = groups.find((g) =>
    g.volumes.some((v) => v.spaceType === HOME_TYPE && v.hosted),
  )?.domain;
  const ordered = [...sections].sort(
    (a, b) => Number(b.domain === homeDomain) - Number(a.domain === homeDomain),
  );

  const mounted = volumes.filter((v) => !v.hosted).length;
  const shownFolders = folderViews.filter((v) => !q || labelFor(v).toLowerCase().includes(q));
  const shown = sections.reduce((n, g) => n + g.volumes.length, 0) + shownFolders.length;
  const allFolded = sections.length > 0 && sections.every((g) => folded.has(g.domain));

  const title = (
    <>
      <span className="text-[12.5px] font-semibold text-ink">Spaces</span>
      <span className="font-mono text-[10px] text-faint">
        {volumes.length} volume{volumes.length === 1 ? "" : "s"}
      </span>
      <div className="flex-1" />
      <ViewToggle mode={view.mode} onChange={view.setMode} />
      {sections.length > 1 && !q && (
        <button
          type="button"
          className="os-btn-quiet"
          onClick={() => setFold(allFolded ? new Set() : new Set(sections.map((g) => g.domain)))}
        >
          {allFolded ? "unfold all" : "fold all"}
        </button>
      )}
      {session && (
        <>
          {canWrite && canManage && (
            <button type="button" className="os-btn-quiet" onClick={() => setMaking(true)}>
              <PlusIcon size={11} />
              new shared folder
            </button>
          )}
          <button type="button" className="os-btn-quiet" onClick={ui.openMount}>
            <MountIcon size={11} />
            mount space
          </button>
          {canManage && (
            <button
              type="button"
              className="os-btn !py-1"
              onClick={() => ui.openNewSpace()}
            >
              <PlusIcon size={11} />
              new space
            </button>
          )}
        </>
      )}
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
      label="Spaces"
      title={title}
      onClose={() => close(win.id)}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-1.5">
        <SearchIcon size={11} className="shrink-0 text-faint" />
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="filter volumes"
          spellCheck={false}
          className="os-line-bare w-full text-[11px]"
        />
      </div>

      <div
        ref={contentRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        onContextMenu={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          ctx.open(e, [
            { label: "Refresh", onSelect: () => void query.refetch(), disabled: !session },
            { label: "New space…", sep: true, onSelect: () => ui.openNewSpace(), disabled: !canManage },
            { label: "Mount a space…", onSelect: ui.openMount, disabled: !session },
            { label: "New shared folder…", onSelect: () => setMaking(true), disabled: !canManage || !canWrite },
          ]);
        }}
      >
        {/* Without a session the query stays pending, so handle signed-out
            separately or the window would be blank. */}
        {!session && (
          <p className="p-6 text-[13px] text-mut">Sign in to see your spaces.</p>
        )}
        {session && query.isLoading && (
          <p className="p-6 text-[13px] text-mut">Looking for your spaces…</p>
        )}
        {session && query.isError && (
          <ErrorLine
            className="p-6"
            {...failure("Couldn't load your spaces.", query.error)}
            onRetry={() => void query.refetch()}
          />
        )}
        {session && !query.isLoading && !query.isError && volumes.length === 0 && (
          <p className="max-w-[320px] p-6 text-[13px] leading-relaxed text-mut">
            Nothing here yet.
          </p>
        )}
        {volumes.length > 0 && sections.length === 0 && shownFolders.length === 0 && (
          <p className="p-6 text-[13px] text-mut [overflow-wrap:anywhere]">
            No volume matches &ldquo;{filter}&rdquo;.
          </p>
        )}

        {session && shownFolders.length > 0 && (
          <section className="border-b border-line">
            <h3 className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-6 pb-1 pt-4 text-[12.5px] font-semibold text-ink">
              <span className="min-w-0">Shared folders</span>
              <span className="flex-1" />
              <span className="font-mono text-[9.5px] font-normal text-faint">{shownFolders.length}</span>
            </h3>
            <div className="flex flex-col pb-2 pt-1">
              {shownFolders.map((v) => {
                const label = labelFor(v);
                const open = () => openSharedFolder(v.mount.space, label);
                return (
                  <button
                    key={v.mount.space}
                    type="button"
                    onClick={(e) => {
                      if (opensOnSingleClick(e.detail)) open();
                    }}
                    onDoubleClick={open}
                    onContextMenu={(e) => ctx.open(e, [{ label: "Open", onSelect: open }, endItem(v.mount.space)])}
                    className="flex w-full items-center gap-3 border-b border-line/60 px-6 py-2 text-left last:border-b-0 hover:bg-hover"
                  >
                    <FolderIcon size={14} className="shrink-0 text-accent" />
                    <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-ink [overflow-wrap:anywhere]">
                      {label}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {ordered.map((g) => {
          const isHere = g.domain === homeDomain;
          const isFolded = !q && folded.has(g.domain);
          return (
          <section
            key={g.domain}
            className={`border-b border-line last:border-b-0 ${
              isHere ? "bg-accent-soft" : ""
            }`}
          >
            <h3
              className={`flex flex-wrap items-baseline gap-x-3 gap-y-1 px-6 text-[12.5px] font-semibold ${
                isFolded ? "py-2.5" : "pb-1 pt-4"
              } ${isHere ? "text-accent" : "text-ink"}`}
            >
              {/* The fold button sits inside the heading so the heading keeps
                  its role. It is disabled while a filter is on, since all
                  matches are shown. */}
              <button
                type="button"
                aria-expanded={!isFolded}
                aria-label={isFolded ? `Show the volumes under ${reverseDomain(g.domain)}` : `Fold ${reverseDomain(g.domain)} to its heading`}
                disabled={!!q}
                onClick={() => toggleFold(g.domain)}
                className="flex min-w-0 items-center gap-3 text-left disabled:cursor-default"
              >
                <ChevronDownIcon
                  size={12}
                  className={`shrink-0 text-faint transition-transform ${isFolded ? "-rotate-90" : ""}`}
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">{breakAtDots(reverseDomain(g.domain))}</span>
              </button>
              {isHere && <span className="os-chip text-accent">this computer</span>}
              <span className="min-w-0 font-mono text-[9.5px] font-normal text-faint [overflow-wrap:anywhere]">
                {breakAtDots(`${g.domain}.*`)}
              </span>
              <span className="flex-1" />
              <span className="font-mono text-[9.5px] font-normal text-faint">{g.volumes.length}</span>
            </h3>
            {!isFolded && (
            <div
              className={
                list
                  ? "flex flex-col pb-2 pt-1"
                  : "flex flex-wrap content-start items-start gap-4 px-5 pb-5 pt-2"
              }
            >
              {g.volumes.map((v) => {
                const open = wins.some((w) => w.id === windowId("space", v.uri));
                const handle = handles.data?.[v.authority] ?? null;
                const onClick = (e: React.MouseEvent) => {
                  if (opensOnSingleClick(e.detail)) openVolume(v.uri);
                  else setSelected(v.uri);
                };
                const onContextMenu = (e: React.MouseEvent) =>
                  ctx.open(e, [
                    { label: "Open", onSelect: () => openVolume(v.uri) },
                    { label: "Copy space URI", onSelect: () => void copyText(v.uri) },
                    { label: "Inspect in Taproot", href: atprotoAtUrl(v.uri) },
                    // Shared folders also appear here, not only under Shared folders.
                    ...(sharedSpaceOf(v.uri)?.kind === "folder"
                      ? [endItem(v.uri)]
                      : endsHere(v)
                        ? [leaveItem(v.uri, v.name)]
                        : []),
                  ]);
                return list ? (
                  <button
                    key={v.uri}
                    type="button"
                    onClick={onClick}
                    onDoubleClick={() => openVolume(v.uri)}
                    onContextMenu={onContextMenu}
                    className={`flex w-full items-center gap-3 border-b border-line/60 px-6 py-2 text-left last:border-b-0 ${
                      selected === v.uri
                        ? "border-l-2 border-l-accent bg-accent-soft"
                        : "border-l-2 border-l-transparent hover:bg-hover"
                    }`}
                  >
                    {/* Space level is red, as on the tile. */}
                    <FolderIcon
                      size={14}
                      className={`shrink-0 ${open ? "text-red" : "text-red/75"}`}
                      fill={open ? "var(--red-soft)" : "var(--panel)"}
                    />
                    {/* Name and owner sit side by side when they fit, otherwise
                        the owner goes below the name. */}
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5 @2xl:flex-row @2xl:flex-wrap @2xl:items-baseline @2xl:gap-x-2.5">
                      <span className={`font-mono text-[11.5px] leading-snug [overflow-wrap:anywhere] ${open ? "text-ink" : "text-ink-2"}`}>
                        {v.name}
                        {v.skey !== "self" && (
                          <span className="ml-1.5 text-[9.5px] text-faint">{v.skey}</span>
                        )}
                      </span>
                      {!v.hosted && (
                        <span className="identifier min-w-0 text-[10.5px] leading-snug text-faint">
                          {handle ? `@${handle}` : v.authority}
                        </span>
                      )}
                    </span>
                    {/* Capped width so a long NSID wraps instead of pushing the name out. */}
                    <span className="identifier hidden max-w-[40%] shrink-0 text-[10.5px] text-faint @2xl:inline">
                      {v.spaceType}
                    </span>
                    {!v.hosted && (
                      <MountIcon size={11} className="shrink-0 text-green" strokeWidth={2.4} />
                    )}
                  </button>
                ) : (
                  <button
                    key={v.uri}
                    type="button"
                    onClick={onClick}
                    onDoubleClick={() => openVolume(v.uri)}
                    onContextMenu={onContextMenu}
                    className={`flex w-[118px] flex-col items-center gap-1.5 rounded-lg p-2 text-center ${
                      selected === v.uri ? "bg-accent-soft" : "hover:bg-hover"
                    }`}
                  >
                    <VolumeGlyph volume={v} open={open} authorityHandle={handle} />
                  </button>
                );
              })}
            </div>
            )}
          </section>
          );
        })}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-line px-3 py-1.5 font-mono text-[9.5px] text-faint">
        <span>
          {volumes.length - mounted} yours · {mounted} mounted
          {q && ` · ${shown} shown`}
        </span>
      </div>
      {ctx.element}
      {making && session && canManage && canWrite && (
        <NewSharedSheet
          did={session.did}
          kind="folder"
          onClose={() => setMaking(false)}
          onCreated={(created, name) => {
            setMaking(false);
            refreshMounts();
            openSharedFolder(created, name);
          }}
        />
      )}
      {ending && session && canEnd(ending.space) && (
        <EndSharedSheet
          did={session.did}
          space={ending.space}
          label={ending.label}
          noun={ending.noun}
          onClose={() => setEnding(null)}
          onGone={() => {
            setEnding(null);
            refreshMounts();
            afterSharedGone(session.did, ending.space, queryClient);
          }}
        />
      )}
    </OsWindowFrame>
  );
}

/**
 * Confirm sheet to delete your shared folder for everyone, or leave someone
 * else's folder or space. Uses the same wording as the People sheet.
 */
function EndSharedSheet({
  did,
  space,
  label,
  noun,
  onClose,
  onGone,
}: {
  did: string;
  space: string;
  label: string;
  noun: "folder" | "space";
  onClose: () => void;
  /** Called after deleting or leaving. */
  onGone: () => void;
}) {
  const mine = mountedSpaceOf(space)?.authority === did;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (mine) await endShared(did, space);
      else await leaveShared(did, space);
      onGone();
    } catch (e) {
      setError(failure(mine ? `Couldn't delete this ${noun}.` : `Couldn't leave this ${noun}.`, e));
      setBusy(false);
    }
  };
  return (
    <Sheet label={label} onClose={onClose} busy={busy}>
      <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
        <span className="text-red">
          {mine ? `delete this ${noun} for everyone?` : "leave? Everything you added is deleted."}
        </span>
        <button type="button" className="os-btn-danger !py-1" disabled={busy} onClick={() => void run()}>
          {busy ? (mine ? "deleting" : "leaving") : "yes"}
        </button>
        <button type="button" className="os-btn-quiet !py-1" disabled={busy} onClick={onClose}>
          no
        </button>
      </div>
      {error && <ErrorLine text={error.text} detail={error.detail} />}
    </Sheet>
  );
}
