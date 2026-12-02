"use client";

/**
 * Window for an opened space. Collections show as folders and the status bar
 * shows the full space URI. Owners also get Sharing (member list) and
 * Settings (policy, delete) panels.
 */

import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { deleteLeftovers, hideVolume, myLeftovers } from "@/lib/spaces/leftovers";
import { forgetMount, useMounts } from "@/lib/spaces/shared";
import { useActiveSession } from "@/stores/auth";
import {
  useIdentity,
  useSpaceAccess,
  useSpaceContents,
} from "@/lib/hooks/use-spaces";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import { managingAppInfo } from "@/lib/spaces/managing-app";
import { canWriteSpaces } from "@/lib/spaces/scopes";
import { isValidNsid } from "@/lib/spaces/nsid";
import { useViewMode, type ViewMode } from "@/lib/view-mode";
import { useWindows, type OsWin } from "@/stores/windows";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import {
  atprotoAtUrl,
  breakAtDots,
  lastSegment,
  opensOnSingleClick,
  spaceTypeName,
  useRegistry,
} from "./registry";
import { SharingPanel } from "./sharing-panel";
import { SettingsPanel } from "./settings-panel";
import { copyText, useCtxMenu } from "./context-menu";
import { ErrorLine, failure, type Failure } from "./error-line";
import { LineField } from "./line-field";
import {
  ExternalIcon,
  FolderIcon,
  GridViewIcon,
  ListViewIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  UsersIcon,
} from "./icons";

/** Icon and list view toggle. Shared with the drive window. */
export function ViewToggle({
  mode,
  onChange,
}: {
  mode: ViewMode;
  onChange: (m: ViewMode) => void;
}) {
  const btn = (m: ViewMode, title: string, icon: React.ReactNode) => (
    <button
      type="button"
      className={`os-icon-btn !p-1 ${mode === m ? "text-ink" : "text-faint"}`}
      title={title}
      aria-label={title}
      aria-pressed={mode === m}
      onClick={() => onChange(m)}
    >
      {icon}
    </button>
  );
  return (
    <div className="flex shrink-0 items-center rounded-md border border-line" role="group" aria-label="View">
      {btn("icons", "Icon view", <GridViewIcon size={13} />)}
      {btn("list", "List view", <ListViewIcon size={13} />)}
    </div>
  );
}

function StateLine({
  line,
  action,
  onAction,
}: {
  line: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-[13.5px] text-mut [overflow-wrap:anywhere]">{line}</p>
      {action && onAction && (
        <button type="button" className="os-btn" onClick={onAction}>
          {action}
        </button>
      )}
    </div>
  );
}

/**
 * Shown to a writer when a space no longer exists. The owner's deletion
 * doesn't reach this account's host, so its records remain. Offers to
 * delete them and remove the volume.
 */
