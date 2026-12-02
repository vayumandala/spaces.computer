"use client";

/**
 * Calendar window with a month view. The month is on the left. The selected
 * day is on the right with its events, tasks due that day, any journal
 * entry, and a quick-add line. My calendar also shows events from every
 * shared calendar, read-only.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  addEvent,
  answerEvent,
  clearAnswer,
  deleteEvent,
  EVENT_LOCATION_MAX,
  EVENT_NOTES_MAX,
  EVENT_TITLE_MAX,
  eventRecord,
  eventUriIn,
  eventsOn,
  isMultiDay,
  moveEvent,
  occurrence,
  parseEventQuickAdd,
  RSVP_ANSWERS,
  saveEvent,
  shortTime,
  timeRange,
  useCalendarEvents,
  zoneNote,
  type CalEvent,
  type Rsvp,
  type RsvpAnswer,
} from "@/lib/spaces/calendar";
import {
  dateLabel,
  dayForKey,
  fullDate,
  monthGrid,
  monthLabel,
  monthOf,
  shiftDay,
  shiftMonth,
  useJournal,
} from "@/lib/spaces/journal";
import { daysUntil, isDay, isoDay, setTaskDone, useTasks, type Task } from "@/lib/spaces/tasks";
import { applyDraft, draftOf, draftProblem, type Draft } from "@/lib/spaces/calendar-draft";
import { EVENT_COLLECTION, homeSpaceUri } from "@/lib/spaces/home";
import { relativeTime } from "@/lib/spaces/tid";
import { closeWindowSaved, useWindows, type OsWin } from "@/stores/windows";
import { useHeldDrafts, useHeldGuard } from "@/lib/hooks/use-held-drafts";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl, breakAtDots } from "./registry";
import { BackIcon, CalendarIcon, CheckIcon, ChevronDownIcon, JournalIcon, PlusIcon, TasksIcon, UsersIcon } from "./icons";
import { ErrorLine, failure, type Failure } from "./error-line";
import { changedElsewhere, Refusal } from "@/lib/spaces/errors";
import { recordJson } from "@/lib/spaces/client";
import { savedOver, shownCopy, stillAhead, versionLabel, type LocalCopy } from "@/lib/spaces/local-copy";
import { sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { LineField } from "./line-field";
import { useCtxMenu } from "./context-menu";
import { NewSharedSheet, SharedPeopleSheet, usePersonNames, useSharedLabels } from "./share-sheet";
import { missingNote, movableVersions, sameMoveContent, type OwnWrite } from "@/lib/spaces/shared";
import { useHomePrivacy } from "@/lib/hooks/use-home-privacy";
import { NoteSourceLink } from "./note-actions";
import { afterSaved } from "@/lib/quick-line";

const AUTOSAVE_MS = 600;
/** Gap between chips in a day cell (gap-px). */
const CHIP_GAP_PX = 1;
const NO_EVENTS: CalEvent[] = [];

/** "2nd", "3rd", "11th". */
function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

/** The first non-blank line. */
const firstLineOf = (text: string): string => text.split("\n").find((l) => l.trim())?.trim() ?? "";

const dateOf = (iso: string): Date | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "5m ago" for recent times. After a month relativeTime returns a date. */
const ago = (d: Date): string =>
  Date.now() - d.getTime() < 30 * 86_400_000 ? `${relativeTime(d)} ago` : `on ${relativeTime(d)}`;

/** A label for the version of an event, for comparing a saved copy with the list (local-copy.ts). */
const labelOf = (e: CalEvent) => versionLabel(e.cid, () => (e.storedValue ? recordJson(e.storedValue) : undefined));

/** "Today", "Yesterday", "Tomorrow", else nothing. */
function nearLabel(day: string, today: Date): string {
  const n = daysUntil(day, today);
  return n === 0 ? "Today" : n === -1 ? "Yesterday" : n === 1 ? "Tomorrow" : "";
}

/**
 * An editor row with a mono label and its content. When the content wraps,
 * the label stays aligned with the first line.
 */
