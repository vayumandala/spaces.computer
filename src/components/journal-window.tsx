"use client";

/**
 * Private journal with one entry per day. Entries are computer.spaces.journal
 * records in your home space, keyed by day. Typing on an empty day creates
 * its entry. Clearing a day's text deletes the entry.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  dateLabel,
  dayLabel,
  clearEntry,
  deleteEntry,
  firstLine,
  fullDate,
  matchLine,
  mergeTexts,
  monthGrid,
  monthLabel,
  monthOf,
  saveEntry,
  shiftMonth,
  streak,
  useJournal,
  type Entry,
} from "@/lib/spaces/journal";
import { isDay, isoDay } from "@/lib/spaces/tasks";
import { homeSpaceUri, JOURNAL_COLLECTION } from "@/lib/spaces/home";
import { relativeTime } from "@/lib/spaces/tid";
import { closeWindowSaved, type OsWin } from "@/stores/windows";
import { Refusal } from "@/lib/spaces/errors";
import { useHeldDrafts, useHeldGuard } from "@/lib/hooks/use-held-drafts";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { sessionCanWrite } from "@/lib/spaces/scopes";
import { BackIcon, JournalIcon, SearchIcon } from "./icons";
import { useHomePrivacy } from "@/lib/hooks/use-home-privacy";

const AUTOSAVE_MS = 600;

const dateOf = (iso: string): Date | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "5m ago" for the last month. Older times are shown as a date. */
const ago = (d: Date): string =>
  Date.now() - d.getTime() < 30 * 86_400_000 ? `${relativeTime(d)} ago` : `on ${relativeTime(d)}`;

/** True once the fetched entry is at least as new as our local write. */
const caughtUp = (fetched: Entry, local: Entry): boolean =>
  (fetched.updatedAt ?? fetched.createdAt) >= (local.updatedAt ?? local.createdAt);

/** Names the entry in an error. Uses the date if another day is now open. */
const whichEntry = (day: string, open: string): string =>
  day === open ? "this entry" : `the entry for ${fullDate(day)}`;

