"use client";

/**
 * To-do list. My tasks are computer.spaces.task records in my home space.
 * A shared list is its own space (computer.spaces.list) whose members each
 * add tasks to their own repo. In a shared list only the writer can edit a
 * task, but any member can check it off.
 */

import { changedElsewhere, Refusal } from "@/lib/spaces/errors";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  addTask,
  checkKey,
  checkTask,
  daysUntil,
  deleteTask,
  dueLabel,
  dueState,
  isUpcoming,
  isoDay,
  moveTask,
  parseQuickAdd,
  projectsOf,
  saveTask,
  taskValueForSave,
  sortTasks,
  taskUriIn,
  setTaskDone,
  uncheckTask,
  useListTasks,
  withChecks,
  type Check,
  type Priority,
  type Task,
} from "@/lib/spaces/tasks";
import { homeSpaceUri } from "@/lib/spaces/home";
import { missingNote, movableVersions, sharedSpaceOf, type OwnWrite } from "@/lib/spaces/shared";
import { relativeTime } from "@/lib/spaces/tid";
import { closeWindowSaved, type OsWin } from "@/stores/windows";
import { useHeldDrafts, useHeldGuard } from "@/lib/hooks/use-held-drafts";
import { OsWindowFrame } from "./os-window";
import { useUi } from "./ui-context";
import { atprotoAtUrl } from "./registry";
import { ErrorLine, failure, type Failure } from "./error-line";
import { sessionCanManage, sessionCanWrite } from "@/lib/spaces/scopes";
import { LineField } from "./line-field";
import { BackIcon, CheckIcon, ChevronDownIcon, PlusIcon, TasksIcon, UsersIcon } from "./icons";
import { useCtxMenu } from "./context-menu";
import { NewSharedSheet, SharedPeopleSheet, usePersonNames, useSharedLabels } from "./share-sheet";
import { useHomePrivacy } from "@/lib/hooks/use-home-privacy";
import { NoteSourceLink } from "./note-actions";
import { afterSaved } from "@/lib/quick-line";

const AUTOSAVE_MS = 600;

type View = "inbox" | "today" | "upcoming" | "completed" | `project:${string}`;

interface Draft {
  text: string;
  notes: string;
  due: string;
  priority: Priority;
  project: string;
}

/** Names a task in errors: "this task" in its own pane, otherwise its text. */
const taskNamed = (t: Task, inItsPane: boolean): string => (inItsPane ? "this task" : `"${t.text}"`);

const dateOf = (iso: string): Date | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

const draftOf = (t: Task): Draft => ({
  text: t.text,
  notes: t.notes ?? "",
  due: t.due ?? "",
  priority: t.priority,
  project: t.project ?? "",
});

/** A restored draft can predate the record this window loaded. */
function checkDraftBase(task: Task, heldBase: string | undefined): void {
  if (heldBase !== undefined && heldBase !== JSON.stringify(draftOf(task))) {
    throw changedElsewhere("task");
  }
}

/** Applies the draft to the task. Blank optional fields are removed. */
function applyDraft(t: Task, d: Draft): Task {
  const next: Task = { ...t, text: d.text.trim(), priority: d.priority };
  const notes = d.notes.trim();
  const project = d.project.trim();
  if (notes) next.notes = notes;
  else delete next.notes;
  if (d.due) next.due = d.due;
  else delete next.due;
  if (project) next.project = project;
  else delete next.project;
  return next;
}

/** The task's own done time, ignoring done-by-check. */
const ownDone = (t: Task): string | undefined => (t.doneByCheck ? undefined : t.done);

/** Whether two tasks have the same record fields. */
const sameTask = (a: Task, b: Task): boolean =>
  a.text === b.text &&
  (a.notes ?? "") === (b.notes ?? "") &&
  (a.source ?? "") === (b.source ?? "") &&
  (a.due ?? "") === (b.due ?? "") &&
  a.priority === b.priority &&
  (a.project ?? "") === (b.project ?? "") &&
  (ownDone(a) ?? "") === (ownDone(b) ?? "");

/** "Sam", "Sam and Priya", "Sam, Priya and you". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const projectOfView = (v: View): string | null =>
  v.startsWith("project:") ? v.slice("project:".length) : null;

/** p1 red, p2 amber, p3 accent. p4 is the default and isn't shown. */
const priorityTone = (p: Priority): string =>
  p === 1 ? "text-red" : p === 2 ? "text-amber" : p === 3 ? "text-accent" : "text-faint";

export function TasksWindow({ win, front }: { win: OsWin; front: boolean }) {
  // Each list gets a fresh view so unsaved typing for one list can't be
  // written into another.
  const [list, setList] = useState<string | null>(win.spaceUri || null);
  // Show a passed-in list. A task passed in without a list (from Calendar,
  // a note or a home folder) is mine, in My tasks.
  useEffect(() => {
    if (win.spaceUri) setList(win.spaceUri);
    else if (win.rkey) setList(null);
  }, [win.rkey, win.spaceUri, win.pick]);
  /** Last passed-in task that was opened. Kept here because the view remounts on every switch. */
  const followed = useRef<string | null>(null);
  return <TasksView key={list ?? "home"} win={win} front={front} list={list} onPick={setList} followed={followed} />;
}