function Field({ label, wraps = false, children }: { label: string; wraps?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex min-h-[32px] gap-3 border-b border-line py-0.5 ${wraps ? "items-baseline" : "items-center"}`}>
      <span className="w-[64px] shrink-0 font-mono text-[10px] uppercase tracking-wider text-mut">
        {label}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
    </div>
  );
}

const ANSWER_LABEL: Record<RsvpAnswer, string> = { going: "going", maybe: "maybe", no: "can't go" };

/**
 * RSVPs for an event in a shared calendar, including mine. Each answer is a
 * record in that person's repo in the calendar, so I can only change mine.
 */
function Answers({
  did,
  canWrite,
  event,
  rsvps,
  onChanged,
}: {
  did: string;
  canWrite: boolean;
  event: CalEvent;
  rsvps: Map<string, Rsvp[]>;
  onChanged: () => void;
}) {
  const space = event.space!;
  const author = event.author!;
  const rkey = event.recordRkey ?? event.rkey;
  const answers = rsvps.get(eventUriIn(space, author, rkey)) ?? [];
  const mine = answers.find((a) => a.author === did);
  const { nameFor } = usePersonNames(answers.map((a) => a.author));
  /** My local answer, until the calendar shows it. */
  const [local, setLocal] = useState<RsvpAnswer | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  useEffect(() => {
    if (local !== undefined && (mine?.answer ?? null) === local) setLocal(undefined);
  }, [mine?.answer, local]);
  const shown = local === undefined ? (mine?.answer ?? null) : local;

  const pick = async (answer: RsvpAnswer) => {
    if (!canWrite || busy) return;
    setBusy(true);
    setError(null);
    const next = shown === answer ? null : answer;
    setLocal(next);
    try {
      if (next) await answerEvent(did, space, { author, rkey }, next, mine?.note, mine);
      // Clear all my answers to it, including one not read back yet.
      else await clearAnswer(did, space, { author, rkey }, mine);
      onChanged();
    } catch (e) {
      setLocal(undefined);
      setError(failure("Couldn't save your answer.", e));
    } finally {
      setBusy(false);
    }
  };

  const others = answers.filter((a) => a.author !== did);
  return (
    <div className="flex flex-col gap-1.5 pt-3">
      <span className="font-mono text-[10px] uppercase tracking-wider text-mut">answers</span>
      <div className="flex flex-wrap gap-1.5">
        {RSVP_ANSWERS.map((a) => (
          <button
            key={a}
            type="button"
            aria-pressed={shown === a}
            disabled={!canWrite || busy}
            className={`os-chip ${shown === a ? "on" : ""}`}
            onClick={() => void pick(a)}
          >
            {ANSWER_LABEL[a]}
          </button>
        ))}
      </div>
      {others.length === 0 ? (
        <p className="font-mono text-[10px] text-faint">No other answers yet.</p>
      ) : (
        others.map((a) => (
          <div key={a.author} className="flex flex-wrap items-baseline gap-x-2 text-[12px]">
            <span className="min-w-0 text-ink [overflow-wrap:anywhere]">{breakAtDots(nameFor(a.author))}</span>
            <span className="shrink-0 font-mono text-[10px] text-mut">{ANSWER_LABEL[a.answer]}</span>
            {a.note && <span className="min-w-0 text-[11.5px] text-faint [overflow-wrap:anywhere]">{a.note}</span>}
          </div>
        ))
      )}
      {error && <ErrorLine text={error.text} detail={error.detail} />}
    </div>
  );
}

/** "Priya added this", by contact nickname or handle. */
function ReadOnlyBy({ did }: { did: string }) {
  const { nameFor } = usePersonNames([did]);
  return <>{breakAtDots(nameFor(did))} added this</>;
}

/**
 * How many chips of these heights fit in the available room, and whether
 * the "N more" count fits below them. The count takes its own line.
 */
function fitChips(
  heights: number[],
  countPx: number,
  room: number,
  /** Total events on the day, including ones without a chip. */
  total = heights.length,
): { chips: number; count: boolean } {
  // Bottom edge of each chip, including gaps.
  const bottoms: number[] = [];
  for (const h of heights) bottoms.push((bottoms.length > 0 ? bottoms[bottoms.length - 1] + CHIP_GAP_PX : 0) + h);
  const all = bottoms.length;
  if (all === 0 || (total <= all && bottoms[all - 1] <= room)) return { chips: all, count: false };
  // Not all fit. Show as many as leave room for the count.
  let chips = total > all ? all : all - 1;
  while (chips > 0 && bottoms[chips - 1] + CHIP_GAP_PX + countPx > room) chips -= 1;
  return { chips, count: (chips > 0 ? bottoms[chips - 1] + CHIP_GAP_PX : 0) + countPx <= room };
}

/**
 * One day's events in the month grid. Titles wrap in full. As many chips
 * as fit are shown, then a count of the rest. Up to MAX_CELL_CHIPS chips
 * are rendered so they can be measured.
 */
/** Max chips rendered per day cell. A cell never has room for more. */
const MAX_CELL_CHIPS = 24;

function DayEvents({
  list: all,
  calendar,
  onOpen,
}: {
  list: CalEvent[];
  /** The shared calendar in view, or null for my own. */
  calendar: string | null;
  onOpen: (e: CalEvent) => void;
}) {
  const list = all.length > MAX_CELL_CHIPS ? all.slice(0, MAX_CELL_CHIPS) : all;
  const box = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ chips: list.length, count: false });
  /** Height reserved for the count, so a day with events always shows at least the count. */
  const [reserve, setReserve] = useState(15);
  /**
   * Content key for the chips. The list is a new array on every render, so
   * use this to avoid re-measuring when the events haven't changed.
   */
  const shape = list
    .map((e) => [e.rkey, e.title, e.day, e.endDay ?? "", e.start ?? "", e.space ?? ""].join("\u0000"))
    .join("\u0001");
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const heights = Array.from(el.querySelectorAll<HTMLElement>(":scope > [data-chip]"), (c) => c.offsetHeight);
      const countPx = el.querySelector<HTMLElement>(":scope > [data-count-probe]")?.offsetHeight ?? 0;
      const next = fitChips(heights, countPx, el.clientHeight, all.length);
      setFit((f) => (f.chips === next.chips && f.count === next.count ? f : next));
      if (countPx > 0) setReserve(countPx);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // flushSync applies the result before paint, so a chip that no longer fits is never drawn cut off.
    const ro = new ResizeObserver(() => flushSync(measure));
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => ro.disconnect();
  }, [shape, all.length]);

  const more = all.length - fit.chips;
  const countClass = "shrink-0 px-1 font-mono text-[9.5px] leading-[15px] [overflow-wrap:anywhere]";
  return (
    // Height 0 with grow, so chips never make the week taller. Only the count's reserve does.
    <div
      ref={box}
      className="relative flex h-0 grow flex-col gap-px overflow-hidden"
      style={{ minHeight: list.length > 0 ? reserve : 0 }}
    >
      {list.map((e, i) => {
        // Timed events show as a line with the time. All-day and multi-day
        // events show as a filled bar.
        const timed = !!e.start && !isMultiDay(e);
        // In my calendar, events from other calendars are outlined, since
        // they're read-only here.
        const elsewhere = !calendar && !!e.space;
        const shown = i < fit.chips;
        return (
          <button
            key={e.rkey}
            type="button"
            data-chip
            aria-hidden={shown ? undefined : true}
            tabIndex={shown ? undefined : -1}
            onClick={(ev) => {
              ev.stopPropagation();
              onOpen(e);
            }}
            onDoubleClick={(ev) => ev.stopPropagation()}
            className={`block w-full shrink-0 rounded-[3px] px-1 text-left text-[10px] leading-[13px] [overflow-wrap:anywhere] ${
              timed
                ? elsewhere
                  ? "py-px text-accent hover:bg-hover"
                  : "py-px text-ink hover:bg-hover"
                : elsewhere
                  ? "border border-accent text-accent hover:bg-accent-soft"
                  : "bg-accent py-px text-on-accent hover:opacity-90"
            } ${shown ? "" : "invisible absolute inset-x-0 top-0"}`}
          >
            {timed && <span className="font-mono text-[9px] leading-none text-mut">{shortTime(e.start!)}</span>}
            {timed && " "}
            {e.title}
          </button>
        );
      })}
      {more > 0 && fit.count && (
        <span className={`${countClass} text-faint`}>
          +{more}
          <span className="hidden @min-[3.5rem]:inline"> more</span>
        </span>
      )}
      {list.length > 0 && (
        <span data-count-probe aria-hidden className={`${countClass} invisible absolute inset-x-0 top-0`}>
          +{all.length}
          <span className="hidden @min-[3.5rem]:inline"> more</span>
        </span>
      )}
    </div>
  );
}

export function CalendarWindow({ win, front }: { win: OsWin; front: boolean }) {
  // Each calendar gets its own view instance, so a half-typed edit can't be
  // written into a different calendar after switching.
  const [calendar, setCalendar] = useState<string | null>(win.spaceUri || null);
  // Show the calendar passed in. An event passed without a calendar is in
  // my own calendar. A day alone keeps the current calendar.
  useEffect(() => {
    if (win.spaceUri) setCalendar(win.spaceUri);
    else if (win.rkey && !isDay(win.rkey)) setCalendar(null);
  }, [win.rkey, win.spaceUri, win.pick]);
  /** Last target followed. Kept here because the view remounts on every switch. */
  const followed = useRef<string | null>(null);
  return (
    <CalendarView
      key={calendar ?? "home"}
      win={win}
      front={front}
      calendar={calendar}
      onPick={setCalendar}
      followed={followed}
    />
  );
}

function CalendarView({
  win,
  front,
  calendar,
  onPick,
  followed,
}: {
  win: OsWin;
  front: boolean;
  /** The shared calendar in view, or null for my own. */
  calendar: string | null;
  onPick: (calendar: string | null) => void;
  /** The day or event already followed, so switching calendars doesn't follow it again. */
  followed: React.RefObject<string | null>;
}) {
  const openTasksWindow = useWindows((s) => s.openTasks);
  const openJournalWindow = useWindows((s) => s.openJournal);
  const ui = useUi();

  const {
    session,
    events: fetched,
    rsvps,
    calendars,
    incomplete,
    view,
    isLoading,
    error: loadError,
    refresh,
    refreshMounts,
    mountsError,
    refreshCalendar,
  } = useCalendarEvents(calendar);
  const privacy = useHomePrivacy();
  const { tasks: fetchedTasks } = useTasks();
  const { entries } = useJournal();
  const home = session ? homeSpaceUri(session.did) : null;
  const canWrite = sessionCanWrite(session);
  const canCreateShared = canWrite && sessionCanManage(session);
  /** Where new events and edits are written: my home, or the shared calendar in view. */
  const space = calendar ?? home;
  const pickerMenu = useCtxMenu();
  const [sheet, setSheet] = useState<"new" | "people" | null>(null);
  const { nameFor: personName } = usePersonNames(view ? [view.mount.owner] : []);
  const labelFor = useSharedLabels(calendars, session?.did);
  /** Dedupe shared calendars, since several home records can point to one. */
  const calendarList = calendars.filter(
    (c, i) => calendars.findIndex((x) => x.mount.space === c.mount.space) === i,
  );
  /** Block new events in a shared calendar that can't be read, since nobody would see them. */
  const calendarReady = !calendar || view?.access?.state === "ready";
  // If the calendar leaves the list (deleted, or left on another device),
  // switch to my own. Only do this after it has been seen, since a new
  // calendar isn't listed until home is read again. Skip it if the list
  // failed to load.
  const seenView = useRef(false);
  useEffect(() => {
    if (view) seenView.current = true;
    else if (calendar && seenView.current && mountsError == null) onPick(null);
  }, [calendar, view, onPick, mountsError]);

  // Today's date, checked every minute so the marker moves at midnight.
  const [todayKey, setTodayKey] = useState(() => isoDay(new Date()));
  useEffect(() => {
    const t = setInterval(() => setTodayKey(isoDay(new Date())), 60_000);
    return () => clearInterval(t);
  }, []);
  const today = useMemo(() => {
    const [y, m, d] = todayKey.split("-").map(Number);
    return new Date(y, m - 1, d);
  }, [todayKey]);

  // ---- local changes, shown until the refetch catches up ------------------
  /** Events added locally, until the space lists them. */
  const [added, setAdded] = useState<Record<string, CalEvent>>({});
  /** Last local write per event, until the space catches up. */
  const [overlay, setOverlay] = useState<Record<string, LocalCopy<CalEvent>>>({});
  /** Events deleted locally, so a queued save can't recreate them. */
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const have = new Map(fetched.map((e) => [e.rkey, e] as const));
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

  const events = useMemo(() => {
    // Dedupe, since a calendar listed twice in home would add its events twice.
    const unique = [...new Map(fetched.map((e) => [e.rkey, e] as const)).values()];
    const seen = new Set(unique.map((e) => e.rkey));
    const all = [...Object.values(added).filter((e) => !seen.has(e.rkey)), ...unique];
    return all.filter((e) => !removed.has(e.rkey)).map((e) => shownCopy(e, overlay[e.rkey], labelOf));
  }, [fetched, added, overlay, removed]);
  /** Ref so an in-flight write reads the latest event, not a stale closure. */
  const eventsRef = useRef(events);
  useLayoutEffect(() => {
    eventsRef.current = events;
  }, [events]);

  /** Tasks checked off locally, until the space catches up. */
  const [taskOverlay, setTaskOverlay] = useState<Record<string, Task>>({});
  useEffect(() => {
    const have = new Map(fetchedTasks.map((t) => [t.rkey, t] as const));
    setTaskOverlay((o) => {
      const keys = Object.keys(o).filter((k) => {
        const t = have.get(k);
        return !t || !!t.done === !!o[k].done;
      });
      if (keys.length === 0) return o;
      const next = { ...o };
      for (const k of keys) delete next[k];
      return next;
    });
  }, [fetchedTasks]);
  const tasks = useMemo(
    () => fetchedTasks.map((t) => taskOverlay[t.rkey] ?? t),
    [fetchedTasks, taskOverlay],
  );
  /** Open tasks grouped by due day. */
  const dueByDay = useMemo(() => {
    const m = new Map<string, Task[]>();
    for (const t of tasks) {
      if (!t.due || t.done) continue;
      m.set(t.due, [...(m.get(t.due) ?? []), t]);
    }
    return m;
  }, [tasks]);
  const journalByDay = useMemo(() => new Map(entries.map((e) => [e.day, e] as const)), [entries]);

  // ---- the month and the selected day -------------------------------------
  const [selected, setSelected] = useState(todayKey);
  const [month, setMonth] = useState(() => monthOf(todayKey));
  /** On small screens, show either the month or the day. */
  const [mobileView, setMobileView] = useState<"month" | "pane">("month");

  /** The six weeks in view, padded with days from the adjacent months. */
  const cells = useMemo(() => {
    const flat = monthGrid(month).flat();
    const firstAt = flat.findIndex((d) => d !== null);
    let lastAt = flat.length - 1;
    while (lastAt > 0 && flat[lastAt] === null) lastAt -= 1;
    const first = flat[firstAt]!;
    const last = flat[lastAt]!;
    return flat.map((d, i) =>
      d
        ? { day: d, inMonth: true }
        : { day: i < firstAt ? shiftDay(first, i - firstAt) : shiftDay(last, i - lastAt), inMonth: false },
    );
  }, [month]);
  const eventsByDay = useMemo(
    () => new Map(cells.map((c) => [c.day, eventsOn(events, c.day)] as const)),
    [cells, events],
  );
  const monthCount = useMemo(() => {
    const first = `${month}-01`;
    const last = shiftDay(`${shiftMonth(month, 1)}-01`, -1);
    return events.filter((e) =>
      e.repeat === "yearly"
        ? e.day <= last && e.day.slice(5, 7) === month.slice(5, 7)
        : e.day <= last && (e.endDay ?? e.day) >= first,
    ).length;
  }, [events, month]);

  // ---- the open event and its draft ---------------------------------------
  const [openRkey, setOpenRkey] = useState<string | null>(null);
  const openRkeyRef = useRef(openRkey);
  useLayoutEffect(() => {
    openRkeyRef.current = openRkey;
  }, [openRkey]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState<"idle" | "saving" | "saved">("idle");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Last saved draft per event, to skip saving unchanged drafts. */
  const lastSaved = useRef<Record<string, string>>({});
  /** Records with a write in flight, so the pane isn't reset from a stale record. */
  const writing = useRef(new Map<string, number>());
  const removedRef = useRef(removed);
  useLayoutEffect(() => {
    removedRef.current = removed;
  }, [removed]);
  /**
   * In-flight deletes. The event stays on screen with its draft until the
   * delete finishes. Saves are held back meanwhile so a queued edit can't
   * recreate it. If the delete fails, the event is still there.
   */
  const deletingRef = useRef(new Set<string>());
  /** One write at a time per event, so saves can't finish out of order. */
  const chain = useRef<Record<string, Promise<void>>>({});
  /** Saves this window made per record, so a move can accept its own writes and no one else's. */
  const wrote = useRef(new Map<string, OwnWrite<CalEvent>[]>());
  /** The event each draft was typed over, advanced only by an acknowledged save or a clean refetch. */
  const draftBase = useRef<Record<string, CalEvent>>({});
  /** The draft whose save was last refused as a conflict, per event. */
  const refusedText = useRef<Record<string, string>>({});
  const queue = useCallback((rkey: string, run: () => Promise<void>) => {
    const next = (chain.current[rkey] ?? Promise.resolve()).catch(() => {}).then(run);
    chain.current[rkey] = next;
    return next;
  }, []);
  const selectedRef = useRef(selected);
  useLayoutEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  const held = useHeldDrafts<Draft>(`calendar ${calendar ?? "home"}`, session?.did);
  // A refresh can remove a deleted event while its unsaved text is still open.
  const current = openRkey ? events.find((e) => e.rkey === openRkey)
    ?? (held.has(openRkey) ? draftBase.current[openRkey] : null) : null;
  /** The shared calendar of the open event, labeled as in the picker (with the owner if not mine). */
  const currentIn = current?.space ? calendarList.find((c) => c.mount.space === current.space) : undefined;
  const inLabel = currentIn ? labelFor(currentIn) : null;
  const problem = draft ? draftProblem(draft) : null;
  /** The record's draft, which the typing is based on. */
  const overJson = current ? JSON.stringify(draftOf(current)) : "";
  useEffect(() => {
    if (!canWrite || !current || current.readOnly || !draft) return;
    held.typed(
      current.rkey,
      draft,
      JSON.stringify(draft) === lastSaved.current[current.rkey],
      writing.current.has(current.rkey),
      undefined,
      draftOf(draftBase.current[current.rkey] ?? current),
    );
    // Rerun after a save, since the typing is then based on the saved version.
  }, [current?.rkey, current?.readOnly, canWrite, draft, held, overJson]);

  /** Saves an event's draft. Returns true if it's saved or already was. */
  const save = useCallback(
    async (event: CalEvent, value: Draft): Promise<boolean> => {
      if (!session || !canWrite || event.readOnly) return false;
      if (removedRef.current.has(event.rkey) || deletingRef.current.has(event.rkey)) return false;
      if (lastSaved.current[event.rkey] === JSON.stringify(value)) return true;
      if (draftProblem(value)) return false;
      // Record the claim now, not after the write. An edit made meanwhile
      // then compares against this and gets written next, instead of
      // looking already saved.
      const claim = JSON.stringify(value);
      lastSaved.current[event.rkey] = claim;
      /**
       * Nothing was written, so the saved text is the base record's again.
       * Not the claim before this one, which may be an earlier save that
       * also failed.
       */
      const unclaim = () => {
        if (lastSaved.current[event.rkey] !== claim) return;
        lastSaved.current[event.rkey] = JSON.stringify(draftOf(draftBase.current[event.rkey] ?? event));
      };
      writing.current.set(event.rkey, (writing.current.get(event.rkey) ?? 0) + 1);
      let ok = false;
      try {
      setSaving("saving");
      await queue(event.rkey, async () => {
        try {
          // Only typing is saved. A pane that followed its record to a new
          // version can still be asked to save the values it showed before.
          if (!held.has(event.rkey)) {
            unclaim();
            setSaving("idle");
            return;
          }
          const base = draftBase.current[event.rkey] ?? event;
          const stashedBase = held.base(event.rkey);
          if (stashedBase !== undefined && stashedBase !== JSON.stringify(draftOf(base))) {
            throw changedElsewhere("event");
          }
          const { saved: written, over: replaced } = await saveEvent(session.did, applyDraft(base, value), calendar, base);
          if (written.cid) {
            const own = { cid: written.cid, from: base.cid, value: written };
            wrote.current.set(event.rkey, [...(wrote.current.get(event.rkey) ?? []).slice(-19), own]);
          }
          // The draft is now based on what this save wrote.
          if (draftBase.current[event.rkey] === base) draftBase.current[event.rkey] = written;
          setOverlay((o) => ({ ...o, [event.rkey]: savedOver(written, base, o[event.rkey], labelOf, replaced) }));
          // If the event moved to another day, follow it. Compare against the
          // event's previous day, not the day on screen, so a late save
          // can't undo a day the user picked meanwhile.
          if (written.day !== base.day && selectedRef.current === base.day) {
            setSelected(written.day);
            setMonth(monthOf(written.day));
          }
          held.landed(event.rkey, value, (writing.current.get(event.rkey) ?? 0) > 1, JSON.stringify(draftOf(written)));
          ok = true;
          setSaving("saved");
          setError(null);
          refresh();
        } catch (e) {
          unclaim();
          setSaving("idle");
          const failed = failure("Couldn't save the event.", e);
          // A refusal has its own text, so name the event if another one is open.
          const elsewhere = e instanceof Refusal && openRkeyRef.current !== event.rkey;
          setError(elsewhere ? { text: `Couldn't save "${event.title}". ${failed.text}` } : failed);
          if (e instanceof Refusal && (e.error === "RecordChanged" || e.error === "RecordDeleted")) {
            // Show the host's version, not this window's copy of an older one.
            setOverlay((o) => {
              if (!(event.rkey in o)) return o;
              const rest = { ...o };
              delete rest[event.rkey];
              return rest;
            });
            // Read it once per refused text. A second refusal would only repeat.
            if (refusedText.current[event.rkey] !== claim) {
              refusedText.current[event.rkey] = claim;
              refresh();
            }
          }
        }
      });
      } finally {
        // A counter rather than a flag, since saves can overlap and the guard
        // must hold until the last one finishes.
        const left = (writing.current.get(event.rkey) ?? 1) - 1;
        if (left > 0) writing.current.set(event.rkey, left);
        else writing.current.delete(event.rkey);
      }
      return ok;
    },
    [session, canWrite, queue, refresh, held],
  );

  // An untouched editor follows its record through refetches and edits
  // from other devices. A draft with typing in it is kept.
  useEffect(() => {
    if (!draft || !current) return;
    if (writing.current.has(current.rkey)) return;
    if (JSON.stringify(draft) !== lastSaved.current[current.rkey]) return;
    if (held.has(current.rkey)) return;
    // An untouched event can receive new fields even if none of the editor fields changed.
    draftBase.current[current.rkey] = current;
    const fresh = draftOf(current);
    const json = JSON.stringify(fresh);
    if (json === lastSaved.current[current.rkey]) return;
    // The app's own normalization (trimmed fields, times dropped for all-day
    // events) isn't a remote change, so the draft keeps them.
    if (json === JSON.stringify(draftOf(applyDraft(current, draft)))) return;
    lastSaved.current[current.rkey] = json;
    setDraft(fresh);
  }, [current, draft, held]);

  // Autosave shortly after typing stops.
  useEffect(() => {
    if (!canWrite || !draft || !current || current.readOnly) return;
    if (lastSaved.current[current.rkey] === JSON.stringify(draft)) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void save(current, draft), AUTOSAVE_MS);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [canWrite, draft, current, save]);

  // Show "saved" briefly.
  useEffect(() => {
    if (saving !== "saved") return;
    const t = setTimeout(() => setSaving("idle"), 1_600);
    return () => clearTimeout(t);
  }, [saving]);

  /** Blurring the fields saves anything pending right away. */
  const flush = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (!draft || !current) return;
    void save(current, draft);
  }, [draft, current, save]);

  useEffect(() => {
    window.addEventListener("blur", flush);
    return () => window.removeEventListener("blur", flush);
  }, [flush]);

  /**
   * Saves every held draft, including the open one. Returns true when none
   * are left. A failed save keeps the draft available to copy or discard.
   */
  const writeHeld = async (): Promise<boolean> => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    for (const [rkey, value] of held.entries()) {
      const event = eventsRef.current.find((e) => e.rkey === rkey) ?? draftBase.current[rkey];
      if (!canWrite || !event || event.readOnly) {
        held.shelve(rkey);
        continue;
      }
      // Save even if a save is already running, since this one is awaited.
      delete lastSaved.current[rkey];
      await save(event, value);
    }
    return held.entries().length === 0;
  };
  /** Runs writeHeld and opens the first draft that failed. */
  const saveAll = async (): Promise<boolean> => {
    if (await writeHeld()) return true;
    const [rkey] = held.entries()[0];
    const event = eventsRef.current.find((e) => e.rkey === rkey) ?? draftBase.current[rkey];
    if (event) showEvent(event.day, event);
    return false;
  };
  useHeldGuard(win.id, saveAll);
  /** Switch calendars only after this one's drafts are saved. */
  const pick = (to: string | null) => {
    void saveAll().then((ok) => ok && onPick(to));
  };

  // Closing an in-app window doesn't fire blur, so also save on unmount,
  // since a forced close skips the guard. Uses a layout effect so the ref
  // stays in sync with the committed render.
  const writeHeldRef = useRef(writeHeld);
  useLayoutEffect(() => {
    writeHeldRef.current = writeHeld;
  });
  useEffect(() => () => void writeHeldRef.current(), []);

  const closeEditor = () => {
    flush();
    setOpenRkey(null);
    setDraft(null);
    setConfirmDelete(false);
    setError(null);
  };

  const openEditor = (e: CalEvent) => {
    // Already open. Keep the current draft, which is newer than the record.
    if (e.rkey === openRkey) return;
    flush();
    const kept = held.has(e.rkey);
    const saved = draftOf(e);
    const opened = canWrite && !e.readOnly ? held.kept(e.rkey, saved, { keepOnConflict: true }) ?? saved : saved;
    // A held draft stays marked unsaved, so autosave writes it.
    if (!kept) lastSaved.current[e.rkey] = JSON.stringify(saved);
    if (!kept || !draftBase.current[e.rkey]) draftBase.current[e.rkey] = e;
    setOpenRkey(e.rkey);
    setDraft(opened);
    setSaving("idle");
    setConfirmDelete(false);
    setError(null);
  };

  // If the event leaves the list (deleted on another device), close the
  // editor. An event being deleted here stays until the delete finishes.
  useEffect(() => {
    if (!openRkey || current || deletingRef.current.has(openRkey)) return;
    setOpenRkey(null);
    setDraft(null);
    setConfirmDelete(false);
  }, [openRkey, current]);

  /**
   * Discards the held draft and reverts to the saved event. The button
   * doesn't take focus, or the field's blur would save what this discards.
   */
  const discardDraft = () => {
    if (!current || writing.current.has(current.rkey)) return;
    const original = draftOf(current);
    held.drop(current.rkey);
    lastSaved.current[current.rkey] = JSON.stringify(original);
    draftBase.current[current.rkey] = current;
    setDraft(original);
    setError(null);
    refresh();
  };

  /** Clicking a chip in the month grid shows its day with the event open. */
  const showEvent = (day: string, e: CalEvent) => {
    // Don't use openDay, which would close the editor.
    openEditor(e);
    setSelected(day);
    setMonth(monthOf(day));
    setLineError(null);
    setMobileView("pane");
  };

  // ---- the quick-add line -------------------------------------------------
  const quickRef = useRef<HTMLInputElement>(null);
  const [quick, setQuick] = useState("");
  const [adding, setAdding] = useState(false);
  /** Set synchronously so a second Enter can't submit the same line twice. */
  const addingRef = useRef(false);
  /** Counts edits to the add line, so a save clears only what it submitted. */
  const quickEdits = useRef(0);
  const editQuick = (next: string) => {
    quickEdits.current += 1;
    setQuick(next);
  };
  const [lineError, setLineError] = useState<Failure | null>(null);

  /** Shows a day's events, tasks and journal in the pane. */
  const openDay = (day: string, flip = true) => {
    flush();
    setSelected(day);
    setMonth(monthOf(day));
    setOpenRkey(null);
    setDraft(null);
    setConfirmDelete(false);
    setError(null);
    setLineError(null);
    if (flip) setMobileView("pane");
  };

  // When opened with a day or event, follow it once. A day shows right
  // away, and an event waits until the list has it. Each pick is a new
  // target, so passing the same event again follows it again.
  const target = win.rkey ? `${win.pick ?? 0} ${win.spaceUri} ${win.rkey}` : null;
  useEffect(() => {
    if (!win.rkey || !target) {
      followed.current = null;
      return;
    }
    if (followed.current === target) return;
    // A day is shown in the current calendar.
    if (isDay(win.rkey)) {
      followed.current = target;
      openDay(win.rkey);
      return;
    }
    // An event for another calendar is followed once that calendar is in view.
    if ((win.spaceUri || null) !== calendar) return;
    // Match by record key and writer, since someone else's event uses a
    // view key and one of mine may share the same record key.
    const hit = events.find((e) =>
      win.author ? (e.recordRkey ?? e.rkey) === win.rkey && e.author === win.author : e.rkey === win.rkey,
    );
    if (!hit) return;
    followed.current = target;
    openDay(hit.day);
    openEditor(hit);
    // openDay and openEditor change every render, so they're left out of the deps.
  }, [target, events]);

  /**
   * If the syncer is unreachable, remote events arrive without a signal, so
   * refetch when the tab becomes visible again.
   */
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

  /** What Enter would add: the parsed line, with the selected day as the default. */
  const pending = useMemo(() => {
    if (!quick.trim()) return null;
    const parsed = parseEventQuickAdd(quick, today);
    return { ...parsed, day: parsed.day ?? selected };
  }, [quick, today, selected]);

  /** Focuses the add line, opening the pane if needed. */
  const focusQuick = () => {
    if (!canWrite || !calendarReady) return;
    if (openRkey) closeEditor();
    setMobileView("pane");
    setTimeout(() => quickRef.current?.focus(), 0);
  };

  const doAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !canWrite || !calendarReady || !pending || addingRef.current) return;
    if (!pending.title) {
      setLineError({ text: "Enter an event." });
      return;
    }
    const submittedAt = quickEdits.current;
    addingRef.current = true;
    setAdding(true);
    setLineError(null);
    try {
      const created = await addEvent(session.did, {
        title: pending.title,
        day: pending.day,
        endDay: pending.endDay,
        start: pending.start,
        end: pending.end,
        repeat: pending.repeat,
      }, calendar);
      setAdded((a) => ({ ...a, [created.rkey]: { ...created, ...(view ? { calendarName: view.name } : {}) } }));
      setQuick((q) => afterSaved(q, quickEdits.current, submittedAt));
      // If the event is on another day, go to that day.
      if (created.day !== selected) {
        setSelected(created.day);
        setMonth(monthOf(created.day));
      }
      refresh();
    } catch (err) {
      setLineError(failure("Couldn't add the event.", err));
      refresh();
    } finally {
      addingRef.current = false;
      setAdding(false);
    }
  };

  // ---- the month grid from the keyboard -----------------------------------
  /** The grid's roving tab stop, moved by arrow keys independently of the selected day. */
  const [cursor, setCursor] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  /** Set on key press so focus follows the tab stop after it renders. */
  const focusTabDay = useRef(false);
  const inGrid = (day: string | null): day is string => !!day && cells.some((c) => c.day === day);
  const tabDay = inGrid(cursor) ? cursor : inGrid(selected) ? selected : `${month}-01`;
  useEffect(() => {
    if (!focusTabDay.current) return;
    focusTabDay.current = false;
    gridRef.current?.querySelector<HTMLElement>(`[data-day="${tabDay}"]`)?.focus();
  }, [tabDay]);
  /** Arrows, Home, End, PageUp and PageDown move the tab stop. Enter and Space select the day. */
  const onGridKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const from = (e.target as HTMLElement).dataset.day;
    if (!from || e.altKey || e.ctrlKey || e.metaKey) return;
    const next = dayForKey(from, e.key);
    if (!next) return;
    e.preventDefault();
    if (next === from) return;
    focusTabDay.current = true;
    setCursor(next);
    if (e.key === "PageUp" || e.key === "PageDown" || !inGrid(next)) setMonth(monthOf(next));
  };

  // ---- checking off tasks, deleting events --------------------------------
  const tick = async (t: Task) => {
    if (!session || !canWrite) return;
    const guess: Task = { ...t };
    if (t.done) delete guess.done;
    else guess.done = new Date().toISOString();
    // Update the row first, then write. The written timestamp replaces the
    // local one so the overlay clears once the space catches up.
    setTaskOverlay((o) => ({ ...o, [t.rkey]: guess }));
    setError(null);
    try {
      const written = await setTaskDone(session.did, t, !t.done);
      setTaskOverlay((o) => ({ ...o, [t.rkey]: written }));
      refresh();
    } catch (err) {
      setTaskOverlay((o) => {
        const next = { ...o };
        delete next[t.rkey];
        return next;
      });
      setError(failure(t.done ? "Couldn't mark the task open." : "Couldn't mark the task done.", err));
    }
  };

  const doDelete = async () => {
    if (!session || !canWrite || !current || current.readOnly) return;
    const rkey = current.rkey;
    setDeleting(true);
    setError(null);
    try {
      // Claim it first so a queued save can't recreate it.
      if (saveTimer.current) clearTimeout(saveTimer.current);
      deletingRef.current.add(rkey);
      await queue(rkey, () => deleteEvent(session.did, rkey, calendar));
      held.drop(rkey);
      setRemoved((r) => new Set(r).add(rkey));
      setAdded((a) => {
        if (!(rkey in a)) return a;
        const next = { ...a };
        delete next[rkey];
        return next;
      });
      // If another event was opened during the delete, leave it open.
      if (openRkeyRef.current === rkey) {
        setOpenRkey(null);
        setDraft(null);
      }
      setConfirmDelete(false);
      refresh();
    } catch (err) {
      // Still on screen and editable. If the delete went through but the
      // response was lost, the refresh removes it.
      deletingRef.current.delete(rkey);
      refresh();
      setError(failure("Couldn't delete the event.", err));
    } finally {
      setDeleting(false);
    }
  };

  /**
   * Moves the open event to another calendar by writing it there, then
   * deleting it here. The view switches too, so the event stays visible.
   */
  // Read with this render's draft, since an open move menu keeps this
  // closure while the live base can move on.
  const renderBase = current ? draftBase.current[current.rkey]?.cid : undefined;
  const doMove = async (to: string | null) => {
    if (!session || !canWrite || !current || current.readOnly) return;
    const rkey = current.rkey;
    // A move is already running. A second one would write a duplicate.
    if (deletingRef.current.has(rkey)) return;
    const heldBase = held.base(rkey);
    if (heldBase !== undefined && heldBase !== JSON.stringify(draftOf(draftBase.current[rkey] ?? current))) {
      setError({ text: changedElsewhere("event").message });
      return;
    }
    const event = applyDraft(current, draft ?? draftOf(current));
    // A draft with no edits over the record moves the record as it is now.
    // Otherwise the draft may be older than a refetched record, so the move
    // checks against the version the draft was built from.
    const clean = !draft || JSON.stringify(draftOf(event)) === JSON.stringify(draftOf(current));
    const built = clean ? current.cid : renderBase;
    const why = draftProblem(draft ?? draftOf(current));
    if (why) {
      setError({ text: why });
      return;
    }
    if (saveTimer.current) clearTimeout(saveTimer.current);
    deletingRef.current.add(rkey);
    setError(null);
    try {
      await queue(rkey, async () => {
        // The version the payload was built from, and saves of this same
        // payload over it that were still queued. Read after those saves.
        const seen = movableVersions(built, wrote.current.get(rkey) ?? [], (w) =>
          sameMoveContent(eventRecord(w), eventRecord(event)),
        );
        await moveEvent(session.did, event, calendar, to, seen);
      });
      // The draft moved with it.
      held.drop(rkey);
      setRemoved((r) => new Set(r).add(rkey));
      refresh();
      refreshMounts();
      // Refetch the target calendar before showing it, since its cache
      // doesn't have the event yet.
      if (to) refreshCalendar(to);
      onPick(to);
    } catch (err) {
      deletingRef.current.delete(rkey);
      refresh();
      // The copy may already exist, so refetch the target calendar too.
      if (to) refreshCalendar(to);
      setError(failure("Couldn't move the event. If it shows in both calendars, delete one.", err));
    }
  };

  // ---- render -------------------------------------------------------------
  const dayEvents = eventsByDay.get(selected) ?? eventsOn(events, selected);
  /** Tasks due that day and still open in the space. Local checks show until the refetch. */
  const dueTasks = fetchedTasks
    .filter((t) => t.due === selected && !t.done)
    .map((t) => taskOverlay[t.rkey] ?? t);
  const journalEntry = journalByDay.get(selected);
  /** Whether the journal's first line is shown. Resets on day change. */
  const [peek, setPeek] = useState(false);
  useEffect(() => setPeek(false), [selected]);
  const near = nearLabel(selected, today);
  const onToday = month === monthOf(todayKey) && selected === todayKey;
  const createdAt = current ? dateOf(current.createdAt) : null;
  const editedAt = current?.updatedAt ? dateOf(current.updatedAt) : null;

  const title = (
    <>
      <span className="text-[12.5px] font-semibold text-ink">Calendar</span>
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
      label="Calendar"
      title={title}
      level="app"
      icon={<CalendarIcon size={13} />}
      uri={
        current && space && session
          ? (() => {
              const where = current.space ?? space;
              const who = current.author ?? session.did;
              const value = `${where}/${who}/${EVENT_COLLECTION}/${current.recordRkey ?? current.rkey}`;
              return { value, href: atprotoAtUrl(value) };
            })()
          : undefined
      }
      onClose={() => void closeWindowSaved(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to see your calendar.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <>
          {/* Toolbar */}
          <div className="flex min-h-[42px] shrink-0 flex-wrap items-center gap-1 border-b border-line px-2 py-1">
            <button
              type="button"
              className="os-icon-btn"
              aria-label="Previous month"
              title="Previous month"
              onClick={() => setMonth(shiftMonth(month, -1))}
            >
              <BackIcon size={12} />
            </button>
            <button
              type="button"
              className="os-icon-btn"
              aria-label="Next month"
              title="Next month"
              onClick={() => setMonth(shiftMonth(month, 1))}
            >
              <BackIcon size={12} className="rotate-180" />
            </button>
            <span className="ml-1 text-[13px] font-semibold text-ink">{monthLabel(month)}</span>
            <button
              type="button"
              className="os-btn-quiet ml-1 !py-1"
              disabled={onToday}
              onClick={() => openDay(todayKey, false)}
            >
              today
            </button>
            <span className="flex-1" />
            <button
              type="button"
              className="os-btn-quiet !py-1 flex min-w-0 items-center gap-1 text-left"
              aria-haspopup="menu"
              title="Choose a calendar"
              onClick={(e) =>
                pickerMenu.open(e, [
                  { label: "My calendar", onSelect: () => pick(null), disabled: !calendar },
                  ...calendarList.map((c, i) => ({
                    label: labelFor(c),
                    onSelect: () => pick(c.mount.space),
                    disabled: c.mount.space === calendar,
                    sep: i === 0,
                  })),
                  { label: "New shared calendar…", onSelect: () => setSheet("new"), disabled: !canCreateShared, sep: true },
                ])
              }
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {view ? breakAtDots(labelFor(view)) : calendar ? "Shared calendar" : "My calendar"}
              </span>
              <ChevronDownIcon size={10} className="shrink-0" />
            </button>
            {view && (
              <button
                type="button"
                className="os-icon-btn"
                aria-label="People in this calendar"
                title="People in this calendar"
                onClick={() => setSheet("people")}
              >
                <UsersIcon size={13} />
              </button>
            )}
            <button type="button" className="os-btn !py-1" disabled={!canWrite || !calendarReady} onClick={focusQuick}>
              <PlusIcon size={11} />
              add event
            </button>
          </div>

          <div className="flex min-h-0 flex-1">
            {/* Month */}
            <div
              className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
                mobileView === "pane" ? "hidden @lg:flex" : "flex"
              }`}
            >
              <div className="grid shrink-0 grid-cols-7 border-b border-line" aria-hidden>
                {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
                  <span
                    key={d}
                    className="px-2 py-1 font-mono text-[9.5px] uppercase tracking-wider text-faint"
                  >
                    {d}
                  </span>
                ))}
              </div>
              {/* Each week is at least as tall as its fullest day's header and count. The month scrolls if the window is shorter. */}
              <div
                ref={gridRef}
                role="grid"
                aria-label={monthLabel(month)}
                onKeyDown={onGridKey}
                className="grid min-h-0 flex-1 grid-cols-7 grid-rows-[repeat(6,minmax(min-content,1fr))] overflow-y-auto"
              >
                {Array.from({ length: cells.length / 7 }, (_, week) => (
                  <div key={week} role="row" className="contents">
                    {cells.slice(week * 7, week * 7 + 7).map(({ day, inMonth }, w) => {
                      const i = week * 7 + w;
                      const list = eventsByDay.get(day) ?? NO_EVENTS;
                      const due = dueByDay.get(day)?.length ?? 0;
                      const journaled = journalByDay.has(day);
                      const picked = day === selected;
                      const isToday = day === todayKey;
                      return (
                        <div
                          key={day}
                          role="gridcell"
                          aria-selected={picked}
                          onClick={() => {
                            setCursor(null);
                            openDay(day);
                          }}
                          onDoubleClick={() => {
                            openDay(day);
                            focusQuick();
                          }}
                          className={`@container flex min-h-0 cursor-pointer flex-col gap-px overflow-hidden border-l-2 border-line/60 p-1 ${
                            i % 7 !== 6 ? "border-r" : ""
                          } ${i < 35 ? "border-b" : ""} ${
                            picked ? "border-l-accent bg-accent-soft" : "border-l-transparent hover:bg-hover"
                          }`}
                        >
                          {/* The day row wraps. Narrow cells show due tasks with the Tasks icon. */}
                          <div className="flex min-h-4 shrink-0 flex-wrap items-center gap-x-1">
                            <button
                              type="button"
                              aria-label={fullDate(day)}
                              aria-pressed={picked}
                              data-day={day}
                              tabIndex={day === tabDay ? 0 : -1}
                              className={`flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 font-mono text-[10.5px] leading-none ${
                                isToday
                                  ? "bg-accent font-semibold text-on-accent"
                                  : inMonth
                                    ? "text-ink"
                                    : "text-faint/60"
                              }`}
                            >
                              {Number(day.slice(8))}
                            </button>
                            {(due > 0 || journaled) && (
                              <span className="ml-auto flex items-center gap-1 text-faint">
                                {due > 0 && (
                                  <>
                                    <span className="hidden font-mono text-[9.5px] leading-none @min-[3.5rem]:inline">
                                      {due} due
                                    </span>
                                    <span
                                      className="flex @min-[3.5rem]:hidden"
                                      title={`${due} ${due === 1 ? "task" : "tasks"} due`}
                                    >
                                      <TasksIcon size={9} />
                                    </span>
                                  </>
                                )}
                                {journaled && (
                                  <span className="flex" title="Journal entry">
                                    <JournalIcon size={9} />
                                  </span>
                                )}
                              </span>
                            )}
                          </div>
                          <DayEvents list={list} calendar={calendar} onOpen={(e) => showEvent(day, e)} />
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {/* Day */}
            <div
              className={`w-full min-w-0 flex-col border-line @lg:w-[300px] @lg:shrink-0 @lg:border-l ${
                mobileView === "month" ? "hidden @lg:flex" : "flex"
              }`}
            >
              <button
                type="button"
                className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-faint @lg:hidden"
                onClick={() => {
                  flush();
                  setMobileView("month");
                }}
              >
                <BackIcon size={12} /> month
              </button>

              <div className="flex min-h-[42px] shrink-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-line px-4 py-2">
                <span className="text-[13px] font-semibold text-ink">{fullDate(selected)}</span>
                {near && <span className="font-mono text-[10px] text-faint">{near}</span>}
              </div>

              {current && (!canWrite || current.readOnly) ? (
                <>
                  <button
                    type="button"
                    className="flex shrink-0 items-center gap-1.5 px-4 py-2 text-left font-mono text-[10px] text-faint hover:text-ink"
                    onClick={closeEditor}
                  >
                    <BackIcon size={11} /> all events on this day
                  </button>
                  <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-4 pb-3">
                    <span className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere]">{current.title}</span>
                    <span className="font-mono text-[10.5px] text-mut">
                      {timeRange(current)}
                      {zoneNote(current) && ` · ${zoneNote(current)}`}
                      {current.repeat === "yearly" && " · every year"}
                    </span>
                    {current.location && (
                      <span className="text-[12px] text-ink-2 [overflow-wrap:anywhere]">{current.location}</span>
                    )}
                    {current.notes && (
                      <p className="whitespace-pre-wrap pt-1 text-[12px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
                        {current.notes}
                      </p>
                    )}
                    <p className="pt-2 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
                      {!current.author || current.author === session.did ? "you added this" : <ReadOnlyBy did={current.author} />}
                      {inLabel && <> in {breakAtDots(inLabel)}</>}
                    </p>
                    {!current.readOnly && <NoteSourceLink source={current.source} />}
                    {!calendar && current.space && (
                      <button
                        type="button"
                        className="os-link self-start cursor-pointer text-left font-mono text-[10.5px] [overflow-wrap:anywhere]"
                        onClick={() => onPick(current.space!)}
                      >
                        open {inLabel ? breakAtDots(inLabel) : "that calendar"}
                      </button>
                    )}
                    {session && current.space && (
                      <Answers
                        // Keyed by event so a pending answer or its error stays with that event.
                        key={`${current.space}/${current.author}/${current.recordRkey ?? current.rkey}`}
                        did={session.did}
                        canWrite={canWrite}
                        event={current}
                        rsvps={rsvps}
                        onChanged={refresh}
                      />
                    )}
                  </div>
                </>
              ) : current && draft ? (
                /* Editor, replacing the list */
                <>
                  <button
                    type="button"
                    className="flex shrink-0 items-center gap-1.5 px-4 py-2 text-left font-mono text-[10px] text-faint hover:text-ink"
                    onClick={closeEditor}
                  >
                    <BackIcon size={11} /> all events on this day
                  </button>
                  <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-3">
                    <Field label="title" wraps>
                      <LineField
                        value={draft.title}
                        onValue={(title) => setDraft({ ...draft, title })}
                        onBlur={flush}
                        onKeyDown={(e) => e.key === "Escape" && setError(null)}
                        aria-label="Title"
                        maxLength={EVENT_TITLE_MAX.graphemes}
                        spellCheck
                        boxClassName="min-w-0 flex-1"
                        className="os-line-bare w-full py-1 text-[12.5px]"
                      />
                    </Field>
                    <Field label="day">
                      <input
                        type="date"
                        value={draft.day}
                        onChange={(e) => setDraft({ ...draft, day: e.target.value })}
                        onBlur={flush}
                        aria-label="Day"
                        className="os-line-bare min-w-0 py-1 text-[12px]"
                      />
                      <span className="flex-1" />
                      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 font-mono text-[10px] text-mut">
                        <input
                          type="checkbox"
                          checked={draft.allDay}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              allDay: e.target.checked,
                              // Turning on times needs a start time.
                              start: e.target.checked ? draft.start : draft.start || "09:00",
                            })
                          }
                          className="accent-accent"
                        />
                        all day
                      </label>
                    </Field>
                    <Field label="repeats">
                      <label className="flex cursor-pointer items-center gap-1.5 py-1 font-mono text-[10px] text-mut">
                        <input
                          type="checkbox"
                          checked={draft.yearly}
                          onChange={(e) => setDraft({ ...draft, yearly: e.target.checked, until: e.target.checked ? "" : draft.until })}
                          className="accent-accent"
                        />
                        every year on this day
                      </label>
                    </Field>
                    {/* The until row, shown for all-day events and for events
                        that already span days, so a timed span is visible.
                        Yearly events are always one day. */}
                    {!draft.yearly && (draft.allDay || draft.until) && (
                      <Field label="until">
                        <input
                          type="date"
                          value={draft.until}
                          min={draft.day || undefined}
                          onChange={(e) => setDraft({ ...draft, until: e.target.value })}
                          onBlur={flush}
                          aria-label="Last day"
                          className="os-line-bare min-w-0 py-1 text-[12px]"
                        />
                        {draft.until ? (
                          <button
                            type="button"
                            className="os-link cursor-pointer text-[10.5px]"
                            onClick={() => setDraft({ ...draft, until: "" })}
                          >
                            clear
                          </button>
                        ) : null}
                      </Field>
                    )}
                    {!draft.allDay && (
                      <>
                        <Field label="start">
                          <input
                            type="time"
                            value={draft.start}
                            onChange={(e) => setDraft({ ...draft, start: e.target.value })}
                            onBlur={flush}
                            aria-label="Start time"
                            className="os-line-bare min-w-0 py-1 text-[12px]"
                          />
                        </Field>
                        <Field label="end">
                          <input
                            type="time"
                            value={draft.end}
                            min={draft.start || undefined}
                            onChange={(e) => setDraft({ ...draft, end: e.target.value })}
                            onBlur={flush}
                            aria-label="End time"
                            className="os-line-bare min-w-0 py-1 text-[12px]"
                          />
                          {draft.end ? (
                            <button
                              type="button"
                              className="os-link cursor-pointer text-[10.5px]"
                              onClick={() => setDraft({ ...draft, end: "" })}
                            >
                              clear
                            </button>
                          ) : null}
                        </Field>
                      </>
                    )}
                    <Field label="location" wraps>
                      <LineField
                        value={draft.location}
                        onValue={(location) => setDraft({ ...draft, location })}
                        onBlur={flush}
                        onKeyDown={(e) => e.key === "Escape" && setError(null)}
                        aria-label="Location"
                        maxLength={EVENT_LOCATION_MAX.graphemes}
                        spellCheck={false}
                        boxClassName="min-w-0 flex-1"
                        className="os-line-bare w-full py-1 text-[12.5px]"
                      />
                    </Field>
                    <div className="flex flex-col gap-1 pt-2.5">
                      <span className="font-mono text-[10px] uppercase tracking-wider text-mut">notes</span>
                      <textarea
                        value={draft.notes}
                        onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
                        onBlur={flush}
                        onKeyDown={(e) => e.key === "Escape" && setError(null)}
                        aria-label="Notes"
                        maxLength={EVENT_NOTES_MAX.graphemes}
                        rows={4}
                        className="os-line-bare w-full resize-none border-b border-line py-1 text-[12px] leading-relaxed"
                      />
                    </div>
                    <div className="pt-2"><NoteSourceLink source={current.source} /></div>
                    {session && current.space && (
                      <Answers
                        // Keyed by event so a pending answer or its error stays with that event.
                        key={`${current.space}/${current.author}/${current.recordRkey ?? current.rkey}`}
                        did={session.did}
                        canWrite={canWrite}
                        event={current}
                        rsvps={rsvps}
                        onChanged={refresh}
                      />
                    )}
                    {problem && <p className="pt-2 font-mono text-[10.5px] text-red">{problem}</p>}
                    {error && <ErrorLine className="pt-2" text={error.text} detail={error.detail} />}
                    {(problem || error) && held.has(current.rkey) && (
                      <button type="button" className="os-btn-quiet mt-2 self-start" onMouseDown={(e) => e.preventDefault()} onClick={discardDraft}>
                        discard changes
                      </button>
                    )}
                  </div>
                  <div className="flex min-h-[34px] shrink-0 flex-wrap items-center gap-2 border-t border-line px-4 py-2 font-mono text-[10px]">
                    <span className="text-faint">
                      {createdAt && <span title={createdAt.toLocaleString()}>added {ago(createdAt)}</span>}
                      {createdAt && editedAt && " · "}
                      {editedAt && <span title={editedAt.toLocaleString()}>edited {ago(editedAt)}</span>}
                    </span>
                    <span className="flex-1" />
                    {!confirmDelete && session && (calendar || calendarList.some((c) => c.access?.state === "ready")) && (
                      <button
                        type="button"
                        className="cursor-pointer text-faint underline decoration-transparent underline-offset-2 hover:text-ink hover:decoration-current"
                        onClick={(e) =>
                          pickerMenu.open(e, [
                            ...(calendar ? [{ label: "My calendar", onSelect: () => void doMove(null) }] : []),
                            // Only offer calendars that can be read now, or the moved
                            // event would be invisible.
                            ...calendarList
                              .filter((c) => c.mount.space !== calendar && c.access?.state === "ready")
                              .map((c) => ({ label: labelFor(c), onSelect: () => void doMove(c.mount.space) })),
                          ])
                        }
                      >
                        move to
                      </button>
                    )}
                    {confirmDelete ? (
                      <>
                        <span className="text-red">delete this event?</span>
                        <button
                          type="button"
                          className="os-btn-danger !py-1"
                          disabled={deleting}
                          onClick={doDelete}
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
                        delete this event
                      </button>
                    )}
                  </div>
                </>
              ) : (
                /* The day's list */
                <>
                  <div className="min-h-0 flex-1 overflow-y-auto pb-2">
                    {isLoading &&
                      [0, 1].map((i) => (
                        <div key={i} className="mx-4 my-3 h-3 animate-pulse rounded bg-panel" />
                      ))}
                    {!isLoading && loadError != null && (
                      <ErrorLine
                        className="px-4 py-2"
                        {...failure(calendar ? "Couldn't load this calendar." : "Couldn't load your calendar.", loadError)}
                        onRetry={refresh}
                      />
                    )}
                    {!isLoading && loadError == null && dayEvents.length === 0 && (
                      <p className="px-4 py-3 text-[12px] text-mut">Nothing on this day.</p>
                    )}
                    {!isLoading &&
                      dayEvents.map((e) => (
                        <button
                          key={e.rkey}
                          type="button"
                          onClick={() => openEditor(e)}
                          className="flex w-full flex-col gap-0.5 border-b border-line/60 px-4 py-2 text-left hover:bg-hover"
                        >
                          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 font-mono text-[10px] text-mut">
                            <span className="shrink-0">
                              {timeRange(e)}
                              {zoneNote(e) && ` · ${zoneNote(e)}`}
                            </span>
                            {e.repeat === "yearly" && (
                              <span className="shrink-0 text-faint">
                                every year{(occurrence(e, selected) ?? 1) > 1 ? `, ${ordinal(occurrence(e, selected)!)}` : ""}
                              </span>
                            )}
                            {isMultiDay(e) && e.start && (
                              <span className="shrink-0 text-faint">{shortTime(e.start)}</span>
                            )}
                            {e.location && <span className="min-w-0 text-faint [overflow-wrap:anywhere]">{e.location}</span>}
                          </span>
                          <span className="text-[12.5px] text-ink [overflow-wrap:anywhere]">{e.title}</span>
                        </button>
                      ))}

                    {dueTasks.length > 0 && (
                      <div className="pt-3">
                        <div className="px-4 pb-1">
                          <span className="os-glabel">tasks due</span>
                        </div>
                        {dueTasks.map((t) => (
                          <div
                            key={t.rkey}
                            className="flex items-start gap-2.5 border-b border-line/60 px-4 py-1.5 hover:bg-hover"
                          >
                            <button
                              type="button"
                              role="checkbox"
                              disabled={!canWrite}
                              aria-checked={!!t.done}
                              aria-label={t.done ? "Mark as open" : "Mark as done"}
                              onClick={() => void tick(t)}
                              className={`mt-[2px] flex size-[15px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border transition-colors ${
                                t.done
                                  ? "border-accent bg-accent-soft text-accent"
                                  : "border-line-strong text-transparent hover:border-accent hover:text-accent"
                              }`}
                            >
                              <CheckIcon size={10} strokeWidth={3} />
                            </button>
                            <button
                              type="button"
                              onClick={() => openTasksWindow(t.rkey)}
                              title="Open in Tasks"
                              className={`min-w-0 flex-1 cursor-pointer text-left text-[12.5px] leading-snug [overflow-wrap:anywhere] ${
                                t.done ? "text-mut line-through" : "text-ink"
                              }`}
                            >
                              {t.text}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Hide the journal text by default, since a calendar may be
                        shown to others and a journal is private. */}
                    {journalEntry && (
                      <div className="mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 px-4 py-1.5 font-mono text-[10px]">
                        <span className="shrink-0 text-faint">journal:</span>
                        {peek ? (
                          <span className="min-w-0 font-sans text-[12px] text-ink-2 [overflow-wrap:anywhere]">
                            {firstLineOf(journalEntry.text) || "empty"}
                          </span>
                        ) : (
                          <span className="text-mut">an entry for this day</span>
                        )}
                        <span className="flex-1" />
                        <button
                          type="button"
                          className="os-link shrink-0 cursor-pointer"
                          onClick={() => setPeek((p) => !p)}
                        >
                          {peek ? "hide" : "peek"}
                        </button>
                        <button
                          type="button"
                          className="os-link shrink-0 cursor-pointer"
                          onClick={() => openJournalWindow(selected)}
                        >
                          open
                        </button>
                      </div>
                    )}
                    {error && <ErrorLine className="px-4 pt-2" text={error.text} detail={error.detail} />}
                  </div>

                  <form onSubmit={doAdd} className="flex shrink-0 flex-col gap-1 border-t border-line px-4 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <PlusIcon size={11} className="shrink-0 text-faint" />
                      <input
                        ref={quickRef}
                        value={quick}
                        onChange={(e) => editQuick(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            editQuick("");
                            setLineError(null);
                          }
                        }}
                        aria-label="Add an event"
                        disabled={!calendarReady || !canWrite}
                        placeholder={calendarReady || isLoading ? "add an event" : "can't read this calendar"}
                        spellCheck={false}
                        className="os-line-bare w-full text-[12px]"
                      />
                    </div>
                    <p className="pl-[21px] font-mono text-[10px] text-faint">
                      {pending
                        ? `${dateLabel(pending.day, today)}${
                            pending.endDay ? ` to ${dateLabel(pending.endDay, today)}` : ""
                          } · ${timeRange({ day: pending.day, start: pending.start, end: pending.end })}${
                            pending.repeat === "yearly" ? " · every year" : ""
                          }`
                        : "Lunch with Pixel 12:30, Trip sep 24 to oct 2, Mum's birthday jan 28"}
                    </p>
                    {lineError && <ErrorLine className="pl-[21px]" text={lineError.text} detail={lineError.detail} />}
                  </form>
                </>
              )}
            </div>
          </div>

          {/* Status bar */}
          <div className="flex shrink-0 flex-wrap items-center gap-x-2 border-t border-line px-3.5 py-1.5 font-mono text-[10px] text-faint">
            <span>
              {monthCount} {monthCount === 1 ? "event" : "events"} this month
            </span>
            {view ? (
              <>
                <span>&middot;</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {view.mount.owner === session.did ? "Shared by you" : <>Shared by {breakAtDots(personName(view.mount.owner))}</>}
                  {missingNote(view) ? ` · ${missingNote(view)}` : ""}
                </span>
              </>
            ) : (
              // Only show privacy for my calendar, not a shared one that isn't listed yet.
              !calendar &&
              privacy && (
                <>
                  <span>&middot;</span>
                  <span>{privacy.label}</span>
                </>
              )
            )}
            {/* Show an error for each shared calendar that failed to load in my calendar. */}
            {!calendar &&
              incomplete.map((c) =>
                c.error != null ? (
                  <ErrorLine
                    key={c.mount.space}
                    className="basis-full"
                    {...failure(`Couldn't load ${labelFor(c)}.`, c.error)}
                    onRetry={() => refreshCalendar(c.mount.space)}
                  />
                ) : (
                  <span key={c.mount.space} className="basis-full [overflow-wrap:anywhere]">
                    {breakAtDots(labelFor(c))}: {missingNote(c)}
                  </span>
                ),
              )}
            {mountsError != null && (
              <ErrorLine
                className="basis-full"
                {...failure("Couldn't load your shared calendars.", mountsError)}
                onRetry={refreshMounts}
              />
            )}
          </div>
          {pickerMenu.element}
          {sheet === "new" && canCreateShared && (
            <NewSharedSheet
              did={session.did}
              kind="calendar"
              onClose={() => setSheet(null)}
              onCreated={(created) => {
                setSheet(null);
                refreshMounts();
                onPick(created);
              }}
            />
          )}
          {sheet === "people" && view && (
            <SharedPeopleSheet
              did={session.did}
              kind="calendar"
              space={view.mount.space}
              owner={view.mount.owner}
              name={labelFor(view)}
              onClose={() => setSheet(null)}
              onGone={() => {
                setSheet(null);
                refreshMounts();
                onPick(null);
              }}
              onChanged={refresh}
            />
          )}
        </>
      )}
    </OsWindowFrame>
  );
}
