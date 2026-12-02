"use client";

/**
 * Folder window: a file browser for one collection in a space. Click to
 * preview in the side pane, double-click to open the record in its own
 * window, right-click for Open, Get Info, Copy, Inspect and Edit. The
 * filter searches names, owners and content.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useActiveSession } from "@/stores/auth";
import {
  useResolvedHandles,
  useSpaceAccess,
  useSpaceContents,
  wasRead,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import { formatSpaceRecordUri, parseAtIdentifier } from "@/lib/spaces/uri";
import { appFor, openRecordWithApp } from "@/lib/open-with";
import { recordDate, relativeTime } from "@/lib/spaces/tid";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { homeSpaceUri, NOTE_COLLECTION } from "@/lib/spaces/home";
import { closeWindowSaved, useWindows, type OsWin } from "@/stores/windows";
import { askDiscard } from "@/stores/discard-prompt";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl, breakAtDots, dominantText, lastSegment } from "./registry";
import { RecordPreview } from "./record-preview";
import { Composer } from "./composer";
import { copyText, useCtxMenu, type CtxItem } from "./context-menu";
import { ErrorLine, failure } from "./error-line";
import { BackIcon, ChevronDownIcon, FileIcon, PlusIcon, SearchIcon } from "./icons";

const AUTHOR_DOTS = ["bg-accent", "bg-green", "bg-amber", "bg-ice"];

type Pane =
  | { mode: "preview" }
  /**
   * `draft` numbers each draft, so a new one starts a fresh composer and a
   * late save from an old one can't close it.
   */
  | { mode: "compose"; intent?: unknown; draft: number }
  | { mode: "edit"; record: SpaceRecord; draft: number };