function GoneSpace({ space, onDone }: { space: string; onDone: () => void }) {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const { refresh: refreshMounts } = useMounts();
  const did = session?.did ?? null;
  const mine = useQuery({
    queryKey: ["leftovers", did, space],
    enabled: !!did,
    retry: false,
    queryFn: () => myLeftovers(did!, space),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const count = mine.data?.length ?? 0;
  const clear = async () => {
    if (!did) return;
    setBusy(true);
    setError(null);
    try {
      await deleteLeftovers(did, space);
      // Also remove it from my list, since Spaces shows everything in it, hidden or not.
      await forgetMount(did, space);
      hideVolume(did, space);
      refreshMounts();
      void queryClient.invalidateQueries({ queryKey: ["my-spaces"] });
      onDone();
    } catch (e) {
      setError(failure(count > 0 ? "Couldn't delete your records." : "Couldn't remove it.", e));
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-[13.5px] text-mut">There's no space at this address.</p>
      {did &&
        (mine.isError ? (
          <ErrorLine
            {...failure("Couldn't check what you wrote here.", mine.error)}
            onRetry={() => void mine.refetch()}
          />
        ) : (
          <p className="max-w-[34ch] text-[12px] leading-relaxed text-faint">
            {mine.isLoading
              ? "Checking what you wrote here."
              : count > 0
                ? `You still have ${count} ${count === 1 ? "record" : "records"} from this space.`
                : "Nothing of yours is left here."}
          </p>
        ))}
      {did && mine.data && (
        <button type="button" className={count > 0 ? "os-btn-danger" : "os-btn"} disabled={busy} onClick={() => void clear()}>
          {count > 0 ? "delete my records and remove it" : "remove it from Spaces"}
        </button>
      )}
      {error && <ErrorLine text={error.text} detail={error.detail} />}
    </div>
  );
}

type Panel = "browse" | "sharing" | "settings";

export function SpaceWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const registry = useRegistry();
  const ui = useUi();
  const close = useWindows((s) => s.close);
  const openFolder = useWindows((s) => s.openFolder);
  const [panel, setPanel] = useState<Panel>("browse");
  const [folderFilter, setFolderFilter] = useState("");
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const ctx = useCtxMenu();
  const contentRef = useRef<HTMLDivElement>(null);
  const view = useViewMode("space", contentRef);
  const list = view.mode === "list";

  const parsed = parseAtIdentifier(win.spaceUri);
  const space = parsed.kind === "space" ? parsed : null;
  const access = useSpaceAccess(win.spaceUri);
  const contents = useSpaceContents(win.spaceUri, access.data);
  const authorityId = useIdentity(space?.authority.raw ?? null);

  const name = space ? spaceTypeName(registry, space.spaceType) : win.spaceUri;
  const isOwner =
    !!session &&
    (space?.authority.raw === session.did || authorityId.data?.did === session.did);
  const ready = access.data?.state === "ready" ? access.data : null;
  // The member list controls who can read, whose writes are listed, or both.
  const usesMembers = ready?.config?.kind === "member";
  const canWrite = !!session && !!ready && canWriteSpaces(session.grantedScopes);

  /** Refetches access and contents, in case access was granted since. */
  const refreshSpace = () => {
    void access.refetch();
    void contents.refetch();
  };

  const folders = useMemo(() => {
    const declared =
      registry.spaceTypes.find((t) => t.nsid === space?.spaceType)?.collections ??
      [];
    // A host can return a record on two pages, so count it once.
    const counts: Record<string, number> = {};
    const seen = new Set<string>();
    for (const r of contents.data?.records ?? []) {
      const key = `${r.author}/${r.collection}/${r.rkey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      counts[r.collection] = (counts[r.collection] ?? 0) + 1;
    }
    // Registry data may list a collection twice, so dedupe.
    const all: string[] = [];
    for (const c of [...declared, ...Object.keys(counts)]) if (!all.includes(c)) all.push(c);
    return all.map((nsid) => ({
      nsid,
      count: counts[nsid] ?? 0,
    }));
  }, [registry.spaceTypes, space?.spaceType, contents.data?.records]);

  const shownFolders = useMemo(() => {
    const q = folderFilter.trim().toLowerCase();
    if (!q) return folders;
    return folders.filter((f) => f.nsid.toLowerCase().includes(q));
  }, [folders, folderFilter]);

  const title = (
    <>
      <span className="min-w-0 text-[12.5px] font-semibold leading-snug text-ink [overflow-wrap:anywhere]">
        {name}
      </span>
      {space && space.skey !== "self" && (
        <span className="identifier min-w-0 text-[10px] text-faint">{space.skey}</span>
      )}
      <span className="font-mono text-[10px] text-faint">
        {folders.length > 0
          ? `${folders.length} ${folders.length === 1 ? "collection" : "collections"}`
          : ""}
      </span>
      <div className="flex-1" />
      {ready?.config && (
        /* Read access label. For owners of members-only spaces, the chip opens
           the member list. */
        <button
          type="button"
          className={`os-chip ${panel === "sharing" ? "on" : ""} ${
            isOwner && usesMembers ? "cursor-pointer" : "cursor-default"
          }`}
          onClick={
            isOwner && usesMembers
              ? () => setPanel(panel === "sharing" ? "browse" : "sharing")
              : undefined
          }
        >
          {ready.config.policy === "managing-app"
            ? "app-managed"
            : ready.config.policy === "public"
              ? "public"
              : ready.config.policy === "only-me"
                ? "only you"
                : ready.config.policy === "member-list"
                  ? "members only"
                  : "readers unknown"}
        </button>
      )}
      <ViewToggle mode={view.mode} onChange={view.setMode} />
      {isOwner && usesMembers && (
        <button
          type="button"
          className={`os-icon-btn ${panel === "sharing" ? "text-accent" : ""}`}
          title="Sharing (members)"
          aria-label="Sharing"
          onClick={() => setPanel(panel === "sharing" ? "browse" : "sharing")}
        >
          <UsersIcon size={15} />
        </button>
      )}
      {isOwner && (
        <button
          type="button"
          className={`os-icon-btn ${panel === "settings" ? "text-accent" : ""}`}
          title="Settings"
          aria-label="Settings"
          onClick={() => setPanel(panel === "settings" ? "browse" : "settings")}
        >
          <SettingsIcon size={14} />
        </button>
      )}
      <a
        className="os-icon-btn"
        href={atprotoAtUrl(win.spaceUri)}
        target="_blank"
        rel="noreferrer"
        title="Inspect in Taproot"
        aria-label="Inspect in Taproot"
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
      label={`Space ${name}`}
      title={title}
      uri={{ value: win.spaceUri, href: atprotoAtUrl(win.spaceUri) }}
      level="space"
      onClose={() => close(win.id)}
    >
      {!space ? (
        <StateLine line={`Not a space URI: ${win.spaceUri}`} />
      ) : access.data?.state === "no-session" ? (
        <StateLine
          line="Sign in to look inside."
          action="sign in"
          onAction={ui.openLogin}
        />
      ) : access.data?.state === "absent" ? (
        <GoneSpace space={space.uri} onDone={() => close(win.id)} />
      ) : access.data?.state === "denied" ? (
        <StateLine
          line="You don't have access."
          action="check again"
          onAction={refreshSpace}
        />
      ) : access.data?.state === "unsupported" ? (
        <StateLine line="This account's host doesn't support spaces." />
      ) : access.data?.state === "error" ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <ErrorLine
            {...failure("Couldn't open this space.", access.data.error)}
            onRetry={() => void access.refetch()}
          />
        </div>
      ) : access.isLoading || !ready ? (
        <div className="flex flex-1 items-start gap-8 p-8">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex animate-pulse flex-col items-center gap-2">
              <div className="size-14 rounded-lg bg-panel" />
              <div className="h-2.5 w-14 rounded bg-panel" />
            </div>
          ))}
        </div>
      ) : panel === "sharing" ? (
        <SharingPanel
          spaceUri={win.spaceUri}
          repos={ready.repos}
          owner={isOwner}
          onBack={() => setPanel("browse")}
        />
      ) : panel === "settings" && ready.config ? (
        <SettingsPanel
          spaceUri={win.spaceUri}
          skey={space.skey}
          config={ready.config}
          windowId={win.id}
          onBack={() => setPanel("browse")}
        />
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-2 border-b border-line px-3.5 py-1.5">
            <SearchIcon size={11} className="shrink-0 text-faint" />
            <input
              value={folderFilter}
              onChange={(e) => setFolderFilter(e.target.value)}
              placeholder="filter collections"
              spellCheck={false}
              className="os-line-bare w-full text-[11px]"
            />
            {canWrite && !newFolderOpen && (
              <button
                type="button"
                className="os-btn shrink-0 !py-1"
                onClick={() => setNewFolderOpen(true)}
              >
                <PlusIcon size={11} />
                new folder
              </button>
            )}
          </div>
          {newFolderOpen && (
            <form
              className="flex shrink-0 items-end gap-2 border-b border-line px-3.5 py-2"
              onSubmit={(e) => {
                e.preventDefault();
                const nsid = newFolderName.trim();
                if (!isValidNsid(nsid)) return;
                openFolder(win.spaceUri, nsid);
                setNewFolderOpen(false);
                setNewFolderName("");
              }}
            >
              <label className="flex min-w-0 flex-1 flex-col gap-1">
                {/* The example keeps its case because NSIDs are case-sensitive. */}
                <span className="font-mono text-[9.5px] uppercase tracking-wider text-faint">
                  folder name, like <span className="normal-case">my.notes.note</span>
                </span>
                <LineField
                  value={newFolderName}
                  onValue={setNewFolderName}
                  autoFocus
                  spellCheck={false}
                  autoCapitalize="none"
                  className="os-line-input w-full !py-1 !text-[11.5px]"
                />
              </label>
              <button
                type="submit"
                className="os-btn"
                disabled={!isValidNsid(newFolderName.trim())}
              >
                create
              </button>
              <button
                type="button"
                className="os-btn-quiet"
                onClick={() => {
                  setNewFolderOpen(false);
                  setNewFolderName("");
                }}
              >
                cancel
              </button>
            </form>
          )}
          {list && (
            <div className="flex shrink-0 items-center border-b border-line px-3.5 py-1.5 font-mono text-[9.5px] font-semibold uppercase tracking-[0.14em] text-faint">
              <span className="flex-1">name</span>
              <span className="w-[64px] shrink-0 text-right">records</span>
            </div>
          )}
          <div
            ref={contentRef}
            className={
              list
                ? "flex min-h-0 flex-1 flex-col overflow-y-auto"
                : "flex min-h-0 flex-1 flex-wrap content-start items-start gap-7 overflow-y-auto p-7"
            }
            onContextMenu={(e) => {
              if ((e.target as HTMLElement).closest("button")) return;
              ctx.open(e, [
                { label: "Refresh", onSelect: refreshSpace },
                ...(canWrite
                  ? [{ label: "New folder…", sep: true, onSelect: () => setNewFolderOpen(true) }]
                  : []),
              ]);
            }}
          >
            {contents.isError && (
              <ErrorLine
                className={list ? "px-4 py-4" : "w-full"}
                {...failure("Couldn't load what's in this space.", contents.error)}
                onRetry={() => void contents.refetch()}
              />
            )}
            {shownFolders.length === 0 && folders.length > 0 && (
              <p className={`text-[13px] text-mut [overflow-wrap:anywhere] ${list ? "px-4 py-4" : ""}`}>
                No collection matches &ldquo;{folderFilter}&rdquo;.
              </p>
            )}
            {folders.length === 0 && !contents.isLoading && !contents.isError && (
              <p className={`text-[13px] text-mut ${list ? "px-4 py-4" : ""}`}>
                Nothing here yet.
              </p>
            )}
            {shownFolders.map((f) => {
              const isSelected = selectedFolder === f.nsid;
              const onClick = (e: React.MouseEvent) => {
                if (opensOnSingleClick(e.detail)) openFolder(win.spaceUri, f.nsid);
                else setSelectedFolder(f.nsid);
              };
              const onContextMenu = (e: React.MouseEvent) =>
                ctx.open(e, [
                  { label: "Open", onSelect: () => openFolder(win.spaceUri, f.nsid) },
                  { label: "Copy collection NSID", onSelect: () => void copyText(f.nsid) },
                  { label: "Lexicon in Taproot", href: `https://atproto.at/lexicon/${f.nsid}` },
                ]);
              return list ? (
                <button
                  key={f.nsid}
                  type="button"
                  onClick={onClick}
                  onDoubleClick={() => openFolder(win.spaceUri, f.nsid)}
                  onContextMenu={onContextMenu}
                  className={`group flex w-full items-center gap-3 border-b border-line/60 px-3.5 py-2 text-left ${
                    isSelected
                      ? "border-l-2 border-l-accent bg-accent-soft"
                      : "border-l-2 border-l-transparent hover:bg-hover"
                  }`}
                >
                  {/* one color per LEVEL: folders are green, like their window line */}
                  <FolderIcon size={14} className="shrink-0 text-green" fill="var(--green-soft)" />
                  {/* Side by side when they fit, otherwise the NSID goes below the name. */}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 @2xl:flex-row @2xl:flex-wrap @2xl:items-baseline @2xl:gap-x-2.5">
                    <span className="text-[12.5px] font-medium leading-snug text-ink-2 [overflow-wrap:anywhere] group-hover:text-ink">
                      {lastSegment(f.nsid)}
                    </span>
                    <span className="identifier min-w-0 text-[10.5px] leading-snug text-faint">
                      {f.nsid}
                    </span>
                  </span>
                  <span className="w-[64px] shrink-0 text-right font-mono text-[10.5px] text-faint">
                    {contents.isLoading ? "…" : f.count}
                  </span>
                </button>
              ) : (
                <button
                  key={f.nsid}
                  type="button"
                  onClick={onClick}
                  onDoubleClick={() => openFolder(win.spaceUri, f.nsid)}
                  onContextMenu={onContextMenu}
                  className={`group flex w-[96px] flex-col items-center gap-1.5 rounded-lg p-2 text-center ${isSelected ? "bg-accent-soft" : "hover:bg-hover"}`}
                >
                  {/* one color per LEVEL: folders are green, like their window line */}
                  <FolderIcon size={54} className="text-green" fill="var(--green-soft)" />
                  <span className="max-w-full text-[12.5px] font-medium text-ink-2 [overflow-wrap:anywhere] group-hover:text-ink">
                    {lastSegment(f.nsid)}
                  </span>
                  <span className="-mt-1 font-mono text-[9.5px] text-faint">
                    {contents.isLoading
                      ? "…"
                      : `${f.count} item${f.count === 1 ? "" : "s"}`}
                  </span>
                </button>
              );
            })}
          </div>
          {contents.data &&
            (contents.data.failures.length > 0 ||
              contents.data.truncatedRepos > 0) && (
            <div className="flex items-center gap-2 border-t border-line bg-amber-soft px-3 py-1.5">
              <span className="font-mono text-[10px] text-amber">
                {[
                  contents.data.failures.length > 0
                    ? `${contents.data.failures.length} writer${contents.data.failures.length === 1 ? "" : "s"} unreachable`
                    : null,
                  contents.data.truncatedRepos > 0
                    ? `${contents.data.truncatedRepos} more writer${contents.data.truncatedRepos === 1 ? "" : "s"} not shown`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              <button
                type="button"
                className="font-mono text-[10px] uppercase tracking-wider text-amber underline"
                onClick={() => contents.refetch()}
              >
                retry
              </button>
            </div>
          )}
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1 border-t border-line px-3 py-1.5">
            <span className="min-w-0 font-mono text-[9.5px] text-faint [overflow-wrap:anywhere]">
              {ready.repos.length} writer{ready.repos.length === 1 ? "" : "s"}
              {" · "}
              {isOwner ? "you own this volume" : "mounted"}
              {ready.config?.managingApp && (
                <>
                  {" · managed by "}
                  {breakAtDots(managingAppInfo(ready.config.managingApp).label)}
                </>
              )}
            </span>
          </div>
        </>
      )}
      {ctx.element}
    </OsWindowFrame>
  );
}
