"use client";

/**
 * Private bookmarks. Each is a computer.spaces.bookmark record in your home
 * space. The list shows every link, newest first, and the pane shows the
 * selected one with its title, tags and note.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  addBookmark,
  deleteBookmark,
  draftFollowing,
  draftOf,
  hostOf,
  isAtUri,
  normalizeUrl,
  parseTags,
  saveBookmark,
  sortBookmarks,
  tagsOf,
  type Bookmark,
  type Draft,
  useBookmarks,
} from "@/lib/spaces/bookmarks";
import { BOOKMARK_COLLECTION, homeSpaceUri } from "@/lib/spaces/home";
import { changedElsewhere, Refusal } from "@/lib/spaces/errors";
import { recordJson } from "@/lib/spaces/client";
import { savedOver, shownCopy, stillAhead, versionLabel, type LocalCopy } from "@/lib/spaces/local-copy";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { relativeTime } from "@/lib/spaces/tid";
import { closeWindowSaved, type OsWin } from "@/stores/windows";
import { useHeldDrafts, useHeldGuard } from "@/lib/hooks/use-held-drafts";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { LineField } from "./line-field";
import { BackIcon, BookmarkIcon, PlusIcon, SearchIcon } from "./icons";
import { useHomePrivacy } from "@/lib/hooks/use-home-privacy";
import { faviconSrc } from "@/lib/favicon";

const AUTOSAVE_MS = 600;

const dateOf = (iso: string): Date | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "5m ago" for recent times. After a month relativeTime returns a date. */
const ago = (d: Date): string =>
  Date.now() - d.getTime() < 30 * 86_400_000 ? `${relativeTime(d)} ago` : `on ${relativeTime(d)}`;

/** A label for the version of a bookmark, for comparing a saved copy with the list (local-copy.ts). */
const labelOf = (b: Bookmark) =>
  versionLabel(b.original?.cid, () => (b.original ? recordJson(b.original.value) : undefined));

/** List label: the title, or the host if there's no title. */
const nameOf = (b: Bookmark): string => b.title || hostOf(b.url);

/**
 * The site's /favicon.ico, fetched through the app's Worker (`faviconSrc`)
 * so the browser doesn't contact each bookmarked site. Sites without one,
 * and at:// links, get a letter tile.
 */