export function FolderWindow({ win, front }: { win: OsWin; front: boolean }) {
  const session = useActiveSession();
  const ui = useUi();
  const openSpace = useWindows((s) => s.openSpace);
  const openRecord = useWindows((s) => s.openRecord);
  const openInfo = useWindows((s) => s.openInfo);
  const openNotes = useWindows((s) => s.openNotes);
  const collection = win.collection!;
  const ctx = useCtxMenu();

  const access = useSpaceAccess(win.spaceUri);
  const contents = useSpaceContents(win.spaceUri, access.data);
  const ready = access.data?.state === "ready" ? access.data : null;

  const all = useMemo(() => {
    // A host can return the same record on two pages, so dedupe.
    const seen = new Set<string>();
    return (contents.data?.records ?? []).filter((r) => {
      if (r.collection !== collection) return false;
      const key = `${r.author}/${r.rkey}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [contents.data?.records, collection]);
  const authors = useMemo(() => [...new Set(all.map((r) => r.author))], [all]);
  const handles = useResolvedHandles(authors);

  const [filter, setFilter] = useState("");
  /** Sort order. Defaults to newest first. */
  const [sort, setSort] = useState<{ key: "name" | "owner" | "modified"; dir: 1 | -1 }>({
    key: "modified",
    dir: -1,
  });
  /** Owner column width, resizable by dragging. */
  const [ownerW, setOwnerW] = useState(230);
  const colDrag = useRef<{ startX: number; baseW: number } | null>(null);

  const records = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = !q
      ? all
      : all.filter((r) => {
          const handle = handles.data?.[r.author] ?? "";
          const text = dominantText(r.value) ?? "";
          return (
            r.rkey.toLowerCase().includes(q) ||
            r.author.toLowerCase().includes(q) ||
            handle.toLowerCase().includes(q) ||
            text.toLowerCase().includes(q)
          );
        });
    const ownerOf = (r: SpaceRecord) => handles.data?.[r.author] ?? r.author;
    return [...filtered].sort((a, b) => {
      if (sort.key === "name") return sort.dir * a.rkey.localeCompare(b.rkey);
      if (sort.key === "owner") return sort.dir * ownerOf(a).localeCompare(ownerOf(b));
      const ta = recordDate(a)?.getTime() ?? 0;
      const tb = recordDate(b)?.getTime() ?? 0;
      return sort.dir * (ta - tb);
    });
  }, [all, filter, handles.data, sort]);

  const toggleSort = (key: "name" | "owner" | "modified") =>
    setSort((s0) =>
      s0.key === key
        ? { key, dir: s0.dir === 1 ? -1 : 1 }
        : { key, dir: key === "modified" ? -1 : 1 },
    );
  const sortIcon = (key: string) =>
    sort.key === key && (
      <span className="ml-0.5 inline-flex align-middle">
        <span className="sr-only">{sort.dir === 1 ? "ascending" : "descending"}</span>
        <ChevronDownIcon size={10} className={sort.dir === 1 ? "rotate-180" : undefined} />
      </span>
    );

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [pane, setPane] = useState<Pane>(
    win.intent !== undefined
      ? { mode: "compose", intent: win.intent, draft: 0 }
      : { mode: "preview" },
  );
  /** On small screens, show either the list or the pane. */
  const [mobileView, setMobileView] = useState<"list" | "pane">(
    win.intent !== undefined ? "pane" : "list",
  );
  const drafts = useRef(0);
  const paneRef = useRef(pane);
  useLayoutEffect(() => {
    paneRef.current = pane;
  });
  /** The open draft's number, for its composer's completions. */
  const paneDraft = pane.mode === "preview" ? -1 : pane.draft;
  /** Closes the composer for `draft`, unless a newer draft replaced it. */
  const finishDraft = (draft: number, toList: boolean) => {
    const now = paneRef.current;
    if (now.mode === "preview" || now.draft !== draft) return;
    setPane({ mode: "preview" });
    if (toList) setMobileView("list");
  };
  /** True while the composer holds changes. */
  const dirtyRef = useRef(false);
  /** Runs `next` once any composer changes are discarded, or not at all if the person cancels. */
  const leavePane = async (next: () => void) => {
    if (dirtyRef.current && !(await askDiscard())) return;
    dirtyRef.current = false;
    next();
  };
  // If an already open folder receives a draft, open the composer with it.
  const seenIntent = useRef(win.intent);
  useEffect(() => {
    if (win.intent === undefined || win.intent === seenIntent.current) return;
    seenIntent.current = win.intent;
    const intent = win.intent;
    void leavePane(() => {
      setPane({ mode: "compose", intent, draft: ++drafts.current });
      setMobileView("pane");
    });
    // leavePane changes every render, so it's left out of the deps.
  }, [win.intent]);

  // When asked to reveal a record, select it and scroll to it once it's in
  // the list. Clear the filter so it can't hide the record. An open
  // composer or edit is left alone, and only the selection changes.
  const seenReveal = useRef<number | null>(null);
  const [scrollTo, setScrollTo] = useState<string | null>(null);
  /** A record that couldn't be revealed, because it was deleted or its repo failed to load. */
  const [missing, setMissing] = useState<{ rkey: string; reason: "gone" | "unread" } | null>(null);
  useEffect(() => {
    if (!win.reveal || win.reveal.n === seenReveal.current) return;
    seenReveal.current = win.reveal.n;
    const key = `${win.reveal.author}/${win.reveal.rkey}`;
    setFilter("");
    setMissing(null);
    setSelectedKey(key);
    setScrollTo(key);
    if (pane.mode === "preview") setMobileView("pane");
  }, [win.reveal, pane.mode]);
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!scrollTo) return;
    // Wait for a finished read. During a refetch the old contents are still shown.
    if (!contents.data || contents.isFetching) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(scrollTo)}"]`);
    if (row) {
      // A hidden row can't scroll into view (the list is hidden on narrow
      // windows), so keep the target until the list is shown.
      if (row.offsetParent === null) return;
      row.scrollIntoView({ block: "nearest" });
      setScrollTo(null);
      return;
    }
    if (all.some((r) => `${r.author}/${r.rkey}` === scrollTo)) return;
    const slash = scrollTo.indexOf("/");
    const author = scrollTo.slice(0, slash);
    // The record is gone only if the author's repo was read without it, or
    // the author isn't a writer here. If the repo failed or was past the
    // read cap, we don't know.
    const unread =
      !wasRead(contents.data, author) &&
      (ready?.repos.some((r) => r.did === author) ?? false);
    setMissing({ rkey: scrollTo.slice(slash + 1), reason: unread ? "unread" : "gone" });
    setSelectedKey(null);
    setScrollTo(null);
    // The notice is above the list, so show the list on narrow windows.
    setMobileView("list");
  }, [scrollTo, records, all, contents.data, contents.isFetching, mobileView, ready]);

  // Don't fall back to the first record while a reveal is pending or failed,
  // or the preview would show an unrelated record.
  const selected =
    records.find((r) => `${r.author}/${r.rkey}` === selectedKey) ??
    (scrollTo || missing ? null : records[0]) ??
    null;

  const parsed = parseAtIdentifier(win.spaceUri);
  const space = parsed.kind === "space" ? parsed : null;
  const canWrite = sessionCanWrite(session);

  // A record of mine with rkey "self" means a singleton collection
  // (literal:self, like the wallpaper). A new file would collide with it,
  // so the user edits the existing one instead.
  const haveMySingleton =
    !!session && all.some((r) => r.author === session.did && r.rkey === "self");

  const authorDot = (author: string) =>
    AUTHOR_DOTS[Math.max(0, authors.indexOf(author)) % AUTHOR_DOTS.length];
  const handleFor = (author: string) => {
    const h = handles.data?.[author];
    return h && h !== author ? `@${h}` : author;
  };
  const recordUri = (r: SpaceRecord) =>
    formatSpaceRecordUri(win.spaceUri, r.author, r.collection, r.rkey);

  const fileMenu = (r: SpaceRecord): CtxItem[] => [
    {
      label: "Open",
      onSelect: () => openRecordWithApp(win.spaceUri, r, session?.did ?? null),
    },
    ...(appFor(r.collection)
      ? [
          {
            label: "Open as record",
            onSelect: () => openRecord(win.spaceUri, r.author, r.collection, r.rkey),
          },
        ]
      : []),
    {
      label: "Get Info",
      onSelect: () => openInfo(win.spaceUri, r.author, r.collection, r.rkey),
    },
    { label: "Copy record URI", sep: true, onSelect: () => void copyText(recordUri(r)) },
    { label: "Inspect in Taproot", href: atprotoAtUrl(recordUri(r)) },
    ...(canWrite && session?.did === r.author && r.value !== undefined
      ? [
          {
            label: "Edit",
            sep: true,
            onSelect: () =>
              void leavePane(() => {
                setSelectedKey(`${r.author}/${r.rkey}`);
                setPane({ mode: "edit", record: r, draft: ++drafts.current });
                setMobileView("pane");
              }),
          },
        ]
      : []),
  ];

  const title = (
    <>
      <span className="min-w-0 text-[12.5px] font-semibold text-ink [overflow-wrap:anywhere]">
        {lastSegment(collection)}
      </span>
      <span className="hidden min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere] sm:inline">
        {breakAtDots(collection)}
      </span>
      <div className="flex-1" />
      {collection === NOTE_COLLECTION &&
        session &&
        win.spaceUri === homeSpaceUri(session.did) && (
        <button type="button" className="os-btn-quiet" onClick={() => openNotes()}>
          open in Notes
        </button>
      )}
      {canWrite && ready && !haveMySingleton && (
        <button
          type="button"
          className="os-btn"
          onClick={() =>
            void leavePane(() => {
              setPane({ mode: "compose", draft: ++drafts.current });
              setMobileView("pane");
            })
          }
        >
          <PlusIcon size={11} />
          new file
        </button>
      )}
    </>
  );

  const crumbSep = (
    <span className="text-line-strong" aria-hidden>
      &#8250;
    </span>
  );
  const crumbBtn =
    "cursor-pointer text-ink-2 underline decoration-transparent underline-offset-2 hover:text-ink hover:decoration-[color-mix(in_srgb,var(--c)_60%,transparent)]";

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
      label={`Collection ${lastSegment(collection)}`}
      title={title}
      uri={{ value: win.spaceUri, href: atprotoAtUrl(win.spaceUri) }}
      level="folder"
      onClose={() => void closeWindowSaved(win.id)}
    >
      {/* Path bar, where each crumb is a control, plus the filter line. */}
      <div className="flex items-center gap-2.5 border-b border-line px-3 py-2">
        <button
          type="button"
          className="os-icon-btn"
          title="Up to the space"
          aria-label="Up to the space"
          onClick={() => openSpace(win.spaceUri)}
        >
          <BackIcon size={13} />
        </button>
        <div className="identifier flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[10.5px] leading-relaxed text-faint">
          {/* Narrow windows show only skey › collection. The footer has the full URI. */}
          <span className="hidden @2xl:contents">
            <span>at://</span>
            {crumbSep}
            <a
              className={crumbBtn}
              href={atprotoAtUrl(`at://${space?.authority.raw ?? ""}`)}
              target="_blank"
              rel="noreferrer"
              title="Inspect the authority in taproot"
            >
              {space?.authority.raw ?? "?"}
            </a>
            {crumbSep}
            <span>space</span>
            {crumbSep}
            <button type="button" className={crumbBtn} title="Open the space" onClick={() => openSpace(win.spaceUri)}>
              {space?.spaceType}
            </button>
            {crumbSep}
          </span>
          <button type="button" className={crumbBtn} title="Open the space" onClick={() => openSpace(win.spaceUri)}>
            {space?.skey}
          </button>
          {crumbSep}
          <span className="text-accent">{collection}</span>
        </div>
        <div className="flex w-[96px] shrink-0 items-center gap-1.5 @2xl:w-[150px]">
          <SearchIcon size={11} className="shrink-0 text-faint" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="filter"
            spellCheck={false}
            className="os-line-bare w-full text-[11px]"
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* file list */}
        <div
          className={`min-w-0 flex-1 flex-col border-r border-line ${mobileView === "pane" ? "hidden @2xl:flex" : "flex"}`}
        >
          <div className="flex items-center border-b border-line px-3.5 py-1.5 font-mono text-[9.5px] font-semibold uppercase tracking-[0.14em] text-faint">
            <button type="button" className="min-w-[120px] flex-1 cursor-pointer text-left hover:text-ink" onClick={() => toggleSort("name")}>
              name{sortIcon("name")}
            </button>
            <div
              className="mx-1 hidden h-4 w-[5px] shrink-0 cursor-col-resize border-l border-line-strong @2xl:block"
              onPointerDown={(e) => {
                colDrag.current = { startX: e.clientX, baseW: ownerW };
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (!colDrag.current) return;
                setOwnerW(
                  Math.min(420, Math.max(110, colDrag.current.baseW - (e.clientX - colDrag.current.startX))),
                );
              }}
              onPointerUp={() => {
                colDrag.current = null;
              }}
              onPointerCancel={() => {
                colDrag.current = null;
              }}
            />
            <button
              type="button"
              className="hidden cursor-pointer text-left hover:text-ink @2xl:block"
              style={{ width: ownerW }}
              onClick={() => toggleSort("owner")}
            >
              owner{sortIcon("owner")}
            </button>
            <button
              type="button"
              className="w-[60px] shrink-0 cursor-pointer text-left hover:text-ink"
              onClick={() => toggleSort("modified")}
            >
              modified{sortIcon("modified")}
            </button>
          </div>
          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
            {missing && (
              <p className="flex items-start gap-2 border-b border-line bg-panel px-4 py-2 text-[11px] text-amber">
                <span className="min-w-0 flex-1">
                  <span className="identifier">{missing.rkey}</span>{" "}
                  {missing.reason === "gone" ? "is no longer in this folder." : "couldn't be read from its repo."}
                </span>
                <button type="button" className="os-link cursor-pointer shrink-0" onClick={() => setMissing(null)}>
                  Dismiss
                </button>
              </p>
            )}
            {(access.isLoading || contents.isLoading) &&
              [0, 1, 2, 3].map((i) => (
                <div key={i} className="mx-3.5 my-3 h-4 animate-pulse rounded bg-panel" />
              ))}
            {access.data?.state === "error" && (
              <ErrorLine
                className="px-4 py-4"
                {...failure("Couldn't open this space.", access.data.error)}
                onRetry={() => void access.refetch()}
              />
            )}
            {ready && contents.isError && (
              <ErrorLine
                className="px-4 py-4"
                {...failure("Couldn't load this folder.", contents.error)}
                onRetry={() => void contents.refetch()}
              />
            )}
            {access.data && access.data.state !== "ready" && access.data.state !== "error" && (
              <p className="px-4 py-4 text-[13px] text-mut">
                {access.data.state === "no-session" ? (
                  <>
                    Sign in to read this folder.{" "}
                    <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
                      Sign in
                    </button>
                  </>
                ) : (
                  <>
                    {access.data.state === "absent"
                      ? session && win.spaceUri === homeSpaceUri(session.did)
                        ? "No home space yet."
                        : "This space doesn't exist."
                      : access.data.state === "denied"
                        ? "You don't have access."
                        : "This account's host does not support spaces."}{" "}
                    <button
                      type="button"
                      className="os-link cursor-pointer"
                      onClick={() => void access.refetch()}
                    >
                      check again
                    </button>
                  </>
                )}
              </p>
            )}
            {ready && contents.data && !contents.isError && all.length === 0 && (
              <p className="px-4 py-4 text-[13px] text-mut">
                Nothing here yet.
              </p>
            )}
            {ready && all.length > 0 && records.length === 0 && (
              <p className="px-4 py-4 text-[13px] text-mut [overflow-wrap:anywhere]">
                Nothing matches &ldquo;{filter}&rdquo;.{" "}
                <button type="button" className="os-link cursor-pointer" onClick={() => setFilter("")}>
                  Clear
                </button>
              </p>
            )}
            {records.map((r) => {
              const key = `${r.author}/${r.rkey}`;
              const isSelected = selected === r;
              const date = recordDate(r);
              return (
                <button
                  key={key}
                  data-row={key}
                  type="button"
                  /* Rows can be dragged anywhere that accepts a URI, like a
                     chat. The data is the record's at:// URI. */
                  draggable
                  onDragStart={(e) => {
                    const uri = formatSpaceRecordUri(win.spaceUri, r.author, r.collection, r.rkey);
                    e.dataTransfer.setData("text/uri-list", uri);
                    e.dataTransfer.setData("text/plain", uri);
                    e.dataTransfer.effectAllowed = "copy";
                  }}
                  onClick={() =>
                    void leavePane(() => {
                      setMissing(null);
                      setSelectedKey(key);
                      setPane({ mode: "preview" });
                      setMobileView("pane");
                    })
                  }
                  onDoubleClick={() => openRecordWithApp(win.spaceUri, r, session?.did ?? null)}
                  onContextMenu={(e) => ctx.open(e, fileMenu(r))}
                  className={`flex w-full items-start gap-3 border-b border-line/60 px-3.5 py-2.5 text-left ${
                    isSelected
                      ? "border-l-2 border-l-accent bg-accent-soft"
                      : "border-l-2 border-l-transparent hover:bg-hover"
                  }`}
                >
                  {/* Keep a minimum width for the name. On narrow windows the
                      owner column shrinks instead. */}
                  <span className="flex min-w-[120px] flex-1 items-start gap-2.5">
                    <FileIcon
                      size={14}
                      className={`mt-0.5 shrink-0 ${isSelected ? "text-accent" : "text-faint"}`}
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="identifier min-w-0 text-[11.5px] leading-snug text-ink-2">
                        {r.rkey}
                      </span>
                      <span className="flex items-start gap-1.5 font-mono text-[10.5px] leading-snug text-mut @2xl:hidden">
                        <span className={`mt-1 size-1.5 shrink-0 rounded-full ${authorDot(r.author)}`} aria-hidden />
                        <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{breakAtDots(handleFor(r.author))}</span>
                      </span>
                    </span>
                  </span>
                  <span
                    className="hidden items-start gap-1.5 font-mono text-[10.5px] leading-snug text-mut @2xl:flex"
                    style={{ width: ownerW }}
                  >
                    <span className={`mt-1 size-1.5 shrink-0 rounded-full ${authorDot(r.author)}`} aria-hidden />
                    <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{breakAtDots(handleFor(r.author))}</span>
                  </span>
                  <span className="w-[60px] shrink-0 font-mono text-[10.5px] text-faint">
                    {date ? relativeTime(date) : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* right pane: preview / composer */}
        <div
          className={`w-full flex-col @2xl:w-[340px] @2xl:shrink-0 ${mobileView === "list" ? "hidden @2xl:flex" : "flex"}`}
        >
          <button
            type="button"
            className="flex items-center gap-2 border-b border-line px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-faint @2xl:hidden"
            onClick={() => setMobileView("list")}
          >
            <BackIcon size={12} /> files
          </button>
          {pane.mode === "compose" ? (
            <Composer
              key={`compose:${pane.draft}`}
              spaceUri={win.spaceUri}
              collection={collection}
              mode="create"
              initialValue={pane.intent}
              winId={win.id}
              dirtyRef={dirtyRef}
              onDone={() => finishDraft(paneDraft, true)}
              onCancel={() => finishDraft(paneDraft, true)}
            />
          ) : pane.mode === "edit" ? (
            <Composer
              /* Key by record so switching records doesn't carry a draft over. */
              key={`edit:${pane.record.author}/${pane.record.rkey}:${pane.draft}`}
              spaceUri={win.spaceUri}
              collection={collection}
              mode="edit"
              original={pane.record}
              winId={win.id}
              dirtyRef={dirtyRef}
              onDone={() => finishDraft(paneDraft, false)}
              onCancel={() => finishDraft(paneDraft, false)}
            />
          ) : selected && ready ? (
            <RecordPreview
              /* Key by record so a pending delete confirm doesn't carry over. */
              key={`preview:${selected.author}/${selected.rkey}`}
              record={selected}
              spaceUri={win.spaceUri}
              credential={ready.credential}
              authorHandle={
                handles.data?.[selected.author] &&
                handles.data[selected.author] !== selected.author
                  ? handles.data[selected.author]
                  : null
              }
              variant="pane"
              onEdit={() => setPane({ mode: "edit", record: selected, draft: ++drafts.current })}
              onDeleted={() => {
                setSelectedKey(null);
                setPane({ mode: "preview" });
                setMobileView("list");
              }}
            />
          ) : null}
        </div>
      </div>

      {/* status bar */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-line px-3.5 py-1.5 font-mono text-[9.5px] text-faint">
        <span>
          {filter
            ? `${records.length} of ${all.length} item${all.length === 1 ? "" : "s"}`
            : `${all.length} item${all.length === 1 ? "" : "s"}`}
        </span>
        <span>&middot;</span>
        <span>
          {authors.length} writer{authors.length === 1 ? "" : "s"}
        </span>
        <span>&middot;</span>
        {canWrite ? (
          <span className="[overflow-wrap:anywhere]">
            you can write here as {breakAtDots(`@${session?.handle ?? ""}`)}
          </span>
        ) : session ? (
          <span>read-only</span>
        ) : (
          <span>sign in to write</span>
        )}
      </div>
      {ctx.element}
    </OsWindowFrame>
  );
}