function TasksView({
  win,
  front,
  list,
  onPick,
  followed,
}: {
  win: OsWin;
  front: boolean;
  /** The shared list shown, or null for my own tasks. */
  list: string | null;
  onPick: (list: string | null) => void;
  /** Passed-in task already opened, so switching lists doesn't open it again. */
  followed: React.RefObject<string | null>;
}) {
  const ui = useUi();

  const {
    session,
    tasks: fetched,
    checks,
    lists,
    view: listView,
    isLoading,
    error: loadError,
    refresh,
    refreshList,
    refreshMounts,
    mountsError,
  } = useListTasks(list);
  const privacy = useHomePrivacy();
  const home = session ? homeSpaceUri(session.did) : null;
  const canWrite = sessionCanWrite(session);
  const canCreateShared = canWrite && sessionCanManage(session);
  /** Where new tasks and edits are written: my home or the shown shared list. */
  const space = list ?? home;
  const me = session?.did;
  const pickerMenu = useCtxMenu();
  const [sheet, setSheet] = useState<"new" | "people" | null>(null);
  /** The list's creator, who manages its members. */
  const owner = listView?.mount.owner ?? (list ? sharedSpaceOf(list)?.authority : undefined);
  /** Everyone in the list: owner, task writers and checkers. */
  const people = useMemo(() => {
    if (!owner) return [];
    const out = new Set([owner]);
    for (const t of fetched) {
      if (t.author) out.add(t.author);
      for (const d of t.checkedBy ?? []) out.add(d);
    }
    return [...out];
  }, [owner, fetched]);
  const { nameFor } = usePersonNames(people);
  const labelFor = useSharedLabels(lists, me);
  /** One entry per list, using the oldest mount, since another client may add a second mount record. */
  const pickable = lists.filter((l, i) => lists.findIndex((m) => m.mount.space === l.mount.space) === i);
  /** An unreadable shared list takes no new tasks, since nobody could see them. */
  const listReady = !list || listView?.access?.state === "ready";
  /** Display name, with "you" for me. */
  const who = (did: string) => (did === me ? "you" : nameFor(did));
  // If the list disappears from the picker (deleted or left on another
  // device), switch to My tasks. Only after it has appeared once, since a
  // new list isn't in the picker until the home space is re-read. Ignore
  // this when the picker failed to load.
  const seenView = useRef(false);
  useEffect(() => {
    if (listView) seenView.current = true;
    else if (list && seenView.current && mountsError == null) onPick(null);
  }, [list, listView, onPick, mountsError]);

  // Today's date, checked each minute so the views update at midnight.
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
  /** Tasks added here, until the fetch includes them. */
  const [added, setAdded] = useState<Record<string, Task>>({});
  /** Tasks written here, until the fetched copy matches. */
  const [overlay, setOverlay] = useState<Record<string, Task>>({});
  /** Tasks deleted here, so a queued save can't write them back. */
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  /**
   * Versions of each task this window has listed or written. A listed
   * version that is not among them was written somewhere else.
   */
  const knownCids = useRef(new Map<string, Set<string>>());
  const know = useCallback((rkey: string, cid: string | undefined) => {
    if (!cid) return;
    const seen = knownCids.current.get(rkey);
    if (seen) seen.add(cid);
    else knownCids.current.set(rkey, new Set([cid]));
  }, []);

  useEffect(() => {
    const have = new Map(fetched.map((t) => [t.rkey, t] as const));
    /** Whether I've checked it, which the fetch may not show yet. */
    const mine = (t: Task) => !!me && !!t.checkedBy?.includes(me);
    // Read before this fetch's versions are added.
    const unseen = new Set(fetched.filter((t) => t.cid && !knownCids.current.get(t.rkey)?.has(t.cid)).map((t) => t.rkey));
    // A version listed while this window's save of the task is in flight may
    // have been written after that save landed. Leave it unseen, so it still
    // replaces this window's copy once the save's reply is in.
    for (const t of fetched) if (!writing.current.has(t.rkey)) know(t.rkey, t.cid);
    setAdded((a) => {
      const keys = Object.keys(a).filter((k) => have.has(k));
      if (keys.length === 0) return a;
      const next = { ...a };
      for (const k of keys) delete next[k];
      return next;
    });
    setOverlay((o) => {
      const keys = Object.keys(o).filter((k) => {
        const t = have.get(k);
        if (!t) return false;
        // One of my tasks was changed somewhere else after this window
        // wrote it. Keeping this window's copy would hide that change, and
        // every later save from it would be refused.
        if (!t.readOnly && !!o[k].cid && t.cid !== o[k].cid && unseen.has(k)) return true;
        // For someone else's task, only my check was written here, so
        // only compare that.
        return (t.readOnly || sameTask(t, o[k])) && mine(t) === mine(o[k]);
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
  }, [fetched, me, know]);

  const tasks = useMemo(() => {
    const seen = new Set(fetched.map((t) => t.rkey));
    const all = [...Object.values(added).filter((t) => !seen.has(t.rkey)), ...fetched];
    return sortTasks(all.filter((t) => !removed.has(t.rkey)).map((t) => overlay[t.rkey] ?? t));
  }, [fetched, added, overlay, removed]);
  /** Ref so an in-flight write reads the latest tasks, not a stale closure. */
  const tasksRef = useRef(tasks);
  useLayoutEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  // ---- the views ----------------------------------------------------------
  const [view, setView] = useState<View>("inbox");
  const projects = useMemo(() => projectsOf(tasks), [tasks]);
  const openTasks = tasks.filter((t) => !t.done);
  const doneTasks = tasks.filter((t) => t.done);
  /** Completed tasks I can delete. In a shared list, only ones I added. */
  const clearable = list ? doneTasks.filter((t) => !t.readOnly) : doneTasks;
  const inboxCount = openTasks.filter((t) => !t.project).length;
  const todayCount = openTasks.filter((t) => t.due && daysUntil(t.due, today) <= 0).length;
  const upcomingCount = openTasks.filter((t) => isUpcoming(t, today)).length;
  const viewProject = projectOfView(view);

  /** Rows for the current view, grouped under heading labels. */
  const groups = useMemo((): { label: string | null; tasks: Task[] }[] => {
    const open = tasks.filter((t) => !t.done);
    if (view === "inbox") return [{ label: null, tasks: open.filter((t) => !t.project) }];
    if (view === "today") {
      const overdue = open.filter((t) => dueState(t, today) === "overdue");
      const due = open.filter((t) => dueState(t, today) === "today");
      return [
        ...(overdue.length > 0 ? [{ label: "overdue", tasks: overdue }] : []),
        { label: overdue.length > 0 ? "today" : null, tasks: due },
      ];
    }
    if (view === "upcoming") {
      const byDay = new Map<string, Task[]>();
      for (const t of open) {
        if (!isUpcoming(t, today) || !t.due) continue;
        byDay.set(t.due, [...(byDay.get(t.due) ?? []), t]);
      }
      return [...byDay]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, list]) => ({
          label: daysUntil(day, today) > 1 ? `${dueLabel(day, today)} · ${day}` : dueLabel(day, today),
          tasks: list,
        }));
    }
    if (view === "completed") return [{ label: null, tasks: tasks.filter((t) => t.done) }];
    const name = projectOfView(view);
    return [{ label: null, tasks: open.filter((t) => t.project === name) }];
  }, [tasks, view, today]);
  const shown = groups.flatMap((g) => g.tasks);

  const empty =
    tasks.length === 0
      ? "No tasks yet."
      : view === "inbox"
        ? "Nothing in the inbox."
        : view === "today"
          ? "Nothing due today."
          : view === "upcoming"
            ? "Nothing due in the next 7 days."
            : view === "completed"
              ? "Nothing completed yet."
              : `No open tasks in #${viewProject}.`;

  // ---- selection and the detail pane --------------------------------------
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  useLayoutEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  /** On small screens, show either the list or the pane. */
  const [mobileView, setMobileView] = useState<"list" | "pane">("list");
  const [draft, setDraft] = useState<Draft | null>(null);
  /** Ref so a queued check-off can include the current typing. */
  const draftRef = useRef<{ rkey: string | null; value: Draft | null }>({ rkey: null, value: null });
  useLayoutEffect(() => {
    draftRef.current = { rkey: selected, value: draft };
  }, [selected, draft]);
  const [saving, setSaving] = useState<"idle" | "saving" | "saved">("idle");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  /** The pane's task field. Enter blurs it, and blur saves. */
  const taskField = useRef<HTMLTextAreaElement>(null);
  /** Project field focus, and the highlighted suggestion that Enter picks. */
  const [projectFocus, setProjectFocus] = useState(false);
  const [projectPick, setProjectPick] = useState(-1);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Last saved draft per task, so an unchanged draft isn't saved again. */
  const lastSaved = useRef<Record<string, string>>({});
  /** Count of in-flight writes per record. The pane isn't reset from a stale record meanwhile. */
  const writing = useRef(new Map<string, number>());
  const removedRef = useRef(removed);
  useLayoutEffect(() => {
    removedRef.current = removed;
  }, [removed]);
  /**
   * In-flight deletes. The task stays on screen with its draft until the
   * delete finishes. Saves are skipped meanwhile so a queued edit can't
   * write it back. If the delete fails, the task is still there.
   */
  const deletingRef = useRef(new Set<string>());
  /**
   * Runs one write at a time per task. A save in flight when a delete starts
   * finishes first, and a later save sees the delete and skips. Otherwise a
   * slow save could restore the record after deleteRecord removed it.
   */
  const chain = useRef<Record<string, Promise<unknown>>>({});
  /** Saves this window made per record, so a move can accept its own writes and no one else's. */
  const wrote = useRef(new Map<string, OwnWrite<Task>[]>());
  /** The record each draft opened, advanced after its own saves. */
  const draftBase = useRef<Record<string, Task | undefined>>({});
  /** The draft whose save was last refused as a conflict, per task. */
  const refusedText = useRef<Record<string, string>>({});
  const queue = useCallback(<T,>(rkey: string, run: () => Promise<T>): Promise<T> => {
    const next = (chain.current[rkey] ?? Promise.resolve()).catch(() => {}).then(run);
    chain.current[rkey] = next;
    return next;
  }, []);

  /** Unsaved typing per task, held until saved (held-drafts.ts). */
  const held = useHeldDrafts<Draft>(`tasks ${list ?? "home"}`, session?.did);
  // Keep a deleted task's dirty pane open so its draft can still be copied.
  const current = tasks.find((t) => t.rkey === selected) ??
    (selected && held.has(selected) ? draftBase.current[selected] : null);
  /** The record's draft as JSON, which is the base for typing. */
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
    // Rerun after a save, since the base is now what it wrote.
  }, [current?.rkey, current?.readOnly, canWrite, draft, held, overJson]);

  /** Saves a task's draft. True once written, or if already saved. */
  const save = useCallback(
    async (task: Task, value: Draft): Promise<boolean> => {
      if (!session || !canWrite || task.readOnly) return false;
      if (removedRef.current.has(task.rkey) || deletingRef.current.has(task.rkey)) return false;
      if (lastSaved.current[task.rkey] === JSON.stringify(value)) return true;
      // Set before the write finishes so an edit made meanwhile compares
      // against this text and gets saved next, instead of looking saved.
      const claim = JSON.stringify(value);
      const before = lastSaved.current[task.rkey];
      lastSaved.current[task.rkey] = claim;
      /**
       * Nothing was written, so the saved text is the base record's again.
       * Not the claim before this one, which may be an earlier save that
       * also failed.
       */
      const unclaim = () => {
        if (lastSaved.current[task.rkey] !== claim) return;
        lastSaved.current[task.rkey] = JSON.stringify(draftOf(draftBase.current[task.rkey] ?? task));
      };
      writing.current.set(task.rkey, (writing.current.get(task.rkey) ?? 0) + 1);
      try {
      if (!value.text.trim()) {
        // Not written. Restore lastSaved, or a refetch would treat this
        // draft as saved and replace it.
        lastSaved.current[task.rkey] = before;
        setError({ text: "Enter a task." });
        return false;
      }
      setSaving("saving");
      try {
        const written = await queue(task.rkey, async () => {
          // A delete was queued while this waited, so skip the write.
          if (removedRef.current.has(task.rkey) || deletingRef.current.has(task.rkey)) return false;
          // Only typing is saved. A pane that followed its record to a new
          // version can still be asked to save the values it showed before.
          if (!held.has(task.rkey)) return false;
          const base = draftBase.current[task.rkey] ?? task;
          checkDraftBase(base, held.base(task.rkey));
          const next = applyDraft(base, value);
          const cid = await saveTask(session.did, next, list, base);
          know(task.rkey, cid);
          if (cid) {
            next.cid = cid;
            delete next.recordValue;
            wrote.current.set(task.rkey, [...(wrote.current.get(task.rkey) ?? []).slice(-19), { cid, from: base.cid, value: next }]);
          } else {
            delete next.cid;
            next.recordValue = taskValueForSave(next, !!list);
          }
          draftBase.current[task.rkey] = next;
          held.landed(task.rkey, value, (writing.current.get(task.rkey) ?? 0) > 1, JSON.stringify(draftOf(next)));
          setOverlay((o) => ({ ...o, [task.rkey]: next }));
          return true;
        });
        if (!written) {
          // Not written, so a later flush doesn't treat this text as saved.
          unclaim();
          setSaving("idle");
          return false;
        }
        setSaving("saved");
        setError(null);
        refresh();
        return true;
      } catch (e) {
        unclaim();
        setSaving("idle");
        const open = selectedRef.current === task.rkey;
        const failed = failure(`Couldn't save ${taskNamed(task, open)}.`, e);
        // A refusal has its own text, so name the task if another one is open.
        setError(e instanceof Refusal && !open ? { text: `Couldn't save ${taskNamed(task, false)}. ${failed.text}` } : failed);
        if (e instanceof Refusal && (e.error === "RecordChanged" || e.error === "RecordDeleted")) {
          // Show the host's version, not this window's copy of an older one.
          setOverlay((o) => {
            if (!(task.rkey in o)) return o;
            const rest = { ...o };
            delete rest[task.rkey];
            return rest;
          });
          // Read it once per refused text. The read can let the typing move
          // onto the newer version, and a second refusal would only repeat.
          if (refusedText.current[task.rkey] !== claim) {
            refusedText.current[task.rkey] = claim;
            refresh();
          }
        }
        return false;
      }
      } finally {
        // A count, not a flag, since saves for one record can overlap and
        // the guard must hold until the last one finishes.
        const left = (writing.current.get(task.rkey) ?? 1) - 1;
        if (left > 0) writing.current.set(task.rkey, left);
        else writing.current.delete(task.rkey);
      }
    },
    [session, canWrite, refresh, queue, list, held, know],
  );

  // Update an untouched pane when its record changes (refetch, check-off,
  // edit from another device). Drafts with typing are left alone.
  useEffect(() => {
    if (!draft || !current) return;
    if (writing.current.has(current.rkey)) return;
    if (JSON.stringify(draft) !== lastSaved.current[current.rkey]) {
      // The typing moves onto a newer version if no editor field changed in
      // it, as when the task was checked off elsewhere. The save then keeps
      // that change.
      if (held.base(current.rkey) === JSON.stringify(draftOf(current))) draftBase.current[current.rkey] = current;
      return;
    }
    // Nothing is typed, so the next edit starts from this version, even if
    // the change is in a field the editor doesn't show.
    draftBase.current[current.rkey] = current;
    const fresh = draftOf(current);
    const json = JSON.stringify(fresh);
    if (json === lastSaved.current[current.rkey]) return;
    // Ignore differences from our own cleanup (trimmed text).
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

  // Clear the "saved" status after a moment.
  useEffect(() => {
    if (saving !== "saved") return;
    const t = setTimeout(() => setSaving("idle"), 1_600);
    return () => clearTimeout(t);
  }, [saving]);

  /** Saves pending edits right away, for when focus leaves the fields. */
  const flush = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (!draft || !current) return;
    void save(current, draft);
  }, [draft, current, save]);

  useEffect(() => {
    window.addEventListener("blur", flush);
    return () => window.removeEventListener("blur", flush);
  }, [flush]);

  /** Saves every held draft, including the open one. True when none are left. */
  const writeHeld = async (): Promise<boolean> => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    for (const [rkey, value] of held.entries()) {
      const task = tasksRef.current.find((t) => t.rkey === rkey) ?? draftBase.current[rkey];
      if (!canWrite || !task || task.readOnly) {
        held.shelve(rkey);
        continue;
      }
      // Save again even if a save is in flight, because this one is awaited.
      delete lastSaved.current[rkey];
      await save(task, value);
    }
    return held.entries().length === 0;
  };
  /** Runs writeHeld and opens the first draft that failed, showing its error. */
  const saveAll = async (): Promise<boolean> => {
    if (await writeHeld()) return true;
    const [rkey] = held.entries()[0];
    const task = tasksRef.current.find((t) => t.rkey === rkey) ?? draftBase.current[rkey];
    if (task) showTask(task);
    return false;
  };
  useHeldGuard(win.id, saveAll);
  /** Switches lists after this list's drafts are saved. */
  const pick = (to: string | null) => {
    void saveAll().then((ok) => ok && onPick(to));
  };

  // Closing an in-app window doesn't fire blur, and a forced close skips the
  // guard, so also save on unmount. A layout effect keeps the ref current.
  const writeHeldRef = useRef(writeHeld);
  useLayoutEffect(() => {
    writeHeldRef.current = writeHeld;
  });
  useEffect(() => () => void writeHeldRef.current(), []);

  // Close the detail pane when its task leaves the view (checked off in
  // Inbox, moved to another project). Pending edits are saved first.
  useEffect(() => {
    if (!selected || shown.some((t) => t.rkey === selected)) return;
    // Unsaved typing keeps the pane, with any save error, until it is saved
    // or discarded. Autosave runs again when the record changes.
    if (held.has(selected)) return;
    flush();
    setSelected(null);
    setDraft(null);
    setMobileView("list");
    // flush changes every render, so it is left out of the deps.
  }, [selected, shown]);

  const openTask = (t: Task, flip = true) => {
    // Already open. Keep the draft, which is newer than the record.
    if (t.rkey === selected) {
      if (flip) setMobileView("pane");
      return;
    }
    flush();
    const kept = held.has(t.rkey);
    const saved = draftOf(t);
    const opened = canWrite && !t.readOnly ? held.kept(t.rkey, saved, { keepOnConflict: true }) ?? saved : saved;
    // A held draft stays unsaved so autosave writes it.
    if (!kept) lastSaved.current[t.rkey] = JSON.stringify(saved);
    if (!kept || !draftBase.current[t.rkey]) draftBase.current[t.rkey] = t;
    setSelected(t.rkey);
    setDraft(opened);
    setSaving("idle");
    setConfirmDelete(false);
    setError(null);
    // The previous pane may have closed without its project field firing
    // blur, so reset the focus state.
    setProjectFocus(false);
    if (flip) setMobileView("pane");
  };

  /** Opens a task in a view that lists it. */
  const showTask = (t: Task) => {
    setView(t.done ? "completed" : t.project ? `project:${t.project}` : "inbox");
    openTask(t);
  };
  /**
   * Discards the held draft and restores the saved task. The button doesn't
   * take focus, because the field's blur would save the draft.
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

  // When opened from a folder with a task picked, open it once the list
  // loads, in a view that shows it. Each pick is a new target, so picking
  // the same task again opens it again.
  const target = win.rkey ? `${win.pick ?? 0} ${win.spaceUri} ${win.rkey}` : null;
  useEffect(() => {
    if (!win.rkey || !target) {
      followed.current = null;
      return;
    }
    if (followed.current === target) return;
    // For another list, which opens it once shown.
    if ((win.spaceUri || null) !== list) return;
    // With a writer, match by record key and writer, since others' tasks use
    // a view key and one of mine may share the record key.
    const hit = tasks.find((t) =>
      win.author ? (t.recordRkey ?? t.rkey) === win.rkey && t.author === win.author : t.rkey === win.rkey,
    );
    if (!hit) return;
    followed.current = target;
    showTask(hit);
    // openTask changes every render, so it is left out of the deps.
  }, [target, tasks]);

  /**
   * Refetch when the tab regains focus, since changes from elsewhere don't
   * arrive if the syncer is unreachable.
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

  // ---- the quick-add line -------------------------------------------------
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
  /** Errors from the add line and list-wide actions, shown under the input. */
  const [lineError, setLineError] = useState<Failure | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  /** What Enter would add: the parsed line, with the view filling gaps. */
  const pending = useMemo(() => {
    if (!quick.trim()) return null;
    const parsed = parseQuickAdd(quick, today);
    return {
      ...parsed,
      due: parsed.due ?? (view === "today" ? todayKey : undefined),
      project: parsed.project ?? viewProject ?? undefined,
    };
  }, [quick, today, todayKey, view, viewProject]);

  const switchView = (v: View) => {
    flush();
    setView(v);
    setSelected(null);
    setDraft(null);
    setConfirmClear(false);
    setLineError(null);
    setMobileView("list");
  };

  const doAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !canWrite || !listReady || !pending || addingRef.current) return;
    if (!pending.text) {
      setLineError({ text: "Enter a task." });
      return;
    }
    const submittedAt = quickEdits.current;
    addingRef.current = true;
    setAdding(true);
    setLineError(null);
    try {
      const { rkey, cid, createdAt } = await addTask(session.did, {
        text: pending.text,
        due: pending.due,
        priority: pending.priority,
        project: pending.project,
      }, list);
      const t: Task = {
        rkey,
        text: pending.text,
        ...(pending.due ? { due: pending.due } : {}),
        priority: pending.priority ?? 4,
        ...(pending.project ? { project: pending.project } : {}),
        createdAt,
        ...(cid ? { cid } : {}),
        ...(list
          ? { space: list, author: session.did, recordRkey: rkey, ...(listView ? { listName: listView.name } : {}) }
          : {}),
      };
      setAdded((a) => ({ ...a, [rkey]: t }));
      setQuick((q) => afterSaved(q, quickEdits.current, submittedAt));
      refresh();
    } catch (err) {
      setLineError(failure("Couldn't add the task.", err));
      refresh();
    } finally {
      addingRef.current = false;
      setAdding(false);
    }
  };

  // ---- check off and delete -----------------------------------------------
  /** Completes or reopens a task. The error shows where the action came from. */
  const tick = async (t: Task, fromPane = false) => {
    if (!session || !canWrite) return;
    if (list) return tickShared(t, fromPane);
    const before = overlay[t.rkey];
    const guess: Task = { ...t };
    if (t.done) delete guess.done;
    else guess.done = new Date().toISOString();
    // Update the row first with a guessed time. The written time replaces
    // it, so the overlay can be dropped once the fetch matches.
    setOverlay((o) => ({ ...o, [t.rkey]: guess }));
    setError(null);
    try {
      const written = await queue(t.rkey, async () => {
        if (deletingRef.current.has(t.rkey) || removedRef.current.has(t.rkey)) return null;
        // Only change done, on the latest copy of the record, since the
        // window's copy may predate an edit made elsewhere. Unsaved typing is
        // left for the editor to save. The direction comes from `t`, because
        // the row already shows the guess.
        const base = tasksRef.current.find((x) => x.rkey === t.rkey) ?? t;
        const written = await setTaskDone(session.did, base, !t.done);
        know(t.rkey, written.cid);
        const original = draftBase.current[t.rkey];
        if (original && JSON.stringify(draftOf(original)) === JSON.stringify(draftOf(written))) {
          draftBase.current[t.rkey] = written;
        }
        return written;
      });
      // A delete was queued meanwhile and nothing was written, so restore
      // the row.
      if (!written) {
        setOverlay((o) => {
          const next = { ...o };
          if (before) next[t.rkey] = before;
          else delete next[t.rkey];
          return next;
        });
        return;
      }
      setOverlay((o) => ({ ...o, [t.rkey]: written }));
      refresh();
    } catch (err) {
      setOverlay((o) => {
        const next = { ...o };
        if (before) next[t.rkey] = before;
        else delete next[t.rkey];
        return next;
      });
      const failed = failure(
        `Couldn't mark ${taskNamed(t, fromPane && selectedRef.current === t.rkey)} as ${t.done ? "open" : "done"}.`,
        err,
      );
      if (fromPane) setError(failed);
      else setLineError(failed);
    }
  };

  /** "Only Sam can uncheck it." */
  const stillDone = (dids: string[]): Failure => {
    const names = joinNames(dids.map(nameFor));
    return { text: `Only ${names} can uncheck it.` };
  };

  /**
   * Checks off a task in a shared list. My own tasks use their done field,
   * as at home. Others' tasks get a check record in my repo. Unchecking
   * only removes mine. Other people's checks, and a writer's own done
   * field, stay, and the message says whose they are.
   */
  const tickShared = async (t: Task, fromPane: boolean) => {
    if (!session || !list) return;
    const author = t.author ?? session.did;
    const rkey = t.recordRkey ?? t.rkey;
    const say = fromPane ? setError : setLineError;
    const on = checks.get(taskUriIn(list, author, rkey)) ?? [];
    const others = on.filter((c) => c.author !== session.did);
    /** My check as fetched, for its key. The row shows whether it's on. */
    const myCheck = on.find((c) => c.author === session.did);
    const checkedByMe = !!t.checkedBy?.includes(session.did);
    const own = !!ownDone(t);
    /** People whose checks or done field keep it done after I uncheck. */
    const keepers = [...new Set([...(t.readOnly && own ? [author] : []), ...others.map((c) => c.author)])];
    setError(null);
    if (!fromPane) setLineError(null);
    if (t.done && !checkedByMe && (t.readOnly || !own)) {
      // I have nothing on it to remove.
      if (keepers.length > 0) say(stillDone(keepers));
      return;
    }
    const at = new Date().toISOString();
    /** My own task with its done field after this check-off. */
    const afterTick = (base: Task): Task => {
      const next: Task = { ...base };
      delete next.doneByCheck;
      if (t.done) delete next.done;
      else next.done = at;
      return next;
    };
    const guessed: Check[] =
      !t.done && t.readOnly
        ? [
            {
              rkey: checkKey(author, rkey),
              keys: [checkKey(author, rkey)],
              author: session.did,
              task: taskUriIn(list, author, rkey),
              createdAt: at,
            },
          ]
        : [];
    const before = overlay[t.rkey];
    const putBack = () =>
      setOverlay((o) => {
        const next = { ...o };
        if (before) next[t.rkey] = before;
        else delete next[t.rkey];
        return next;
      });
    // Update the row first, then write.
    setOverlay((o) => ({ ...o, [t.rkey]: withChecks(t.readOnly ? t : afterTick(t), [...others, ...guessed]) }));
    try {
      const written = await queue(t.rkey, async () => {
        if (deletingRef.current.has(t.rkey) || removedRef.current.has(t.rkey)) return null;
        let task = t;
        if (!t.readOnly) {
          // Only change done, on the latest copy of the record (see tick).
          // Unsaved typing is left for the editor.
          const base = tasksRef.current.find((x) => x.rkey === t.rkey) ?? t;
          task = afterTick(base);
          // If only my check made it done, its own field is already clear.
          if (!t.done || own) {
            const written = await setTaskDone(session.did, base, !t.done, list);
            know(t.rkey, written.cid);
            task = { ...written };
            delete task.doneByCheck;
            const original = draftBase.current[t.rkey];
            if (original && JSON.stringify(draftOf(original)) === JSON.stringify(draftOf(task))) {
              draftBase.current[t.rkey] = task;
            }
          }
        }
        const mine = !t.done && t.readOnly ? [await checkTask(session.did, list, { author, rkey })] : [];
        if (t.done && checkedByMe) await uncheckTask(session.did, list, { author, rkey }, myCheck);
        return withChecks(task, [...others, ...mine]);
      });
      // A delete was queued meanwhile, so nothing was written.
      if (!written) {
        putBack();
        return;
      }
      setOverlay((o) => ({ ...o, [t.rkey]: written }));
      if (t.done && keepers.length > 0) say(stillDone(keepers));
      refresh();
    } catch (err) {
      putBack();
      say(
        failure(
          `Couldn't mark ${taskNamed(t, fromPane && selectedRef.current === t.rkey)} as ${t.done ? "open" : "done"}.`,
          err,
        ),
      );
      // One of the two writes may have succeeded, so refresh.
      refresh();
    }
  };

  const doDelete = async () => {
    if (!session || !canWrite || !current || current.readOnly) return;
    const task = current;
    const rkey = task.rkey;
    setDeleting(true);
    setError(null);
    try {
      // Mark as deleting first so a queued save can't write it back.
      if (saveTimer.current) clearTimeout(saveTimer.current);
      deletingRef.current.add(rkey);
      await queue(rkey, () => deleteTask(session.did, rkey, list));
      held.drop(rkey);
      setRemoved((r) => new Set(r).add(rkey));
      setAdded((a) => {
        if (!(rkey in a)) return a;
        const next = { ...a };
        delete next[rkey];
        return next;
      });
      // Keep any other task opened during the delete.
      if (selectedRef.current === rkey) {
        setSelected(null);
        setDraft(null);
        setMobileView("list");
      }
      setConfirmDelete(false);
      refresh();
    } catch (err) {
      // The task stays editable. If the delete went through and only the
      // response was lost, the refresh removes it.
      deletingRef.current.delete(rkey);
      refresh();
      setError(failure(`Couldn't delete ${taskNamed(task, selectedRef.current === rkey)}.`, err));
    } finally {
      setDeleting(false);
    }
  };

  const clearCompleted = async () => {
    if (!session || !canWrite) return;
    const targets = clearable.map((t) => t.rkey);
    setClearing(true);
    setLineError(null);
    // Save pane edits first. The flush queues the save, and each delete is
    // marked only when its turn comes, after that save.
    flush();
    const failed: string[] = [];
    /** Errors from failed deletes, in order. The message shows the first. */
    const errors: unknown[] = [];
    await Promise.all(
      targets.map(async (rkey) => {
        try {
          await queue(rkey, () => {
            deletingRef.current.add(rkey);
            return deleteTask(session.did, rkey, list);
          });
        } catch (err) {
          failed.push(rkey);
          errors.push(err);
          deletingRef.current.delete(rkey);
        }
      }),
    );
    if (failed.length > 0) {
      setLineError(
        failure(
          failed.length === targets.length
            ? "Couldn't delete the completed tasks."
            : `Couldn't delete ${failed.length} of ${targets.length}.`,
          errors[0],
        ),
      );
    }
    // Also remove cleared tasks from `added`, or the next refetch would bring them back.
    const cleared = targets.filter((k) => !failed.includes(k));
    for (const k of cleared) held.drop(k);
    setRemoved((r) => new Set([...r, ...cleared]));
    setAdded((a) => {
      if (!cleared.some((k) => k in a)) return a;
      const next = { ...a };
      for (const k of cleared) delete next[k];
      return next;
    });
    // Use the current selection, not the one from when the clear started.
    const open = selectedRef.current;
    if (open && cleared.includes(open)) {
      setSelected(null);
      setDraft(null);
    }
    setConfirmClear(false);
    setClearing(false);
    refresh();
  };

  /**
   * Moves the open task to another list or to My tasks by writing it there
   * and deleting it here. The view switches too, so the task stays visible.
   */
  // Read with this render's draft, since an open move menu keeps this
  // closure while the live base can move on.
  const renderBase = current ? draftBase.current[current.rkey] ?? current : undefined;
  const doMove = async (to: string | null) => {
    if (!session || !canWrite || !current || current.readOnly) return;
    if (draft && !draft.text.trim()) {
      setError({ text: "Enter a task." });
      return;
    }
    const rkey = current.rkey;
    // Skip if a move is in progress, since a second would write another copy.
    if (deletingRef.current.has(rkey)) return;
    const task = draft ? applyDraft(current, draft) : current;
    // A draft with no edits over the record moves the record as it is now.
    // Otherwise the draft may be older than a refetched record, so the move
    // checks against the version the draft was built from.
    const clean = !draft || JSON.stringify(draftOf(task)) === JSON.stringify(draftOf(current));
    const built = clean ? current.cid : renderBase?.cid;
    try {
      if (!clean && renderBase) checkDraftBase(renderBase, held.base(rkey));
    } catch (err) {
      setError(failure("Couldn't move this task.", err));
      return;
    }
    if (saveTimer.current) clearTimeout(saveTimer.current);
    deletingRef.current.add(rkey);
    setError(null);
    try {
      await queue(rkey, () => {
        // The version the payload was built from, and saves of this same
        // payload over it that were still queued. Read after those saves.
        const seen = movableVersions(built, wrote.current.get(rkey) ?? [], (w) => sameTask(w, task));
        return moveTask(session.did, task, list, to, seen);
      });
      // The draft was moved with the task.
      held.drop(rkey);
      setRemoved((r) => new Set(r).add(rkey));
      refresh();
      if (to) refreshList(to);
      onPick(to);
    } catch (err) {
      deletingRef.current.delete(rkey);
      refresh();
      // The copy may already exist, so also refresh the target list.
      if (to) refreshList(to);
      setError(
        failure(`Couldn't move ${taskNamed(task, selectedRef.current === rkey)}. If it shows in both lists, delete one.`, err),
      );
    }
  };

  /** Arrow keys move through the list when it has focus. */
  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (shown.length === 0) return;
    e.preventDefault();
    const at = shown.findIndex((t) => t.rkey === selected);
    const next =
      e.key === "ArrowDown"
        ? shown[Math.min(shown.length - 1, at + 1)]
        : shown[Math.max(0, at - 1)];
    if (next && next.rkey !== selected) openTask(next, false);
  };

  // ---- render -------------------------------------------------------------
  const navItems: { key: View; label: string; count: number }[] = [
    { key: "inbox", label: "Inbox", count: inboxCount },
    { key: "today", label: "Today", count: todayCount },
    { key: "upcoming", label: "Upcoming", count: upcomingCount },
    ...projects.map((p) => ({ key: `project:${p.name}` as View, label: `#${p.name}`, count: p.open })),
    { key: "completed", label: "Completed", count: doneTasks.length },
  ];

  const title = (
    <>
      <span className="text-[12.5px] font-semibold text-ink">Tasks</span>
    </>
  );

  const createdAt = current ? dateOf(current.createdAt) : null;
  const doneAt = current?.done ? dateOf(current.done) : null;
  /** Existing projects matching the project field, suggested while it has focus. */
  const typedProject = draft?.project.trim() ?? "";
  const projectHints = projectFocus
    ? projects.filter(
        (p) => p.name !== typedProject && p.name.toLowerCase().includes(typedProject.toLowerCase()),
      )
    : [];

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
      label="Tasks"
      title={title}
      level="app"
      icon={<TasksIcon size={13} />}
      uri={
        current && space && session
          ? (() => {
              const value = taskUriIn(
                current.space ?? space,
                current.author ?? session.did,
                current.recordRkey ?? current.rkey,
              );
              return { value, href: atprotoAtUrl(value) };
            })()
          : undefined
      }
      onClose={() => void closeWindowSaved(win.id)}
    >
      {!session ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13.5px] text-mut">
            Sign in to see your tasks.{" "}
            <button type="button" className="os-link cursor-pointer" onClick={ui.openLogin}>
              Sign in
            </button>
          </p>
        </div>
      ) : (
        <>
          {/* toolbar: list picker and people */}
          <div className="flex min-h-[42px] shrink-0 items-center gap-1 border-b border-line px-2 py-1">
            <button
              type="button"
              className="os-btn-quiet !py-1 flex min-w-0 items-center gap-1"
              aria-haspopup="menu"
              title="Choose a list"
              onClick={(e) =>
                pickerMenu.open(e, [
                  { label: "My tasks", onSelect: () => pick(null), disabled: !list },
                  ...pickable.map((l, i) => ({
                    label: labelFor(l),
                    onSelect: () => pick(l.mount.space),
                    disabled: l.mount.space === list,
                    sep: i === 0,
                  })),
                  { label: "New shared list…", onSelect: () => setSheet("new"), disabled: !canCreateShared, sep: true },
                ])
              }
            >
              <span className="min-w-0 text-left [overflow-wrap:anywhere]">
                {listView ? labelFor(listView) : list ? "Shared list" : "My tasks"}
              </span>
              <ChevronDownIcon size={10} className="shrink-0" />
            </button>
            {listView && (
              <button
                type="button"
                className="os-icon-btn"
                aria-label="People in this list"
                title="People in this list"
                onClick={() => setSheet("people")}
              >
                <UsersIcon size={13} />
              </button>
            )}
          </div>

          <div className="flex min-h-0 flex-1 flex-col @lg:flex-row">
            {/* views: chips when narrow, a sidebar from @lg. Long project lists scroll here so the task list keeps its space. */}
            <div
              className={`shrink-0 flex-wrap gap-1.5 max-h-[40%] overflow-y-auto border-b border-line px-3 py-2 @lg:hidden ${
                mobileView === "pane" && current ? "hidden" : "flex"
              }`}
            >
              {navItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`os-chip min-w-0 whitespace-normal normal-case [overflow-wrap:anywhere] ${view === item.key ? "on" : ""}`}
                  aria-current={view === item.key ? "true" : undefined}
                  onClick={() => switchView(item.key)}
                >
                  {item.label}
                  {item.count > 0 && <span className="text-faint">{item.count}</span>}
                </button>
              ))}
            </div>
            <div className="hidden w-[180px] shrink-0 flex-col overflow-y-auto border-r border-line py-2 @lg:flex">
              {navItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  aria-current={view === item.key ? "true" : undefined}
                  onClick={() => switchView(item.key)}
                  className={`flex w-full items-baseline gap-2 border-l-2 px-3 py-1.5 text-left text-[12.5px] ${
                    view === item.key
                      ? "border-l-accent bg-accent-soft text-ink"
                      : "border-l-transparent text-ink-2 hover:bg-hover"
                  } ${item.key === "completed" ? "mt-2" : ""}`}
                >
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.label}</span>
                  {item.count > 0 && (
                    <span className="shrink-0 font-mono text-[10px] text-faint">{item.count}</span>
                  )}
                </button>
              ))}
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col @2xl:flex-row">
              {/* add line and list */}
              <div
                className={`min-h-0 min-w-0 flex-1 flex-col ${
                  mobileView === "pane" && current ? "hidden @lg:flex" : "flex"
                }`}
              >
                <form
                  onSubmit={doAdd}
                  className="flex shrink-0 flex-col gap-1.5 border-b border-line px-3 py-2.5"
                >
                  <div className="flex items-center gap-2.5">
                    <PlusIcon size={11} className="shrink-0 text-faint" />
                    <input
                      value={quick}
                      onChange={(e) => editQuick(e.target.value)}
                      onKeyDown={(e) => e.key === "Escape" && setLineError(null)}
                      aria-label="Add a task"
                      disabled={!listReady || !canWrite}
                      placeholder={listReady || isLoading ? "call mom fri p1 #home" : "can't read this list"}
                      spellCheck={false}
                      className="os-line-bare w-full text-[12px]"
                    />
                  </div>
                  {pending && (pending.due || pending.priority || pending.project) && (
                    /* parsed preview before adding */
                    <div className="flex flex-wrap items-center gap-1.5 pl-[21px]">
                      {pending.due && (
                        <span className="os-chip text-accent" title={pending.due}>
                          {dueLabel(pending.due, today)}
                        </span>
                      )}
                      {pending.priority && (
                        <span className={`os-chip ${priorityTone(pending.priority)}`}>
                          p{pending.priority}
                        </span>
                      )}
                      {pending.project && (
                        <span className="os-chip min-w-0 whitespace-normal normal-case [overflow-wrap:anywhere]">
                          #{pending.project}
                        </span>
                      )}
                    </div>
                  )}
                  {lineError && (
                    <ErrorLine className="[overflow-wrap:anywhere]" text={lineError.text} detail={lineError.detail} />
                  )}
                </form>

                <div
                  role="group"
                  tabIndex={0}
                  aria-label="Task list"
                  onKeyDown={onListKey}
                  className="min-h-0 flex-1 overflow-y-auto outline-none"
                >
                  {isLoading &&
                    [0, 1, 2].map((i) => (
                      <div key={i} className="mx-3 my-3 h-3 animate-pulse rounded bg-panel" />
                    ))}
                  {!isLoading && loadError != null && (
                    <ErrorLine
                      className="px-3 py-2"
                      {...failure(list ? "Couldn't load this list." : "Couldn't load your tasks.", loadError)}
                      onRetry={refresh}
                    />
                  )}
                  {!isLoading && loadError == null && shown.length === 0 && (
                    <p className="px-3 py-3 text-[12px] leading-relaxed text-mut [overflow-wrap:anywhere]">{empty}</p>
                  )}
                  {canWrite && view === "completed" && clearable.length > 0 && (
                    <div className="flex items-center gap-2 border-b border-line/60 px-3 py-1.5 font-mono text-[10px]">
                      {confirmClear ? (
                        <>
                          <span className="text-red">
                            {list
                              ? `delete the ${clearable.length === 1 ? "one" : clearable.length} you added?`
                              : `delete ${clearable.length === 1 ? "this task" : `all ${clearable.length}`}?`}
                          </span>
                          <button
                            type="button"
                            className="os-btn-danger !py-0.5"
                            disabled={clearing}
                            onClick={clearCompleted}
                          >
                            yes
                          </button>
                          <button
                            type="button"
                            className="os-btn-quiet !py-0.5"
                            onClick={() => setConfirmClear(false)}
                          >
                            no
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="cursor-pointer text-faint underline decoration-transparent underline-offset-2 hover:text-red hover:decoration-current"
                          onClick={() => setConfirmClear(true)}
                        >
                          clear completed
                        </button>
                      )}
                    </div>
                  )}
                  {groups.map((g, gi) => (
                    <div key={g.label ?? gi}>
                      {g.label && (
                        <div className="px-3 pb-1 pt-3">
                          <span className="os-glabel">{g.label}</span>
                        </div>
                      )}
                      {g.tasks.map((t) => {
                        const isSelected = selected === t.rkey;
                        const state = dueState(t, today);
                        const dueTone = t.done
                          ? "text-faint"
                          : state === "overdue"
                            ? "text-red"
                            : state === "today"
                              ? "text-accent"
                              : "text-faint";
                        const doneAt = t.done ? dateOf(t.done) : null;
                        return (
                          <div
                            key={t.rkey}
                            className={`flex items-start gap-2.5 border-b border-l-2 border-line/60 px-3 py-2 ${
                              isSelected
                                ? "border-l-accent bg-accent-soft"
                                : "border-l-transparent hover:bg-hover"
                            }`}
                          >
                            <button
                              type="button"
                              role="checkbox"
                              disabled={!canWrite}
                              aria-checked={!!t.done}
                              aria-label={t.done ? "Mark as open" : "Mark as done"}
                              onClick={(e) => {
                                e.stopPropagation();
                                void tick(t);
                              }}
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
                              onClick={() => openTask(t)}
                              className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 text-left"
                            >
                              <span
                                className={`min-w-0 text-[12.5px] leading-snug [overflow-wrap:anywhere] ${
                                  t.done ? "text-mut line-through" : "text-ink"
                                }`}
                              >
                                {t.text}
                              </span>
                              {t.due && (
                                <span className={`os-chip ${dueTone}`} title={t.due}>
                                  {dueLabel(t.due, today)}
                                </span>
                              )}
                              {t.priority < 4 && (
                                <span className={`os-chip ${t.done ? "text-faint" : priorityTone(t.priority)}`}>
                                  p{t.priority}
                                </span>
                              )}
                              {t.project && viewProject !== t.project && (
                                <span className="os-chip min-w-0 whitespace-normal normal-case text-faint [overflow-wrap:anywhere]">
                                  #{t.project}
                                </span>
                              )}
                              {t.readOnly && t.author && (
                                <span className="min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
                                  added by {nameFor(t.author)}
                                </span>
                              )}
                              {doneAt && (
                                <span
                                  className="font-mono text-[10px] text-faint"
                                  title={doneAt.toLocaleString()}
                                >
                                  done {relativeTime(doneAt)}
                                </span>
                              )}
                              {t.checkedBy && (
                                <span className="min-w-0 font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
                                  checked off by {joinNames(t.checkedBy.map(who))}
                                </span>
                              )}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>

              {/* detail pane: beside from @2xl, below from @lg, separate view when narrow */}
              {current && draft && (
                <div
                  className={`min-h-0 min-w-0 flex-1 flex-col border-line @lg:max-h-[46%] @lg:shrink-0 @lg:grow-0 @lg:basis-[46%] @lg:border-t @2xl:max-h-none @2xl:w-[280px] @2xl:flex-none @2xl:basis-auto @2xl:border-l @2xl:border-t-0 ${
                    mobileView === "list" ? "hidden @lg:flex" : "flex"
                  }`}
                >
                  <button
                    type="button"
                    className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-faint @lg:hidden"
                    onClick={() => {
                      flush();
                      setMobileView("list");
                    }}
                  >
                    <BackIcon size={12} /> tasks
                  </button>
                  <div className="flex min-h-[34px] shrink-0 items-center gap-3 border-b border-line px-4 py-1.5">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-mut">
                      {current.done ? "completed" : "open"}
                    </span>
                    <span className="flex-1" />
                    <span className="shrink-0 font-mono text-[10px] text-faint">
                      {saving === "saving" ? "saving…" : saving === "saved" ? "saved" : ""}
                    </span>
                  </div>

                  {!canWrite || current.readOnly ? (
                    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">task</span>
                        <p className="break-words text-[12.5px] leading-snug text-ink">{current.text}</p>
                      </div>
                      {current.due && (
                        <div className="flex flex-col gap-1.5">
                          <span className="font-mono text-[10px] uppercase tracking-wider text-mut">due</span>
                          <span className="text-[12px] text-ink-2" title={current.due}>
                            {dueLabel(current.due, today)}
                          </span>
                        </div>
                      )}
                      {current.priority < 4 && (
                        <div className="flex flex-col gap-1.5">
                          <span className="font-mono text-[10px] uppercase tracking-wider text-mut">priority</span>
                          <span className={`text-[12px] ${priorityTone(current.priority)}`}>p{current.priority}</span>
                        </div>
                      )}
                      {current.project && (
                        <div className="flex flex-col gap-1.5">
                          <span className="font-mono text-[10px] uppercase tracking-wider text-mut">project</span>
                          <span className="text-[12px] text-ink-2 [overflow-wrap:anywhere]">#{current.project}</span>
                        </div>
                      )}
                      {current.notes && (
                        <div className="flex flex-col gap-1.5">
                          <span className="font-mono text-[10px] uppercase tracking-wider text-mut">notes</span>
                          <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-ink-2">
                            {current.notes}
                          </p>
                        </div>
                      )}
                      <div className="flex flex-col gap-0.5 font-mono text-[10px] text-faint">
                        <span title={createdAt?.toLocaleString()}>
                          added {createdAt ? relativeTime(createdAt) : "at an unknown time"}
                        </span>
                        {doneAt && (
                          <span title={doneAt.toLocaleString()}>completed {relativeTime(doneAt)}</span>
                        )}
                        {current.checkedBy && (
                          <span className="[overflow-wrap:anywhere]">
                            checked off by {joinNames(current.checkedBy.map(who))}
                          </span>
                        )}
                      </div>
                      {current.author && (
                        <p className="font-mono text-[10px] text-faint [overflow-wrap:anywhere]">
                          {current.author === me ? "You" : nameFor(current.author)} added this.
                        </p>
                      )}
                      {!current.readOnly && <NoteSourceLink source={current.source} />}
                      {error && (
                        <ErrorLine className="[overflow-wrap:anywhere]" text={error.text} detail={error.detail} />
                      )}
                    </div>
                  ) : (
                    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">task</span>
                        <LineField
                          ref={taskField}
                          value={draft.text}
                          onValue={(text) => setDraft({ ...draft, text })}
                          onBlur={flush}
                          onKeyDown={(e) => e.key === "Escape" && setError(null)}
                          onEnter={() => taskField.current?.blur()}
                          aria-label="Task"
                          maxLength={500}
                          spellCheck
                          className="os-line-input w-full"
                        />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">due</span>
                        <div className="flex items-center gap-3">
                          <input
                            type="date"
                            value={draft.due}
                            onChange={(e) => setDraft({ ...draft, due: e.target.value })}
                            onBlur={flush}
                            aria-label="Due day"
                            className="os-line-input min-w-0 flex-1"
                          />
                          {draft.due && (
                            <button
                              type="button"
                              className="os-link cursor-pointer text-[10.5px]"
                              onClick={() => setDraft({ ...draft, due: "" })}
                            >
                              clear
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">priority</span>
                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Priority">
                          {([1, 2, 3, 4] as Priority[]).map((p) => (
                            <button
                              key={p}
                              type="button"
                              role="radio"
                              aria-checked={draft.priority === p}
                              className={`os-chip ${draft.priority === p ? "on" : ""}`}
                              onClick={() => setDraft({ ...draft, priority: p })}
                            >
                              p{p}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">project</span>
                        <div className="relative">
                          <LineField
                            value={draft.project}
                            onValue={(project) => {
                              setDraft({ ...draft, project });
                              setProjectPick(-1);
                            }}
                            onFocus={() => setProjectFocus(true)}
                            onBlur={() => {
                              setProjectFocus(false);
                              setProjectPick(-1);
                              flush();
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                setError(null);
                                setProjectPick(-1);
                              } else if (e.key === "ArrowDown" && projectHints.length > 0) {
                                e.preventDefault();
                                setProjectPick((i) => Math.min(i + 1, projectHints.length - 1));
                              } else if (e.key === "ArrowUp" && projectHints.length > 0) {
                                e.preventDefault();
                                setProjectPick((i) => Math.max(i - 1, -1));
                              } else if (e.key === "Enter" && projectHints[projectPick]) {
                                e.preventDefault();
                                setDraft({ ...draft, project: projectHints[projectPick].name });
                                setProjectPick(-1);
                              }
                            }}
                            placeholder="none"
                            aria-label="Project"
                            aria-autocomplete="list"
                            maxLength={64}
                            spellCheck={false}
                            className="os-line-input w-full"
                          />
                          {/* matching existing projects, overlaid on the content below */}
                          {projectHints.length > 0 && (
                            <div
                              role="listbox"
                              aria-label="Projects"
                              className="absolute left-0 top-full z-10 mt-1 max-h-[160px] w-full overflow-y-auto rounded-lg border border-line bg-sheet p-1 shadow-[0_10px_28px_-14px_rgba(10,14,24,0.45)]"
                            >
                              {projectHints.map((p, i) => (
                                <button
                                  key={p.name}
                                  type="button"
                                  role="option"
                                  tabIndex={-1}
                                  aria-selected={i === projectPick}
                                  className={`block w-full rounded-md px-2 py-1 text-left font-mono text-[12px] [overflow-wrap:anywhere] ${
                                    i === projectPick ? "bg-hover text-ink" : "text-ink-2"
                                  }`}
                                  // Keep the caret in the field.
                                  onMouseDown={(e) => e.preventDefault()}
                                  onMouseEnter={() => setProjectPick(i)}
                                  onClick={() => {
                                    setDraft({ ...draft, project: p.name });
                                    setProjectPick(-1);
                                  }}
                                >
                                  #{p.name}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-mut">notes</span>
                        <textarea
                          value={draft.notes}
                          onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
                          onBlur={flush}
                          onKeyDown={(e) => e.key === "Escape" && setError(null)}
                          aria-label="Notes"
                          maxLength={5000}
                          rows={4}
                          className="os-line-input w-full resize-none leading-relaxed"
                        />
                      </div>
                      <NoteSourceLink source={current.source} />
                      <div className="flex flex-col gap-0.5 font-mono text-[10px] text-faint">
                        <span title={createdAt?.toLocaleString()}>
                          added {createdAt ? relativeTime(createdAt) : "at an unknown time"}
                        </span>
                        {doneAt && (
                          <span title={doneAt.toLocaleString()}>completed {relativeTime(doneAt)}</span>
                        )}
                        {current.checkedBy && (
                          <span className="[overflow-wrap:anywhere]">
                            checked off by {joinNames(current.checkedBy.map(who))}
                          </span>
                        )}
                      </div>
                      {error && (
                        <ErrorLine className="[overflow-wrap:anywhere]" text={error.text} detail={error.detail} />
                      )}
                      {error && held.has(current.rkey) && (
                        <button type="button" className="os-btn-quiet self-start" onMouseDown={(e) => e.preventDefault()} onClick={discardDraft}>
                          discard changes
                        </button>
                      )}
                    </div>
                  )}

                  <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-4 py-2.5 font-mono text-[10px]">
                    <button type="button" className="os-btn" disabled={!canWrite} onClick={() => void tick(current, true)}>
                      <CheckIcon size={11} />
                      {current.done ? "undo" : "done"}
                    </button>
                    <span className="flex-1" />
                    {canWrite && !current.readOnly &&
                      !confirmDelete &&
                      (list || pickable.some((l) => l.access?.state === "ready")) && (
                      <button
                        type="button"
                        className="cursor-pointer text-faint underline decoration-transparent underline-offset-2 hover:text-ink hover:decoration-current"
                        onClick={(e) =>
                          pickerMenu.open(e, [
                            ...(list ? [{ label: "My tasks", onSelect: () => void doMove(null) }] : []),
                            // Only lists that are readable now, since a task moved into an
                            // unreadable one would be invisible.
                            ...pickable
                              .filter((l) => l.mount.space !== list && l.access?.state === "ready")
                              .map((l) => ({ label: labelFor(l), onSelect: () => void doMove(l.mount.space) })),
                          ])
                        }
                      >
                        move to
                      </button>
                    )}
                    {!canWrite || current.readOnly ? null : confirmDelete ? (
                      <>
                        <span className="text-red">delete?</span>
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
                        delete
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* status bar */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-3.5 py-1.5 font-mono text-[10px] text-faint">
            <span>{openTasks.length} open</span>
            <span>&middot;</span>
            <span>{doneTasks.length} done</span>
            {owner ? (
              <>
                <span>&middot;</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {owner === session.did ? "Shared by you" : `Shared by ${nameFor(owner)}`}
                  {listView && missingNote(listView) ? ` · ${missingNote(listView)}` : ""}
                </span>
              </>
            ) : (
              privacy && (
                <>
                  <span>&middot;</span>
                  <span>{privacy.label}</span>
                </>
              )
            )}
            {mountsError != null && (
              <ErrorLine
                className="basis-full"
                {...failure("Couldn't load your shared lists.", mountsError)}
                onRetry={refreshMounts}
              />
            )}
          </div>
          {pickerMenu.element}
          {sheet === "new" && canCreateShared && (
            <NewSharedSheet
              did={session.did}
              kind="list"
              onClose={() => setSheet(null)}
              onCreated={(created) => {
                setSheet(null);
                refreshMounts();
                onPick(created);
              }}
            />
          )}
          {sheet === "people" && listView && (
            <SharedPeopleSheet
              did={session.did}
              kind="list"
              space={listView.mount.space}
              owner={listView.mount.owner}
              name={labelFor(listView)}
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