export function JournalWindow({ win, front }: { win: OsWin; front: boolean }) {
  const ui = useUi();

  const { session, entries: fetched, isLoading, error: loadError, refresh } = useJournal();
  const canWrite = sessionCanWrite(session);
  const privacy = useHomePrivacy();
  const space = session ? homeSpaceUri(session.did) : null;

  // Today's date, checked each minute so the top row updates at midnight.
  const [todayKey, setTodayKey] = useState(() => isoDay(new Date()));
  useEffect(() => {
    const t = setInterval(() => setTodayKey(isoDay(new Date())), 60_000);
    return () => clearInterval(t);
  }, []);
  const today = useMemo(() => {
    const [y, m, d] = todayKey.split("-").map(Number);
    return new Date(y, m - 1, d);
  }, [todayKey]);

  // ---- local changes, shown until the refetch catches up --------------------
  /** Entries written here, until the fetched copy catches up. */
  const [overlay, setOverlay] = useState<Record<string, Entry>>({});
  /** Days deleted here, until the fetch no longer returns them. */
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const have = new Map(fetched.map((e) => [e.day, e] as const));
    setOverlay((o) => {
      const keys = Object.keys(o).filter((k) => {
        const e = have.get(k);
        return e && caughtUp(e, o[k]);
      });
      if (keys.length === 0) return o;
      const next = { ...o };
      for (const k of keys) delete next[k];
      return next;
    });
    setRemoved((r) => {
      const gone = [...r].filter((k) => !have.has(k));
      if (gone.length === 0) return r;
      const next = new Set(r);
      for (const k of gone) next.delete(k);
      return next;
    });
  }, [fetched]);

  const entries = useMemo(() => {
    const seen = new Set(fetched.map((e) => e.day));
    const all = [...Object.values(overlay).filter((e) => !seen.has(e.day)), ...fetched];
    return all
      .filter((e) => !removed.has(e.day))
      .map((e) => overlay[e.day] ?? e)
      .sort((a, b) => b.day.localeCompare(a.day));
  }, [fetched, overlay, removed]);
  const byDay = useMemo(() => new Map(entries.map((e) => [e.day, e] as const)), [entries]);
  /** Ref so an in-flight write reads the latest entries, not a stale closure. */
  const byDayRef = useRef(byDay);
  useLayoutEffect(() => {
    byDayRef.current = byDay;
  }, [byDay]);

  const days = streak(entries, today);

  // ---- the selected day and its text --------------------------------------
  const [selected, setSelected] = useState(todayKey);
  /** The month shown in the calendar. Follows the selected day. */
  const [month, setMonth] = useState(() => monthOf(todayKey));
  const grid = useMemo(() => monthGrid(month), [month]);
  /** Ref for writes that finish after the selected day changed. */
  const selectedRef = useRef(selected);
  useLayoutEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  /** On small screens, show either the list or the pane. */
  const [mobileView, setMobileView] = useState<"list" | "pane">("list");
  const [draft, setDraft] = useState("");
  /** Latest committed draft, for code that runs after an await. */
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const [saving, setSaving] = useState<"idle" | "saving" | "saved">("idle");
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The day whose delete is in flight, if any. */
  const [deleting, setDeleting] = useState<string | null>(null);
  /** The last failed write, with the host's error message. */
  const [error, setError] = useState<Failure | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Last saved text per day, so an unchanged draft isn't saved again.
   * Today starts as blank so opening it without typing writes nothing.
   */
  const lastSaved = useRef<Record<string, string>>({ [todayKey]: "" });
  /**
   * Per day, the text the last save sent, or the text loaded from the host.
   * Saves merge against this base.
   */
  // Today starts blank, so an entry for today that arrives from another
  // device after typing starts gets merged instead of used as the base.
  const sent = useRef<Record<string, string>>({ [todayKey]: "" });
  /** The entry the draft opened, even if a refetch removes it while typing. */
  const openedEntry = useRef<Record<string, Entry | undefined>>({});
  const deletedDrafts = useRef(new Set<string>());
  const forgetEntry = useCallback((day: string) => {
    delete openedEntry.current[day];
    const remaining = new Map(byDayRef.current);
    remaining.delete(day);
    byDayRef.current = remaining;
    setRemoved((r) => new Set(r).add(day));
    setOverlay((o) => {
      if (!(day in o)) return o;
      const rest = { ...o };
      delete rest[day];
      return rest;
    });
  }, []);
  /** Newest requested text per day. A queued save writes this, not its argument. */
  const latest = useRef<Record<string, string>>({});
  /** Count of in-flight saves per day. */
  const writing = useRef(new Map<string, number>());
  /** Days with a queued or in-flight delete. Saves for these days are skipped. */
  const deletingRef = useRef(new Set<string>());
  /** Runs one write at a time per day so saves and deletes can't race. */
  const chain = useRef<Record<string, Promise<void>>>({});
  const queue = useCallback((day: string, run: () => Promise<void>) => {
    const next = (chain.current[day] ?? Promise.resolve()).catch(() => {}).then(run);
    chain.current[day] = next;
    return next;
  }, []);

  const current = byDay.get(selected) ?? null;
  const isToday = selected === todayKey;
  /** Typing per day, held until a save of it lands (held-drafts.ts). */
  const held = useHeldDrafts<string>("journal", session?.did, true);
  useEffect(() => {
    if (!canWrite) return;
    // Store the draft with its base text, which its save merges against.
    const base = sent.current[selected] ?? byDayRef.current.get(selected)?.text ?? "";
    held.typed(selected, draft, draft === (lastSaved.current[selected] ?? ""), writing.current.has(selected), base);
  }, [selected, draft, held, canWrite]);

  /**
   * Saves a day's text. Empty text deletes an existing entry and writes
   * nothing for a day without one. Returns true once written, or if there
   * was nothing to write.
   */
  const save = useCallback(
    async (day: string, asked: string, restore = false): Promise<boolean> => {
      if (!session || !canWrite) return false;
      if (deletingRef.current.has(day)) return false;
      const text = asked;
      latest.current[day] = text;
      // Set before the write finishes so an edit made meanwhile compares
      // against this text and gets saved next, instead of looking saved.
      const before = lastSaved.current[day];
      lastSaved.current[day] = text;
      setSaving("saving");
      let ok = false;
      writing.current.set(day, (writing.current.get(day) ?? 0) + 1);
      try {
      await queue(day, async () => {
        // A delete was queued while this waited, so skip the write.
        if (deletingRef.current.has(day)) {
          setSaving("idle");
          return;
        }
        try {
          const text = latest.current[day];
          const existing = restore ? undefined : byDayRef.current.get(day) ?? openedEntry.current[day];
          const base = restore ? "" : sent.current[day] ?? existing?.text ?? "";
          // An earlier queued save already sent this text.
          if (text === sent.current[day] && !!existing) {
            held.landed(day, text, (writing.current.get(day) ?? 0) > 1);
            ok = true;
            setSaving("saved");
            return;
          }
          if (!text.trim()) {
            // Cleared here. Text added on another device since is kept.
            const left = existing || base.trim() ? await clearEntry(session.did, day, base) : null;
            deletedDrafts.current.delete(day);
            openedEntry.current[day] = left ?? undefined;
            if (left) {
              held.landed(day, text, (writing.current.get(day) ?? 0) > 1);
              byDayRef.current = new Map(byDayRef.current).set(day, left);
              setOverlay((o) => ({ ...o, [day]: left }));
              // Show the kept text only if nothing was typed since. Otherwise
              // the new typing keeps the cleared page as its base and its
              // save merges with the kept text.
              if (selectedRef.current === day && draftRef.current === text) {
                sent.current[day] = left.text;
                lastSaved.current[day] = left.text;
                setDraft(left.text);
              } else {
                sent.current[day] = text;
                // Rebase the held draft and its stash onto the cleared page.
                held.rebase(day, text);
              }
              ok = true;
              setSaving("saved");
              setError(null);
              refresh();
              return;
            }
            if (existing) {
              forgetEntry(day);
              refresh();
            }
            lastSaved.current[day] = text;
            sent.current[day] = text;
            held.landed(day, text, (writing.current.get(day) ?? 0) > 1);
            ok = true;
            setSaving(existing ? "saved" : "idle");
            setError(null);
            return;
          }
          const written = await saveEntry(session.did, day, text, existing, base);
          openedEntry.current[day] = written;
          deletedDrafts.current.delete(day);
          sent.current[day] = text;
          held.landed(day, text, (writing.current.get(day) ?? 0) > 1);
          ok = true;
          // Update the ref now. The next queued save runs before React
          // re-renders and must see this write.
          byDayRef.current = new Map(byDayRef.current).set(day, written);
          setOverlay((o) => ({ ...o, [day]: written }));
          // The host had text this window hadn't seen, and the record now
          // has both. Show it if nothing was typed since. Otherwise the next
          // save merges again.
          if (written.text !== text && selectedRef.current === day && draftRef.current === text) {
            sent.current[day] = written.text;
            lastSaved.current[day] = written.text;
            setDraft(written.text);
          }
          // Rebase any draft typed since onto the saved record.
          held.rebase(day, sent.current[day]);
          setRemoved((r) => {
            if (!r.has(day)) return r;
            const next = new Set(r);
            next.delete(day);
            return next;
          });
          setSaving("saved");
          setError(null);
          refresh();
        } catch (e) {
          if (e instanceof Refusal && e.error === "EntryDeleted") {
            deletedDrafts.current.add(day);
            refresh();
          }
          // Write failed, so restore the previous lastSaved.
          if (lastSaved.current[day] === text) lastSaved.current[day] = before;
          setSaving("idle");
          setError(failure(`Couldn't save ${whichEntry(day, selectedRef.current)}.`, e));
        }
      });
      } finally {
        const left = (writing.current.get(day) ?? 1) - 1;
        if (left > 0) writing.current.set(day, left);
        else writing.current.delete(day);
      }
      return ok;
    },
    [session, canWrite, queue, refresh, held, forgetEntry],
  );

  // Autosave shortly after typing stops.
  useEffect(() => {
    if (lastSaved.current[selected] === draft) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void save(selected, draft), AUTOSAVE_MS);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [draft, selected, save]);

  // Clear the "saved" status after a moment.
  useEffect(() => {
    if (saving !== "saved") return;
    const t = setTimeout(() => setSaving("idle"), 1_600);
    return () => clearTimeout(t);
  }, [saving]);

  /** Saves any pending text right away, for when the user leaves a day. */
  const flush = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (lastSaved.current[selected] === draft) return;
    void save(selected, draft);
  }, [draft, selected, save]);

  useEffect(() => {
    window.addEventListener("blur", flush);
    return () => window.removeEventListener("blur", flush);
  }, [flush]);

  /** Saves every held day, including the open one. True when none are left. */
  const writeHeld = async (): Promise<boolean> => {
    if (!canWrite) return true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    for (const [day, text] of held.entries()) {
      // Save again even if a save is in flight, because this one is awaited.
      delete lastSaved.current[day];
      await save(day, text);
    }
    return held.entries().length === 0;
  };
  useHeldGuard(win.id, async () => {
    if (await writeHeld()) return true;
    // Open the first day that failed so its error shows.
    openDay(held.entries()[0][0]);
    return false;
  });

  // Closing an in-app window doesn't fire blur, and a forced close skips the
  // guard, so also save on unmount. A layout effect keeps the ref current.
  const writeHeldRef = useRef(writeHeld);
  useLayoutEffect(() => {
    writeHeldRef.current = writeHeld;
  });
  useEffect(() => () => void writeHeldRef.current(), []);

  /** Opens a day, showing its entry or an empty page. */
  const openDay = (day: string, flip = true) => {
    // Already open. Keep the draft, which is newer than the record.
    if (day === selected) {
      if (flip) setMobileView("pane");
      return;
    }
    flush();
    const text = byDay.get(day)?.text ?? "";
    const kept = held.has(day);
    const opened = canWrite ? held.kept(day, text) ?? text : text;
    // A held draft stays unsaved so autosave writes it. A draft restored
    // from the stash merges against its original base.
    if (!kept) {
      openedEntry.current[day] = byDay.get(day);
      lastSaved.current[day] = text;
      sent.current[day] = held.base(day) ?? text;
    }
    setSelected(day);
    setMonth(monthOf(day));
    setDraft(opened);
    setSaving("idle");
    setConfirmDelete(false);
    // Keep the error for a draft that failed to save.
    if (!kept) setError(null);
    if (flip) setMobileView("pane");
  };

  /**
   * Discards the held draft and restores the saved text. The button doesn't
   * take focus, because the field's blur would save the draft.
   */
  const discardDraft = () => {
    if (writing.current.has(selected)) return;
    const deleted = deletedDrafts.current.delete(selected);
    const entry = deleted ? undefined : byDay.get(selected);
    const text = entry?.text ?? "";
    if (deleted) {
      forgetEntry(selected);
    }
    openedEntry.current[selected] = entry;
    held.drop(selected);
    lastSaved.current[selected] = text;
    sent.current[selected] = text;
    setDraft(text);
    setError(null);
  };

  // Update an untouched draft when the entries change: the first load
  // (which may arrive late or in pieces), a refetch, or an edit from
  // another device. Drafts with typing are left alone.
  useEffect(() => {
    if (writing.current.has(selected) || draft !== (lastSaved.current[selected] ?? "")) return;
    const text = byDay.get(selected)?.text ?? "";
    // A held or stashed draft for this day takes priority over the record.
    const kept = canWrite ? held.kept(selected, text) : undefined;
    if (kept !== undefined) {
      if (kept === draft) return;
      lastSaved.current[selected] = text;
      // Use the draft's original base so edits made elsewhere get merged.
      sent.current[selected] = held.base(selected) ?? text;
      setDraft(kept);
      return;
    }
    openedEntry.current[selected] = byDay.get(selected);
    if (text === draft) {
      // Already showing the record (usually a blank day). It is still the
      // base for any typing.
      sent.current[selected] = text;
      return;
    }
    lastSaved.current[selected] = text;
    sent.current[selected] = text;
    setDraft(text);
  }, [byDay, selected, draft, held, canWrite]);

  // When opened from a folder with a day picked, open that day once entries
  // load. Runs again for each new pick.
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!win.rkey) {
      followed.current = null;
      return;
    }
    if (followed.current === win.rkey || isLoading) return;
    followed.current = win.rkey;
    if (isDay(win.rkey)) openDay(win.rkey);
    // openDay changes every render, so it is left out of the deps.
  }, [win.rkey, isLoading, entries]);

  /** Today first, then every day with an entry. */
  const rows = useMemo(
    () => [todayKey, ...entries.map((e) => e.day).filter((d) => d !== todayKey)],
    [todayKey, entries],
  );

  // ---- search ---------------------------------------------------------------
  // The whole home space is already loaded, so search filters entries in
  // memory. Each row shows the matching line.
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const matching = useMemo(
    () => (term ? new Set(entries.filter((e) => e.text.toLowerCase().includes(term)).map((e) => e.day)) : null),
    [entries, term],
  );
  const listed = matching ? rows.filter((d) => matching.has(d)) : rows;

  // Alt+Down moves to the older row, Alt+Up to the newer one. Cmd+Left/Right
  // stay with the caret (line start and end).
  const onKey = (e: React.KeyboardEvent) => {
    if (!e.altKey || e.metaKey || e.ctrlKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const target =
      e.key === "ArrowDown"
        ? listed.find((d) => d < selected)
        : [...listed].reverse().find((d) => d > selected);
    if (!target) return;
    e.preventDefault();
    openDay(target, false);
  };

  const removeCurrent = async () => {
    if (!session || !current) return;
    const day = current.day;
    setDeleting(day);
    setError(null);
    try {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      // Mark as deleting so a save queued behind this can't recreate the day.
      deletingRef.current.add(day);
      try {
        await queue(day, () => deleteEntry(session.did, day));
        delete sent.current[day];
        deletedDrafts.current.delete(day);
        held.drop(day);
      } catch (e) {
        // Delete failed. Save any text typed while it was in flight now
        // instead of waiting for the next keystroke.
        deletingRef.current.delete(day);
        if (selectedRef.current === day && lastSaved.current[day] !== draftRef.current) {
          void save(day, draftRef.current);
        }
        throw e;
      }
      deletingRef.current.delete(day);
      lastSaved.current[day] = "";
      forgetEntry(day);
      if (selectedRef.current === day) setDraft("");
      setConfirmDelete(false);
      refresh();
    } catch (e) {
      // The entry stays editable. If the delete went through and only the
      // response was lost, the refresh removes it.
      refresh();
      setError(failure(`Couldn't delete ${whichEntry(day, selectedRef.current)}.`, e));
    } finally {
      setDeleting(null);
    }
  };

  const startedAt = current ? dateOf(current.createdAt) : null;
  const editedAt = current?.updatedAt ? dateOf(current.updatedAt) : null;

  const title = (
    <>
      <span className="text-[12.5px] font-semibold text-ink">Journal</span>
      {days >= 2 && (
        <span className="font-mono text-[10px] text-faint" title="Days in a row with an entry">
          {days} days
        </span>
      )}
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
      label="Journal"
      title={title}
      level="app"
      icon={<JournalIcon size={13} />}
      uri={
        current && space && session
          ? {
              value: `${space}/${session.did}/${JOURNAL_COLLECTION}/${current.day}`,
              href: atprotoAtUrl(`${space}/${session.did}/${JOURNAL_COLLECTION}/${current.day}`),
            }
          : undefined
      }
      onClose={() => void closeWindowSaved(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to see your journal.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <>
          <div className="flex min-h-0 flex-1" onKeyDown={onKey}>
            {/* the list */}
            <div
              className={`w-full flex-col border-r border-line @lg:w-[216px] @lg:shrink-0 ${
                mobileView === "pane" ? "hidden @lg:flex" : "flex"
              }`}
            >
              {/* month calendar; a dot marks days with an entry */}
              <div className="shrink-0 border-b border-line px-2 pb-2 pt-1.5">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="os-icon-btn"
                    aria-label="Previous month"
                    title="Previous month"
                    onClick={() => setMonth(shiftMonth(month, -1))}
                  >
                    <BackIcon size={12} />
                  </button>
                  <span className="min-w-0 flex-1 text-center font-mono text-[10.5px] uppercase tracking-[0.08em] text-mut">
                    {monthLabel(month)}
                  </span>
                  <button
                    type="button"
                    className="os-icon-btn"
                    aria-label="Next month"
                    title="Next month"
                    disabled={month >= monthOf(todayKey)}
                    onClick={() => setMonth(shiftMonth(month, 1))}
                  >
                    <BackIcon size={12} className="rotate-180" />
                  </button>
                </div>
                <div
                  role="grid"
                  aria-label={monthLabel(month)}
                  className="mt-1 grid grid-cols-7 gap-y-px text-center font-mono text-[10px]"
                >
                  {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => (
                    <span key={i} className="py-0.5 text-[9px] text-faint" aria-hidden>
                      {d}
                    </span>
                  ))}
                  {grid.flat().map((day, i) => {
                    if (!day) return <span key={`blank-${i}`} aria-hidden />;
                    const picked = selected === day;
                    const future = day > todayKey;
                    const has = matching ? matching.has(day) : byDay.has(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        disabled={future}
                        aria-label={fullDate(day)}
                        aria-pressed={picked}
                        title={has ? `${fullDate(day)}: ${firstLine(byDay.get(day)!.text) || "empty"}` : fullDate(day)}
                        onClick={() => openDay(day)}
                        className={`mx-auto flex h-[26px] w-[26px] flex-col items-center justify-center rounded-md leading-none ${
                          picked
                            ? "bg-accent text-on-accent"
                            : future
                              ? "text-faint/50"
                              : "text-ink hover:bg-hover"
                        } ${day === todayKey && !picked ? "ring-1 ring-inset ring-accent" : ""}`}
                      >
                        <span>{Number(day.slice(8))}</span>
                        <span
                          aria-hidden
                          className={`mt-[3px] h-[3px] w-[3px] rounded-full ${
                            has ? (picked ? "bg-on-accent" : "bg-accent") : "bg-transparent"
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
              </div>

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
                  placeholder="search journal"
                  spellCheck={false}
                  aria-label="Search journal"
                  className="os-line-bare w-full text-[11px]"
                />
              </div>

              <div
                role="group"
                tabIndex={0}
                aria-label="Days"
                className="min-h-0 flex-1 overflow-y-auto outline-none"
              >
                {isLoading &&
                  [0, 1, 2].map((i) => (
                    <div key={i} className="mx-3 my-3 h-3 animate-pulse rounded bg-panel" />
                  ))}
                {!isLoading && loadError != null && (
                  <ErrorLine
                    className="px-3 py-2"
                    {...failure("Couldn't load your journal.", loadError)}
                    onRetry={refresh}
                  />
                )}
                {!isLoading && matching && listed.length === 0 && (
                  <p className="px-3 py-3 font-mono text-[10.5px] text-faint">No entries mention that.</p>
                )}
                {!isLoading &&
                  listed.map((day) => {
                    const e = byDay.get(day);
                    const line = e ? (term ? matchLine(e.text, term) : firstLine(e.text)) : "";
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => openDay(day)}
                        className={`flex w-full flex-col gap-0.5 border-b border-l-2 border-line/60 px-3 py-2 text-left ${
                          selected === day
                            ? "border-l-accent bg-accent-soft"
                            : "border-l-transparent hover:bg-hover"
                        }`}
                      >
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span className="text-[12.5px] text-ink">{dayLabel(day, today)}</span>
                          {day === todayKey && (
                            <span className="font-mono text-[9.5px] text-faint">{dateLabel(day, today)}</span>
                          )}
                        </span>
                        <span
                          className={`font-mono text-[10px] [overflow-wrap:anywhere] ${line ? "text-mut" : "text-faint"}`}
                        >
                          {line || "empty"}
                        </span>
                      </button>
                    );
                  })}
              </div>
            </div>

            {/* the entry */}
            <div
              className={`min-w-0 flex-1 flex-col ${mobileView === "list" ? "hidden @lg:flex" : "flex"}`}
            >
              <button
                type="button"
                className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-faint @lg:hidden"
                onClick={() => {
                  flush();
                  setMobileView("list");
                }}
              >
                <BackIcon size={12} /> journal
              </button>

              <div className="flex min-h-[42px] shrink-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-line px-5 py-2">
                <span className="text-[13px] font-semibold text-ink">{fullDate(selected)}</span>
                {current && (
                  <span className="font-mono text-[10px] text-faint">
                    {startedAt && <span title={startedAt.toLocaleString()}>started {ago(startedAt)}</span>}
                    {startedAt && editedAt && " · "}
                    {editedAt && <span title={editedAt.toLocaleString()}>edited {ago(editedAt)}</span>}
                  </span>
                )}
              </div>

              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={flush}
                onKeyDown={(e) => e.key === "Escape" && setError(null)}
                placeholder={isToday ? "What happened today?" : "Nothing written for this day."}
                aria-label={`Entry for ${fullDate(selected)}`}
                // Disabled until entries load, so typing can't overwrite an
                // entry for today written on another device.
                disabled={isLoading}
                // Locked while this day's delete is in flight. Text typed
                // then would be cleared when the delete finishes.
                readOnly={!canWrite || deleting === selected}
                spellCheck
                className="os-line-bare min-h-0 flex-1 resize-none px-5 py-4 text-[13px] leading-relaxed"
              />

              <div className="flex min-h-[34px] shrink-0 flex-wrap items-center gap-2 border-t border-line px-5 py-2 font-mono text-[10px]">
                {error && <ErrorLine className="min-w-0 basis-full" text={error.text} detail={error.detail} />}
                {canWrite && deletedDrafts.current.has(selected) && held.has(selected) && (
                  <button
                    type="button" className="os-btn !py-1"
                    disabled={saving === "saving"}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void save(selected, draft, true)}
                  >
                    restore entry
                  </button>
                )}
                {error && held.has(selected) && (
                  <button type="button" className="os-btn-quiet !py-1" onMouseDown={(e) => e.preventDefault()} onClick={discardDraft}>
                    discard changes
                  </button>
                )}
                <span className="flex-1" />
                {current &&
                  canWrite &&
                  (confirmDelete ? (
                    <>
                      <span className="text-red">delete this entry?</span>
                      <button
                        type="button"
                        className="os-btn-danger !py-1"
                        disabled={deleting !== null}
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
                      delete this entry
                    </button>
                  ))}
              </div>
            </div>
          </div>

          {/* status bar */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-3.5 py-1.5 font-mono text-[10px] text-faint">
            <span>
              {entries.length} {entries.length === 1 ? "entry" : "entries"}
            </span>
            {privacy && (
              <>
                <span>&middot;</span>
                <span>{privacy.label}</span>
              </>
            )}
          </div>
        </>
      )}
    </OsWindowFrame>
  );
}