function Favicon({ url, size = 16 }: { url: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const at = isAtUri(url);
  const src = at ? null : faviconSrc(url);
  if (!src || failed) {
    const letter = at ? "@" : (hostOf(url)[0] ?? "?").toUpperCase();
    return (
      <span
        aria-hidden
        className="inline-flex shrink-0 items-center justify-center rounded-[3px] border border-line bg-panel font-mono text-[9px] text-mut"
        style={{ width: size, height: size }}
      >
        {letter}
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="shrink-0 rounded-[3px]"
      style={{ width: size, height: size }}
      onError={() => setFailed(true)}
    />
  );
}

export function BookmarksWindow({ win, front }: { win: OsWin; front: boolean }) {
  const ui = useUi();

  const { session, bookmarks: fetched, isLoading, error: loadError, ownRepoFailed, refresh } = useBookmarks();
  const canWrite = sessionCanWrite(session);
  const writeDid = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    writeDid.current = canWrite ? session?.did : undefined;
  }, [canWrite, session?.did]);
  const privacy = useHomePrivacy();
  const space = session ? homeSpaceUri(session.did) : null;

  // ---- local changes, shown until the refetch catches up ------------------
  /** Bookmarks added locally, until the space lists them. */
  const [added, setAdded] = useState<Record<string, Bookmark>>({});
  /** Last local write per bookmark, until the space catches up. */
  const [overlay, setOverlay] = useState<Record<string, LocalCopy<Bookmark>>>({});
  /** Keys deleted locally, until the space drops them. */
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const have = new Map(fetched.map((b) => [b.rkey, b] as const));
    setAdded((a) => {
      const keys = Object.keys(a).filter((k) => have.has(k));
      if (keys.length === 0) return a;
      const next = { ...a };
      for (const k of keys) delete next[k];
      return next;
    });
    setOverlay((o) => stillAhead(o, have, labelOf));
    setRemoved((r) => {
      const gone = [...r].filter((k) => !have.has(k));
      if (gone.length === 0) return r;
      const next = new Set(r);
      for (const k of gone) next.delete(k);
      return next;
    });
  }, [fetched]);

  const bookmarks = useMemo(() => {
    // Dedupe by key, since a host can list a record twice.
    const byRkey = new Map<string, Bookmark>();
    for (const b of fetched) if (!byRkey.has(b.rkey)) byRkey.set(b.rkey, b);
    for (const b of Object.values(added)) if (!byRkey.has(b.rkey)) byRkey.set(b.rkey, b);
    return sortBookmarks(
      [...byRkey.values()].filter((b) => !removed.has(b.rkey)).map((b) => shownCopy(b, overlay[b.rkey], labelOf)),
    );
  }, [fetched, added, overlay, removed]);
  const byKey = useMemo(() => new Map(bookmarks.map((b) => [b.rkey, b] as const)), [bookmarks]);
  /** Latest list for the close guard. */
  const byKeyRef = useRef(byKey);
  useLayoutEffect(() => {
    byKeyRef.current = byKey;
  }, [byKey]);
  const removedRef = useRef(removed);
  useLayoutEffect(() => {
    removedRef.current = removed;
  }, [removed]);

  // ---- the selected bookmark and its draft --------------------------------
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  useLayoutEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  /** On small screens, show either the list or the pane. */
  const [mobileView, setMobileView] = useState<"list" | "pane">("list");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState<"idle" | "saving" | "saved">("idle");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Last saved draft per bookmark, to skip saving unchanged drafts. */
  const lastSaved = useRef<Record<string, string>>({});
  /** A refetch must not change the version underneath a dirty draft. */
  const draftBase = useRef(new Map<string, Bookmark>());
  const queuedDraft = useRef(new Map<string, string>());
  /** The draft whose save was last refused as a conflict, per bookmark. */
  const refusedText = useRef<Record<string, string>>({});
  /** In-flight saves per bookmark. The record lags the draft until they finish. */
  const writing = useRef(new Map<string, number>());
  /** Bumped when a bookmark's last write finishes, to rerun the follow effect. */
  const [written, setWritten] = useState(0);
  /**
   * In-flight deletes. The bookmark stays on screen with its draft until
   * the delete finishes. Saves are held back meanwhile so a queued edit
   * can't recreate it. If the delete fails, the bookmark is still there.
   */
  const deletingRef = useRef(new Set<string>());
  /** One write at a time per bookmark, so a save and delete can't race. */
  const chain = useRef<Record<string, Promise<unknown>>>({});
  const queue = useCallback(<T,>(rkey: string, run: () => Promise<T>): Promise<T> => {
    const next = (chain.current[rkey] ?? Promise.resolve()).catch(() => {}).then(run);
    chain.current[rkey] = next;
    return next;
  }, []);

  const live = selected ? (byKey.get(selected) ?? null) : null;
  // If my repo can't be read, the list won't have the selected bookmark.
  // Keep showing the last copy, read-only, instead of a blank pane.
  const lastSeen = useRef<Bookmark | null>(null);
  useLayoutEffect(() => {
    if (live) lastSeen.current = live;
  }, [live]);
  const held = useHeldDrafts<Draft>("bookmarks", session?.did);
  const unreadable = ownRepoFailed || loadError != null;
  const current = live ?? (selected && held.has(selected) ? draftBase.current.get(selected) : null) ??
    (unreadable && lastSeen.current?.rkey === selected ? lastSeen.current : null);
  const stale = !live && unreadable;
  /** The record's draft, which the typing is based on. */
  const overJson = current ? JSON.stringify(draftOf(current)) : "";
  useEffect(() => {
    if (!canWrite || !current || !draft) return;
    held.typed(
      current.rkey,
      draft,
      JSON.stringify(draft) === lastSaved.current[current.rkey],
      writing.current.has(current.rkey),
      undefined,
      draftOf(draftBase.current.get(current.rkey) ?? current),
    );
    // Rerun after a save, since the typing is then based on the saved version.
  }, [canWrite, current?.rkey, draft, held, overJson]);

  /** Saves a bookmark's draft. Returns true if it's saved or already was. */
  const save = useCallback(
    async (b: Bookmark, value: Draft): Promise<boolean> => {
      if (!session || !canWrite) return false;
      const key = b.rkey;
      if (removedRef.current.has(key) || deletingRef.current.has(key)) return false;
      const claim = JSON.stringify(value);
      if (queuedDraft.current.get(key) === claim) {
        return chain.current[key].then(Boolean, () => false);
      }
      // A draft typed back to the saved text while its save failed is still
      // held. Saving it settles whichever text the host ended up with.
      if (!queuedDraft.current.has(key) && lastSaved.current[key] === claim && !held.has(key)) return true;
      queuedDraft.current.set(key, claim);
      writing.current.set(key, (writing.current.get(key) ?? 0) + 1);
      setSaving("saving");
      try {
        const written = await queue(key, async () => {
          if (removedRef.current.has(key) || deletingRef.current.has(key) || !held.has(key)) return false;
          const base = draftBase.current.get(key) ?? b;
          if (held.base(key) !== JSON.stringify(draftOf(base))) {
            throw changedElsewhere("bookmark");
          }
          const { saved: out, over: replaced } = await saveBookmark(session.did, base, value, () => writeDid.current === session.did && held.has(key));
          draftBase.current.set(key, out);
          lastSaved.current[key] = claim;
          held.landed(key, value, (writing.current.get(key) ?? 0) > 1, JSON.stringify(draftOf(out)));
          setOverlay((o) => ({ ...o, [key]: savedOver(out, base, o[key], labelOf, replaced) }));
          return true;
        });
        if (written) {
          refresh();
          if (selectedRef.current === key) setError(null);
        }
        if (selectedRef.current === key) setSaving(written ? "saved" : "idle");
        return written;
      } catch (e) {
        if (selectedRef.current === key) {
          setSaving("idle");
          setError(failure("Couldn't save this bookmark.", e));
        }
        if (e instanceof Refusal && (e.error === "RecordChanged" || e.error === "RecordDeleted")) {
          // Show the host's version, not this window's copy of an older one.
          setOverlay((o) => {
            if (!(key in o)) return o;
            const rest = { ...o };
            delete rest[key];
            return rest;
          });
          if (refusedText.current[key] !== claim) {
            refusedText.current[key] = claim;
            refresh();
          }
        }
        return false;
      } finally {
        const left = (writing.current.get(key) ?? 1) - 1;
        if (left > 0) writing.current.set(key, left);
        else {
          writing.current.delete(key);
          queuedDraft.current.delete(key);
          setWritten((n) => n + 1);
        }
      }
    },
    [session, canWrite, queue, refresh, held],
  );

  // An untouched pane follows its record through refetches and edits from
  // other devices. A draft with typing in it is kept.
  useEffect(() => {
    if (!draft || !current || stale) return;
    if (writing.current.has(current.rkey)) return;
    if (JSON.stringify(draft) !== lastSaved.current[current.rkey]) return;
    draftBase.current.set(current.rkey, current);
    const fresh = draftFollowing(draft, lastSaved.current[current.rkey], current);
    if (!fresh) return;
    lastSaved.current[current.rkey] = JSON.stringify(fresh);
    setDraft(fresh);
  }, [current, draft, stale, written]);

  // Autosave shortly after typing stops.
  useEffect(() => {
    if (!canWrite || !draft || !current || stale) return;
    if ((queuedDraft.current.get(current.rkey) ?? lastSaved.current[current.rkey]) === JSON.stringify(draft)) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void save(current, draft), AUTOSAVE_MS);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [canWrite, draft, current, save, stale]);

  // Show "saved" briefly.
  useEffect(() => {
    if (saving !== "saved") return;
    const t = setTimeout(() => setSaving("idle"), 1_600);
    return () => clearTimeout(t);
  }, [saving]);

  /** Blurring the fields saves anything pending right away. */
  const flush = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    // Don't write from a stale display copy.
    if (!canWrite || !draft || !current || stale) return;
    void save(current, draft);
  }, [canWrite, draft, current, save, stale]);

  useEffect(() => {
    window.addEventListener("blur", flush);
    return () => window.removeEventListener("blur", flush);
  }, [flush]);

  /**
   * Saves every held draft, including the open one. Returns true when none
   * are left. A draft can outlive the list entry it was typed against.
   */
  const writeHeld = async (): Promise<boolean> => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    for (const [rkey, value] of held.entries()) {
      const b = draftBase.current.get(rkey) ?? byKeyRef.current.get(rkey);
      if (!canWrite || !b) {
        held.shelve(rkey);
        continue;
      }
      if (unreadable && !byKeyRef.current.has(rkey)) return false;
      // This may join a save that was already failing, so try once more.
      if (!(await save(b, value)) && held.has(rkey)) await save(b, value);
    }
    return held.entries().length === 0;
  };
  useHeldGuard(win.id, async () => {
    if (await writeHeld()) return true;
    // Open the first one that failed, with its error.
    const key = held.entries()[0]?.[0];
    if (!key) return true;
    const b = byKeyRef.current.get(key) ?? draftBase.current.get(key);
    if (b) openBookmark(b);
    return false;
  });

  // Closing an in-app window doesn't fire blur, so also save on unmount,
  // since a forced close skips the guard. Uses a layout effect so the ref
  // stays in sync with the committed render.
  const writeHeldRef = useRef(writeHeld);
  useLayoutEffect(() => {
    writeHeldRef.current = writeHeld;
  });
  useEffect(() => () => void writeHeldRef.current(), []);

  const openBookmark = (b: Bookmark, flip = true) => {
    // Already open. Keep the current draft, which is newer than the record.
    if (b.rkey === selected) {
      if (flip) setMobileView("pane");
      return;
    }
    flush();
    const kept = held.has(b.rkey);
    const saved = draftOf(b);
    const restored = canWrite ? held.kept(b.rkey, saved, { keepOnConflict: true }) : undefined;
    // Older stashes can lack a base. Keep their text for copying.
    if (restored && !kept && held.base(b.rkey) === undefined) held.hold(b.rkey, restored, "");
    const opened = restored ?? saved;
    if (!kept || !draftBase.current.has(b.rkey)) draftBase.current.set(b.rkey, b);
    // A held draft stays marked unsaved, so autosave writes it.
    if (!kept) lastSaved.current[b.rkey] = JSON.stringify(saved);
    setSelected(b.rkey);
    setDraft(opened);
    setSaving("idle");
    setConfirmDelete(false);
    setError(null);
    if (flip) setMobileView("pane");
  };

  /**
   * Discards the held draft and reverts to the saved bookmark. The button
   * doesn't take focus, or the field's blur would save what this discards.
   */
  const discardDraft = () => {
    if (!current || writing.current.has(current.rkey)) return;
    const original = draftOf(current);
    held.drop(current.rkey);
    draftBase.current.set(current.rkey, current);
    lastSaved.current[current.rkey] = JSON.stringify(original);
    setDraft(original);
    setError(null);
    if (!live) {
      setSelected(null);
      setMobileView("list");
    }
    refresh();
  };

  // When opened from a folder with a bookmark selected, select it once the
  // list has it. Reruns on each new selection.
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!win.rkey) {
      followed.current = null;
      return;
    }
    if (followed.current === win.rkey) return;
    const hit = byKey.get(win.rkey);
    if (!hit) return;
    followed.current = win.rkey;
    openBookmark(hit);
    // openBookmark changes every render, so it's left out of the deps.
  }, [win.rkey, byKey]);

  // If the bookmark leaves the list (deleted elsewhere), close the pane.
  // Skip this when the list is empty because my repo couldn't be read.
  useEffect(() => {
    if (!selected || isLoading || unreadable || byKey.has(selected) || held.has(selected)) return;
    setSelected(null);
    setDraft(null);
    setMobileView("list");
  }, [selected, byKey, isLoading, unreadable, held]);

  // ---- the add line ---------------------------------------------------------
  const [link, setLink] = useState("");
  const [adding, setAdding] = useState(false);
  /** Errors from the add line, under the input. */
  const [lineError, setLineError] = useState<Failure | null>(null);
  const addRef = useRef<HTMLTextAreaElement>(null);

  // The syncer may have missed updates while the tab was hidden, so refetch
  // when it's visible again.
  useEffect(() => {
    const onWake = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [refresh]);

  const doAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !canWrite || adding) return;
    if (!link.trim()) return;
    const url = normalizeUrl(link);
    if (!url) {
      setLineError({ text: "Not a link." });
      return;
    }
    setAdding(true);
    setLineError(null);
    try {
      const b = await addBookmark(session.did, { url });
      setAdded((a) => ({ ...a, [b.rkey]: b }));
      setLink("");
      setQuery("");
      setTag(null);
      openBookmark(b, false);
      refresh();
    } catch (err) {
      setLineError(failure("Couldn't add this link.", err));
      refresh();
    } finally {
      setAdding(false);
    }
  };

  // ---- search and tags ------------------------------------------------------
  // The whole home space is already loaded, so search filters locally over
  // link, title, note and tags.
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState<string | null>(null);
  const term = query.trim().toLowerCase();
  const tags = useMemo(() => tagsOf(bookmarks), [bookmarks]);
  const listed = useMemo(
    () =>
      bookmarks.filter((b) => {
        if (tag && !b.tags.includes(tag)) return false;
        if (!term) return true;
        return (
          b.url.toLowerCase().includes(term) ||
          (b.title ?? "").toLowerCase().includes(term) ||
          (b.note ?? "").toLowerCase().includes(term) ||
          b.tags.some((t) => t.includes(term))
        );
      }),
    [bookmarks, tag, term],
  );

  // Clear the tag filter if no bookmark has that tag anymore.
  useEffect(() => {
    if (tag && !tags.some((t) => t.name === tag)) setTag(null);
  }, [tag, tags]);

  // ---- deleting -------------------------------------------------------------
  const removeCurrent = async () => {
    if (!session || !canWrite || !current || stale) return;
    const rkey = current.rkey;
    setDeleting(true);
    setError(null);
    try {
      // Claim it first so a queued save can't recreate it.
      if (saveTimer.current) clearTimeout(saveTimer.current);
      deletingRef.current.add(rkey);
      try {
        await queue(rkey, () => deleteBookmark(session.did, rkey));
      } catch (e) {
        deletingRef.current.delete(rkey);
        throw e;
      }
      held.drop(rkey);
      // Keep the claim so nothing queued can recreate it.
      setRemoved((r) => new Set(r).add(rkey));
      setAdded((a) => {
        if (!(rkey in a)) return a;
        const next = { ...a };
        delete next[rkey];
        return next;
      });
      setOverlay((o) => {
        if (!(rkey in o)) return o;
        const next = { ...o };
        delete next[rkey];
        return next;
      });
      // If another bookmark was opened during the delete, leave it open.
      if (selectedRef.current === rkey) {
        setSelected(null);
        setDraft(null);
        setMobileView("list");
      }
      setConfirmDelete(false);
      refresh();
    } catch (e) {
      // Still on screen and editable. If the delete went through but the
      // response was lost, the refresh removes it.
      refresh();
      setError(failure("Couldn't delete this bookmark.", e));
    } finally {
      setDeleting(false);
    }
  };

  /** True when the list was read in full. */
  const counted = !isLoading && loadError == null && !ownRepoFailed;

  const addedAt = current ? dateOf(current.createdAt) : null;
  const editedAt = current?.updatedAt ? dateOf(current.updatedAt) : null;
  const currentIsAt = current ? isAtUri(current.url) : false;

  const title = (
    <>
      <span className="text-[12.5px] font-semibold text-ink">Bookmarks</span>
      <div className="flex-1" />
      {saving !== "idle" && (
        <span className="font-mono text-[9.5px] text-faint">
          {saving === "saving" ? "saving" : "saved"}
        </span>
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
      label="Bookmarks"
      title={title}
      level="app"
      icon={<BookmarkIcon size={13} />}
      uri={
        current && space && session
          ? {
              value: `${space}/${session.did}/${BOOKMARK_COLLECTION}/${current.rkey}`,
              href: atprotoAtUrl(`${space}/${session.did}/${BOOKMARK_COLLECTION}/${current.rkey}`),
            }
          : undefined
      }
      onClose={() => void closeWindowSaved(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to see your bookmarks.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <>
          <div className="flex min-h-0 flex-1">
            {/* List */}
            <div
              className={`w-full flex-col border-r border-line @lg:w-[240px] @lg:shrink-0 ${
                mobileView === "pane" && current ? "hidden @lg:flex" : "flex"
              }`}
            >
              {canWrite && <form
                onSubmit={doAdd}
                className="flex shrink-0 flex-col gap-1.5 border-b border-line px-3 py-2.5"
              >
                <div className="flex items-start gap-2.5">
                  {/* One line tall, so the icon stays on the first line of a long link. */}
                  <span className="flex h-[18px] shrink-0 items-center">
                    <PlusIcon size={11} className="text-faint" />
                  </span>
                  <LineField
                    value={link}
                    onValue={setLink}
                    onKeyDown={(e) => e.key === "Escape" && setLineError(null)}
                    aria-label="Add a bookmark"
                    placeholder="paste a link"
                    spellCheck={false}
                    autoComplete="off"
                    ref={addRef}
                    readOnly={adding}
                    className="os-line-bare w-full text-[12px]"
                    /* Max four lines, then scroll, so a long link doesn't push
                       the tags, list or error out of the window. */
                    boxClassName="min-w-0 flex-1 max-h-[72px] overflow-y-auto"
                  />
                </div>
                {lineError && <ErrorLine text={lineError.text} detail={lineError.detail} />}
              </form>}

              <div className="flex h-[34px] shrink-0 items-center gap-2 border-b border-line px-3">
                <SearchIcon size={11} className="shrink-0 text-faint" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && query) {
                      e.stopPropagation();
                      setQuery("");
                    }
                  }}
                  placeholder="search bookmarks"
                  spellCheck={false}
                  aria-label="Search bookmarks"
                  className="os-line-bare w-full text-[11px]"
                />
              </div>

              {tags.length > 0 && (
                /* Separate scroll area so many tags don't squeeze the list. */
                <div
                  role="group"
                  aria-label="Tags"
                  className="flex max-h-32 shrink-0 flex-wrap gap-1.5 overflow-y-auto border-b border-line px-3 py-2"
                >
                  <button
                    type="button"
                    aria-pressed={tag === null}
                    className={`os-chip ${tag === null ? "on" : ""}`}
                    onClick={() => setTag(null)}
                  >
                    all
                  </button>
                  {tags.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      aria-pressed={tag === t.name}
                      title={`${t.count} ${t.count === 1 ? "bookmark" : "bookmarks"}`}
                      className={`os-chip max-w-full whitespace-normal normal-case [overflow-wrap:anywhere] ${
                        tag === t.name ? "on" : ""
                      }`}
                      onClick={() => setTag(tag === t.name ? null : t.name)}
                    >
                      {t.name}
                    </button>
                  ))}
                </div>
              )}

              <div
                tabIndex={0}
                aria-label="Bookmark list"
                className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-1 focus-visible:ring-accent"
              >
                {isLoading &&
                  [0, 1, 2].map((i) => (
                    <div key={i} className="mx-3 my-3 h-3 animate-pulse rounded bg-panel" />
                  ))}
                {!isLoading && loadError != null && (
                  <ErrorLine
                    {...failure("Couldn't load your bookmarks.", loadError)}
                    onRetry={refresh}
                    className="px-3 py-2"
                  />
                )}
                {/* If my repo failed to load, an empty list means a failed read, not no bookmarks. */}
                {!isLoading && loadError == null && ownRepoFailed && (
                  <ErrorLine text="Couldn't load your bookmarks." onRetry={refresh} className="px-3 py-2" />
                )}
                {!isLoading && loadError == null && !ownRepoFailed && bookmarks.length === 0 && (
                  <p className="px-3 py-3 font-mono text-[10.5px] text-faint">No bookmarks.</p>
                )}
                {!isLoading && bookmarks.length > 0 && listed.length === 0 && (
                  <p className="px-3 py-3 font-mono text-[10.5px] text-faint [overflow-wrap:anywhere]">
                    {term ? "No matching bookmarks." : `No bookmarks tagged ${tag}.`}
                  </p>
                )}
                {!isLoading &&
                  listed.map((b) => {
                    const at = dateOf(b.createdAt);
                    return (
                      <button
                        key={b.rkey}
                        type="button"
                        onClick={() => openBookmark(b)}
                        className={`flex w-full flex-col gap-0.5 border-b border-l-2 border-line/60 px-3 py-2 text-left ${
                          selected === b.rkey
                            ? "border-l-accent bg-accent-soft"
                            : "border-l-transparent hover:bg-hover"
                        }`}
                      >
                        <span className="flex items-baseline gap-2">
                          {/* Keep the icon on the first line when the name wraps. */}
                          <span className="mt-0.5 flex shrink-0 self-start">
                            <Favicon url={b.url} size={14} />
                          </span>
                          <span className="min-w-0 flex-1 text-[12.5px] text-ink [overflow-wrap:anywhere]">
                            {nameOf(b)}
                          </span>
                          {at && (
                            <span
                              className="shrink-0 font-mono text-[9.5px] text-faint"
                              title={at.toLocaleString()}
                            >
                              {relativeTime(at)}
                            </span>
                          )}
                        </span>
                        {/* Untitled, so the name above is already the host. */}
                        {hostOf(b.url) !== nameOf(b) && (
                          <span className="identifier text-[10px] text-mut">{hostOf(b.url)}</span>
                        )}
                        {b.tags.length > 0 && (
                          <span className="font-mono text-[9.5px] text-faint [overflow-wrap:anywhere]">
                            {b.tags.join(" ")}
                          </span>
                        )}
                      </button>
                    );
                  })}
              </div>
            </div>

            {/* Selected bookmark */}
            <div
              className={`min-w-0 flex-1 flex-col ${
                mobileView === "list" || !current ? "hidden @lg:flex" : "flex"
              }`}
            >
              {!current || !draft ? (
                <div className="flex flex-1 items-center justify-center p-6 text-center">
                  {bookmarks.length > 0 && (
                    <p className="font-mono text-[10.5px] text-faint">Pick a bookmark.</p>
                  )}
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-faint @lg:hidden"
                    onClick={() => {
                      flush();
                      setMobileView("list");
                    }}
                  >
                    <BackIcon size={12} /> bookmarks
                  </button>

                  {/* Long titles wrap. The padding centers a one-line title in the row. */}
                  <div className="flex min-h-[42px] shrink-0 items-start gap-2.5 border-b border-line px-5 py-[11px]">
                    {/* One line tall, so the icon stays on the title's first line. */}
                    <span className="flex h-[19.5px] shrink-0 items-center">
                      <Favicon key={current.url} url={current.url} size={18} />
                    </span>
                    <LineField
                      value={draft.title}
                      readOnly={!canWrite || stale}
                      onValue={(v) => setDraft({ ...draft, title: v })}
                      onBlur={flush}
                      onKeyDown={(e) => e.key === "Escape" && setError(null)}
                      placeholder="title"
                      aria-label="Title"
                      maxLength={300}
                      spellCheck={false}
                      className="os-line-bare w-full text-[13px] font-semibold"
                      boxClassName="min-w-0 flex-1"
                    />
                  </div>

                  <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
                    <div className="flex flex-col gap-1.5">
                      <span className="font-mono text-[10px] uppercase tracking-wider text-mut">link</span>
                      <div className="flex items-baseline gap-3">
                        <span className="min-w-0 flex-1 break-all font-mono text-[11px] text-ink-2">
                          {current.url}
                        </span>
                        {currentIsAt ? (
                          <button
                            type="button"
                            className="os-link shrink-0 cursor-pointer font-mono text-[10.5px]"
                            onClick={() => {
                              if (!ui.browseLink(current.url, true)) window.open(atprotoAtUrl(current.url), "_blank", "noopener,noreferrer");
                            }}
                          >
                            open
                          </button>
                        ) : (
                          <a
                            href={current.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="os-link shrink-0 font-mono text-[10.5px]"
                          >
                            open
                          </a>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <span className="font-mono text-[10px] uppercase tracking-wider text-mut">tags</span>
                      <LineField
                        value={draft.tags}
                        readOnly={!canWrite || stale}
                        onValue={(v) => setDraft({ ...draft, tags: v })}
                        onBlur={() => {
                          // Normalize the tags, then save.
                          if (!canWrite || stale) return;
                          const tidy = parseTags(draft.tags).join(", ");
                          if (tidy !== draft.tags) setDraft({ ...draft, tags: tidy });
                          flush();
                        }}
                        onKeyDown={(e) => e.key === "Escape" && setError(null)}
                        placeholder="reading, atproto"
                        aria-label="Tags"
                        spellCheck={false}
                        autoComplete="off"
                        className="os-line-input w-full"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <span className="font-mono text-[10px] uppercase tracking-wider text-mut">note</span>
                      <textarea
                        value={draft.note}
                        readOnly={!canWrite || stale}
                        onChange={(e) => setDraft({ ...draft, note: e.target.value })}
                        onBlur={flush}
                        onKeyDown={(e) => e.key === "Escape" && setError(null)}
                        aria-label="Note"
                        maxLength={2000}
                        rows={4}
                        className="os-line-input w-full resize-none leading-relaxed"
                      />
                    </div>
                    <div className="flex flex-col gap-0.5 font-mono text-[10px] text-faint">
                      <span title={addedAt?.toLocaleString()}>
                        added {addedAt ? ago(addedAt) : "at an unknown time"}
                      </span>
                      {editedAt && <span title={editedAt.toLocaleString()}>edited {ago(editedAt)}</span>}
                    </div>
                    {/* Next to the list, the list already shows the error. */}
                    {(stale || !canWrite) && (
                      <p className="font-mono text-[10.5px] text-amber">
                        {stale && <span className="@lg:hidden">Couldn&apos;t load your bookmarks. </span>}
                        Read-only.
                      </p>
                    )}
                    {error && <ErrorLine text={error.text} detail={error.detail} onRetry={canWrite && !stale && held.has(current.rkey) ? flush : undefined} />}
                    {error && held.has(current.rkey) && (
                      <button type="button" className="os-btn-quiet self-start" onMouseDown={(e) => e.preventDefault()} onClick={discardDraft}>
                        discard changes
                      </button>
                    )}
                  </div>

                  <div className="flex min-h-[34px] shrink-0 flex-wrap items-center gap-2 border-t border-line px-5 py-2 font-mono text-[10px]">
                    <span className="flex-1" />
                    {canWrite && !stale && (confirmDelete ? (
                      <>
                        <span className="text-red">delete this bookmark?</span>
                        <button
                          type="button"
                          className="os-btn-danger !py-1"
                          disabled={deleting}
                          onClick={removeCurrent}
                        >
                          yes
                        </button>
                        <button
                          type="button"
                          className="os-btn-quiet !py-1"
                          onClick={() => setConfirmDelete(false)}
                        >
                          no
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="cursor-pointer text-faint underline decoration-transparent underline-offset-2 hover:text-red hover:decoration-current"
                        onClick={() => setConfirmDelete(true)}
                      >
                        delete this bookmark
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Status bar */}
          <div className="flex shrink-0 items-center gap-2 border-t border-line px-3.5 py-1.5 font-mono text-[10px] text-faint">
            {/* Only show a count after a successful read. */}
            {counted && (
              <span>
                {bookmarks.length} {bookmarks.length === 1 ? "bookmark" : "bookmarks"}
              </span>
            )}
            {counted && privacy && <span>&middot;</span>}
            {privacy && <span>{privacy.label}</span>}
          </div>
        </>
      )}
    </OsWindowFrame>
  );
}
