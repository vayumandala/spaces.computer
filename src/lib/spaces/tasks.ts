"use client";

/**
 * Tasks are computer.spaces.task records keyed by TID. Personal tasks live
 * in the home space. A shared list is its own space (computer.spaces.list)
 * whose members each write tasks to their own repo and can read all of them.
 * A task is done if its own `done` is set or any check for it exists.
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import {
  useSpaceAccess,
  useSpaceContents,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { createSpaceRecord, deleteSpaceRecord, editSpaceRecord, getRecord, inRecordTurn, putSpaceRecord } from "./client";
import { getSpaceCredential, type SessionFetch } from "./credential";
import { homeSpaceUri, ownRecordThere, TASK_COLLECTION, withHomeSpace } from "./home";
import { compareInstants, recordDate } from "./tid";
import { isRecordGone, isRecordNotFound, Refusal, XrpcError } from "./errors";
import { pointerKey } from "./chat";
import { extraFields } from "./extra";
import {
  assertMoveSourceUnchanged,
  confirmCopyListed,
  fitText,
  placeMoveCopy,
  recordUriIn,
  useSharedViews,
  writeIn,
  type SharedView,
} from "./shared";
import { stripTrailingPunct } from "@/lib/plain-text";
import { normalizeSpaceUri } from "./uri";

export type Priority = 1 | 2 | 3 | 4;

export interface Task {
  rkey: string;
  text: string;
  notes?: string;
  /** The original space-record URI when this task was made from a note. */
  source?: string;
  /** The day it is due, as YYYY-MM-DD in the user's local calendar. */
  due?: string;
  priority: Priority;
  project?: string;
  /** When it was completed, as ISO datetime. Absent means open. */
  done?: string;
  createdAt: string;
  /** The shared list holding the task, if not the home space. Set by the reading hook, not taskFromRecord. */
  space?: string;
  /** The task's author, the only one who can edit it. Set with `space`. */
  author?: string;
  /** The record key in the author's repo, when `rkey` is a view key. */
  recordRkey?: string;
  /** Someone else's task. It can be checked off but not edited. */
  readOnly?: boolean;
  /** The shared list's name. */
  listName?: string;
  /** Members who checked it off, earliest first. */
  checkedBy?: string[];
  /**
   * Set when the task is done only because of a check. `done` is then the
   * first check's time and is not written back to the task record.
   */
  doneByCheck?: boolean;
  /** Fields from other clients that this app does not use, written back unchanged. */
  extra?: Record<string, unknown>;
  /** The version of the record that was read or written, when the host gave one. */
  cid?: string;
  /** Original wire value for a host that omits a CID on read or write. */
  recordValue?: unknown;
}

/** The record as written. Optional fields are included only when set. */
interface TaskValue {
  $type: string;
  text: string;
  notes?: string;
  source?: string;
  due?: string;
  priority?: Priority;
  project?: string;
  done?: string;
  createdAt: string;
}

export type DueState = "overdue" | "today" | "upcoming" | "none";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Trimmed string, or undefined if empty. */
function clean(s: string | undefined): string | undefined {
  const t = s?.trim();
  return t ? t : undefined;
}

function coercePriority(v: unknown): Priority {
  if (typeof v !== "number" || !Number.isFinite(v)) return 4;
  return Math.min(4, Math.max(1, Math.round(v))) as Priority;
}

// ---- days ------------------------------------------------------------------

/** A local calendar day as YYYY-MM-DD. */
export function isoDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Whether `s` is a valid calendar day in YYYY-MM-DD form. */
export function isDay(s: string): boolean {
  if (!DAY_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

export function addDays(d: Date, n: number): Date {
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  out.setDate(out.getDate() + n);
  return out;
}

/** Days from today to `day`. Negative if it has passed. */
export function daysUntil(day: string, today: Date): number {
  // Use UTC on the date parts so DST changes do not skew the count.
  const [y, m, d] = day.split("-").map(Number);
  const target = Date.UTC(y, m - 1, d);
  const base = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((target - base) / 86_400_000);
}

const WEEKDAY_SHORT = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/**
 * Label for a due day: "today", "tomorrow", a weekday within the next week,
 * or a date like "Sep 9" (with the year if it is not this year).
 */
export function dueLabel(day: string, today: Date): string {
  const n = daysUntil(day, today);
  if (n === 0) return "today";
  if (n === 1) return "tomorrow";
  const [y, m, d] = day.split("-").map(Number);
  if (n > 1 && n < 7) return WEEKDAY_SHORT[new Date(y, m - 1, d).getDay()];
  const date = `${MONTH_SHORT[m - 1]} ${d}`;
  return y === today.getFullYear() ? date : `${date}, ${y}`;
}

// ---- records ---------------------------------------------------------------

const TASK_FIELDS = ["$type", "text", "notes", "source", "due", "priority", "project", "done", "createdAt"] as const;

export function taskFromRecord(r: SpaceRecord): Task | null {
  if (r.collection !== TASK_COLLECTION) return null;
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<
    string,
    unknown
  >;
  if (typeof v.text !== "string" || !v.text.trim()) return null;
  const notes = typeof v.notes === "string" ? clean(v.notes) : undefined;
  const source = typeof v.source === "string" ? clean(v.source) : undefined;
  const project = typeof v.project === "string" ? clean(v.project) : undefined;
  const extra = extraFields(v, TASK_FIELDS);
  return {
    rkey: r.rkey,
    text: v.text,
    ...(notes ? { notes } : {}),
    ...(source ? { source } : {}),
    ...(typeof v.due === "string" && isDay(v.due) ? { due: v.due } : {}),
    priority: coercePriority(v.priority),
    ...(project ? { project } : {}),
    ...(typeof v.done === "string" && v.done ? { done: v.done } : {}),
    createdAt:
      typeof v.createdAt === "string"
        ? v.createdAt
        : (recordDate(r)?.toISOString() ?? ""),
    ...(extra ? { extra } : {}),
    ...(r.cid ? { cid: r.cid } : { recordValue: r.value }),
  };
}

/**
 * The record for a task, as it should be written. Blank optional fields are
 * omitted, and priority 4 is omitted because it is the default.
 */
export function taskRecord(t: Omit<Task, "rkey">): TaskValue {
  const notes = clean(t.notes);
  const source = clean(t.source);
  const project = clean(t.project);
  return {
    ...t.extra,
    $type: TASK_COLLECTION,
    text: t.text.trim(),
    ...(notes ? { notes } : {}),
    ...(source ? { source } : {}),
    ...(t.due && isDay(t.due) ? { due: t.due } : {}),
    ...(t.priority >= 1 && t.priority <= 3 ? { priority: t.priority } : {}),
    ...(project ? { project } : {}),
    ...(t.done ? { done: t.done } : {}),
    createdAt: t.createdAt || new Date().toISOString(),
  };
}

/** The lexicon's cap on a task's project. */
const PROJECT_GRAPHEMES = 64;
const PROJECT_BYTES = 640;

/**
 * A task record trimmed to the lexicon's limits, for shared lists. Writes
 * are not validated by the host and other members' apps read them. Home
 * tasks are not trimmed.
 */
export function fitTaskRecord(record: TaskValue): TaskValue {
  const out: TaskValue = { ...record, text: fitText(record.text, 500, 3000).trim() };
  const notes = record.notes && clean(fitText(record.notes, 5000, 20000));
  const project = record.project && clean(fitText(record.project, PROJECT_GRAPHEMES, PROJECT_BYTES));
  if (notes) out.notes = notes;
  else delete out.notes;
  if (project) out.project = project;
  else delete out.project;
  return out;
}

// ---- the quick-add line ----------------------------------------------------

export interface QuickAdd {
  text: string;
  due?: string;
  priority?: Priority;
  project?: string;
}

const WEEKDAYS: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

/**
 * Parse a line like "call mom tomorrow p1 #errands". The first token of
 * each kind wins. Everything else is the task text.
 */
export function parseQuickAdd(input: string, today: Date): QuickAdd {
  const words = input.trim().split(/\s+/).filter(Boolean);
  const rest: string[] = [];
  let due: string | undefined;
  let priority: Priority | undefined;
  let project: string | undefined;

  const wordAt = (i: number) => stripTrailingPunct(words[i] ?? "").toLowerCase();

  for (let i = 0; i < words.length; i++) {
    const raw = words[i];
    const word = wordAt(i);

    const p = /^p([1-4])$/.exec(word);
    if (p && priority === undefined) {
      priority = Number(p[1]) as Priority;
      continue;
    }

    const h = /^#([A-Za-z0-9_-]+)$/.exec(stripTrailingPunct(raw));
    if (h && project === undefined) {
      project = h[1];
      continue;
    }

    if (due === undefined) {
      if (word === "today") {
        due = isoDay(today);
        continue;
      }
      if (word === "tomorrow") {
        due = isoDay(addDays(today, 1));
        continue;
      }
      // Past days are allowed and show as overdue.
      if (word === "yesterday") {
        due = isoDay(addDays(today, -1));
        continue;
      }
      if (word === "last" && wordAt(i + 1) === "week") {
        due = isoDay(addDays(today, -7));
        i += 1;
        continue;
      }
      if (word === "next" && wordAt(i + 1) === "week") {
        due = isoDay(addDays(today, 7));
        i += 1;
        continue;
      }
      if (Object.hasOwn(WEEKDAYS, word)) {
        const ahead = (WEEKDAYS[word] - today.getDay() + 7) % 7;
        due = isoDay(addDays(today, ahead));
        continue;
      }
      if (
        word === "in" &&
        /^\d{1,4}$/.test(wordAt(i + 1)) &&
        /^days?$/.test(wordAt(i + 2)) &&
        Number(wordAt(i + 1)) >= 1 &&
        Number(wordAt(i + 1)) <= 3650
      ) {
        due = isoDay(addDays(today, Number(wordAt(i + 1))));
        i += 2;
        continue;
      }
      if (isDay(word)) {
        due = word;
        continue;
      }
    }

    rest.push(raw);
  }

  return {
    text: rest.join(" "),
    ...(due ? { due } : {}),
    ...(priority ? { priority } : {}),
    ...(project ? { project } : {}),
  };
}

// ---- rules -----------------------------------------------------------------

export function dueState(task: Pick<Task, "due">, today: Date): DueState {
  if (!task.due) return "none";
  const n = daysUntil(task.due, today);
  return n < 0 ? "overdue" : n === 0 ? "today" : "upcoming";
}

/** Due within the next seven days, today included. */
export function isUpcoming(task: Pick<Task, "due">, today: Date): boolean {
  if (!task.due) return false;
  const n = daysUntil(task.due, today);
  return n >= 0 && n < 7;
}

/**
 * Open tasks first, by due day (no due day last), then priority, then
 * newest. Completed tasks follow, most recently done first.
 */
export function sortTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    if (!!a.done !== !!b.done) return a.done ? 1 : -1;
    if (a.done && b.done) {
      return b.done.localeCompare(a.done) || b.createdAt.localeCompare(a.createdAt);
    }
    if (a.due !== b.due) {
      if (!a.due) return 1;
      if (!b.due) return -1;
      return a.due.localeCompare(b.due);
    }
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.createdAt.localeCompare(a.createdAt) || b.rkey.localeCompare(a.rkey);
  });
}

/** All projects used by tasks, sorted, with their open task counts. */
export function projectsOf(tasks: Task[]): { name: string; open: number }[] {
  const counts = new Map<string, number>();
  for (const t of tasks) {
    if (!t.project) continue;
    counts.set(t.project, (counts.get(t.project) ?? 0) + (t.done ? 0 : 1));
  }
  return [...counts]
    .map(([name, open]) => ({ name, open }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

// ---- reading ---------------------------------------------------------------

/** Tasks from the home space, sorted, plus the query state. */
export function useTasks() {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const space = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);

  const tasks = useMemo(() => {
    const mine: Task[] = [];
    for (const r of contents.data?.records ?? []) {
      if (r.author !== session?.did) continue;
      const t = taskFromRecord(r);
      if (t) mine.push(t);
    }
    return sortTasks(mine);
  }, [contents.data?.records, session?.did]);

  // The first add creates the home space. The contents query stays off
  // until the access query sees the space, so refresh must also refetch
  // access unless the space is ready and already lists our repo.
  const ready =
    access.data?.state === "ready" && access.data.repos.some((r) => r.did === session?.did);
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
        q.queryKey[0] === "my-spaces" ||
        (!ready && q.queryKey[0] === "space-access" && q.queryKey[2] === space),
    });
  }, [queryClient, space, ready]);

  // A missing home space is the normal first state. The first write creates it.
  const accessError =
    access.data &&
    access.data.state !== "ready" &&
    access.data.state !== "absent" &&
    access.data.state !== "no-session"
      ? access.data.error
      : null;

  return {
    session,
    access,
    contents,
    tasks,
    isLoading: access.isLoading || contents.isLoading,
    error: access.error ?? contents.error ?? accessError,
    refresh,
  };
}

/**
 * The tasks the Tasks window shows for the selected list. Null means My
 * tasks. Other people's tasks get a view key as `rkey`, and the real key
 * is kept in `recordRkey`.
 */
export function useListTasks(list: string | null) {
  const home = useTasks();
  const shared = useSharedViews("list");
  const me = home.session?.did;

  const view: SharedView | null = list ? (shared.views.find((v) => v.mount.space === list) ?? null) : null;
  // The view object is new on every render, but its records array is stable.
  const records = view?.records;
  const name = view?.name;

  /** Checks in the selected list, keyed by task URI. */
  const checks = useMemo(() => checksByTask(records ?? []), [records]);

  const tasks = useMemo(() => {
    if (!list) return home.tasks;
    const out: Task[] = [];
    for (const r of records ?? []) {
      const t = taskFromRecord(r);
      if (!t) continue;
      const mine = r.author === me;
      const placed: Task = {
        ...t,
        rkey: mine ? t.rkey : `ro~${r.author}~${t.rkey}`,
        recordRkey: t.rkey,
        space: list,
        author: r.author,
        ...(mine ? {} : { readOnly: true }),
        ...(name ? { listName: name } : {}),
      };
      // Ignore a project over the lexicon's limit (written by another
      // client). fitTaskRecord would trim it, so tasks added under it here
      // would end up in a different project.
      if (placed.project && fitText(placed.project, PROJECT_GRAPHEMES, PROJECT_BYTES) !== placed.project) {
        delete placed.project;
      }
      out.push(withChecks(placed, checks.get(taskUriIn(list, r.author, t.rkey)) ?? []));
    }
    return sortTasks(out);
  }, [list, home.tasks, records, name, me, checks]);

  const { refresh: refreshHome } = home;
  const { refresh: refreshList } = shared;
  const refreshBoth = useCallback(() => {
    refreshHome();
    if (list) refreshList(list);
  }, [refreshHome, refreshList, list]);

  return {
    session: home.session,
    tasks,
    checks,
    /** All shared lists, for the picker. */
    lists: shared.views,
    view,
    // A list not yet in the picker (just accepted or created) shows as
    // loading while the picker refetches, and as failed if that fails.
    isLoading: list
      ? (view ? view.isLoading : shared.isLoading || shared.mountsFetching) && tasks.length === 0
      : home.isLoading,
    error: list ? ((view ? view.error : shared.mountsError) ?? null) : home.error,
    // My tasks only needs the home space refreshed.
    refresh: list ? refreshBoth : refreshHome,
    /** Refresh one shared list, or all of them. */
    refreshList,
    refreshMounts: shared.refreshMounts,
    /** The error from loading the shared lists, if any. */
    mountsError: shared.mountsError,
  };
}

// ---- writing ---------------------------------------------------------------

/** Add a task, creating the home space if needed. */
export async function addTask(
  did: string,
  input: { text: string; due?: string; priority?: Priority; project?: string; notes?: string; source?: string },
  /** The shared list to add to. Defaults to the home space. */
  space?: string | null,
): Promise<{ rkey: string; cid?: string; createdAt: string }> {
  const record = taskRecord({
    text: input.text,
    notes: input.notes,
    source: input.source,
    due: input.due,
    priority: input.priority ?? 4,
    project: input.project,
    createdAt: new Date().toISOString(),
  });
  return { ...(await createTask(did, record, space)), createdAt: record.createdAt };
}

/** The writer's task record; other people's checks are separate records. */
export function taskValueForSave(task: Task, shared: boolean): TaskValue {
  const record = taskRecord(task.doneByCheck ? { ...task, done: undefined } : task);
  return shared ? fitTaskRecord(record) : record;
}

/** Return the version the writer's host acknowledged. An editor checks the record it opened. */
export async function saveTask(
  did: string,
  task: Task,
  space?: string | null,
  original?: Task,
): Promise<string | undefined> {
  if (!task.text.trim()) throw new Error("Enter a task.");
  const shared = isShared(did, space);
  const record = taskValueForSave(task, shared);
  const rkey = task.recordRkey ?? task.rkey;
  const out = await writeIn(did, space, (f, where) =>
    original
      ? editSpaceRecord(f, where, {
          author: did, collection: TASK_COLLECTION, rkey, cid: original.cid ?? null,
          value: original.recordValue ?? taskValueForSave(original, shared),
        }, record, { noun: "task" })
      : putSpaceRecord(f, { space: where, repo: did, collection: TASK_COLLECTION, rkey, record }),
  );
  return out.cid;
}

/** Whether `space` is a shared list rather than the home space. */
const isShared = (did: string, space: string | null | undefined): space is string =>
  !!space && space !== homeSpaceUri(did);

/**
 * Mark one of the user's tasks done or open. The record is re-read right
 * before the write and only `done` changes. Returns the task as written,
 * or as it is if no change was needed.
 */
export async function setTaskDone(did: string, task: Task, done: boolean, space?: string | null): Promise<Task> {
  const rkey = task.recordRkey ?? task.rkey;
  return writeIn(did, space, (f, where) => inRecordTurn({ space: where, repo: did, collection: TASK_COLLECTION, rkey }, async () => {
    let value: unknown;
    let cid: string | undefined;
    try {
      ({ value, cid } = await getRecord(f, null, { space: where, repo: did, collection: TASK_COLLECTION, rkey }));
    } catch (e) {
      if (isRecordGone(e)) throw new Refusal("The task was deleted.");
      throw e;
    }
    const latest = taskFromRecord({ collection: TASK_COLLECTION, rkey, cid: cid ?? null, value, rev: "", author: did });
    if (!latest) throw new XrpcError(502, "BadResponse", "The task could not be read.");
    // Record fields come from the fresh read. View fields (space, view
    // key) come from the task passed in.
    const { text: _t, notes: _n, source: _s, due: _d, priority: _p, project: _j, done: _o, createdAt: _c, extra: _e, cid: _v, recordValue: _raw, ...view } = task;
    const next: Task = { ...view, ...latest, rkey: task.rkey };
    if (!!latest.done === done) return next;
    // Write the record as read with only `done` changed, so nothing from
    // another client is trimmed.
    const record = { ...(value as TaskValue) };
    if (done) next.done = record.done = new Date().toISOString();
    else {
      delete next.done;
      delete record.done;
    }
    const out = await putSpaceRecord(f, { space: where, repo: did, collection: TASK_COLLECTION, rkey, record });
    if (out.cid) {
      next.cid = out.cid;
      delete next.recordValue;
    } else {
      delete next.cid;
      next.recordValue = record;
    }
    return next;
  }));
}

export async function deleteTask(did: string, rkey: string, space?: string | null): Promise<void> {
  await writeIn(
    did,
    space,
    (f, where) => {
      const at = { space: where, repo: did, collection: TASK_COLLECTION, rkey };
      // After any check-off in progress, so its write cannot bring the task back.
      return inRecordTurn(at, () => deleteSpaceRecord(f, at));
    },
    { mustRead: false },
  );
}

/**
 * Move one of the user's tasks between My tasks and a shared list, or
 * between two lists. It writes a copy under the same key, then deletes the
 * original. Stops if the source changed since `seen`. Returns the copy's key.
 */
export async function moveTask(
  did: string,
  task: Task,
  from: string | null,
  to: string | null,
  seen: readonly string[] = task.cid ? [task.cid] : [],
): Promise<string> {
  if (!task.text.trim()) throw new Error("Enter a task.");
  const shared = isShared(did, to);
  const original = task.recordRkey ?? task.rkey;
  // Same list: copying would overwrite the task and then delete it.
  const home = homeSpaceUri(did);
  if ((from ?? home) === (to ?? home)) return original;
  // Drop the note source (it points into the home space) and other
  // clients' fields, since every list member can read the record.
  const record = taskRecord(shared ? { ...task, source: undefined, extra: undefined } : task);
  // Shared lists have tighter limits. Refuse rather than trim, since the
  // trimmed text would be lost once the original is deleted.
  if (shared) {
    const fitted = fitTaskRecord(record);
    if (fitted.text !== record.text) throw new Refusal("The task is too long for a shared list.");
    if (fitted.notes !== record.notes) throw new Refusal("The notes are too long for a shared list.");
    if (fitted.project !== record.project) throw new Refusal("The project name is too long for a shared list.");
  }
  // The source as saveTask would have written it, for a task with no known version.
  const source = taskRecord(task.doneByCheck ? { ...task, done: undefined } : task);
  const move = { from, to, collection: TASK_COLLECTION, rkey: original, record, source };
  const accepted = await assertMoveSourceUnchanged(did, move, seen, "task", false);
  // A retry whose earlier try already finished.
  if (accepted === "moved") return original;
  await placeMoveCopy(did, to, TASK_COLLECTION, original, record);
  await confirmCopyListed(did, to, "You can't add to that list.");
  await assertMoveSourceUnchanged(did, move, accepted, "task", true);
  try {
    await deleteTask(did, original, from);
  } catch (e) {
    // The delete may have succeeded even if the response was lost. If the
    // original is gone the move is done. Otherwise both copies remain and
    // the error is shown.
    if (isRecordGone(e) || (await ownRecordThere(did, from, TASK_COLLECTION, original)) === false) return original;
    throw e;
  }
  return original;
}

/** Create a task record and return its key and version. */
async function createTask(
  did: string,
  record: TaskValue,
  space: string | null | undefined,
): Promise<{ rkey: string; cid?: string }> {
  const out = await writeIn(did, space, (f, where) =>
    createSpaceRecord(f, {
      space: where,
      repo: did,
      collection: TASK_COLLECTION,
      record: isShared(did, space) ? fitTaskRecord(record) : record,
    }),
  );
  const rkey = out.uri?.split("/").pop();
  if (!rkey) {
    throw new XrpcError(502, "BadResponse", "The task was saved, but no key came back. Refresh to see it.");
  }
  return { rkey, ...(out.cid ? { cid: out.cid } : {}) };
}

// ---- checks on tasks in a shared list --------------------------------------

export const CHECK_COLLECTION = "computer.spaces.check";

export interface Check {
  rkey: string;
  /**
   * All keys this author has checks for the task under, including `rkey`.
   * Another client may use a different key, and unchecking removes them all.
   */
  keys: string[];
  /** Who checked it off (the repo the check is in). */
  author: string;
  /** The task's URI inside the list space. */
  task: string;
  createdAt: string;
}

/** A task's address inside its list space. */
export function taskUriIn(space: string, author: string, rkey: string): string {
  return recordUriIn(space, author, TASK_COLLECTION, rkey);
}

/**
 * The record key for the user's check on a task, derived from the task's
 * author and key. One check per task, so checking again overwrites it.
 */
export function checkKey(taskAuthor: string, taskRkey: string): string {
  return pointerKey(taskAuthor, taskRkey);
}

/**
 * Checks in a list's records, keyed by task URI, earliest first, with one
 * entry per author. A check needs a task and a time (its createdAt, or its
 * revision's).
 */
export function checksByTask(records: SpaceRecord[]): Map<string, Check[]> {
  const out = new Map<string, Check[]>();
  for (const r of records) {
    if (r.collection !== CHECK_COLLECTION) continue;
    const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<string, unknown>;
    if (typeof v.task !== "string" || !v.task) continue;
    // Normalize alpha-era task URIs.
    const task = normalizeSpaceUri(v.task);
    const at = recordDate(r);
    if (!at) continue;
    // Store as an instant so times with zone offsets sort correctly.
    const check: Check = { rkey: r.rkey, keys: [r.rkey], author: r.author, task: task, createdAt: at.toISOString() };
    const list = out.get(task) ?? [];
    // One check per author. With two (another client's key), keep the
    // earlier one and both keys.
    const i = list.findIndex((x) => x.author === r.author);
    if (i === -1) list.push(check);
    else {
      const keys = [...new Set([...list[i].keys, r.rkey])].sort();
      list[i] = compareInstants(check.createdAt, list[i].createdAt) < 0 ? { ...check, keys } : { ...list[i], keys };
    }
    out.set(task, list);
  }
  for (const list of out.values()) list.sort((a, b) => compareInstants(a.createdAt, b.createdAt));
  return out;
}

/**
 * Apply checks to a task, replacing any applied before. If the task has no
 * `done` of its own, any check makes it done at the first check's time and
 * sets `doneByCheck`.
 */
export function withChecks(task: Task, checks: Check[]): Task {
  const next: Task = { ...task };
  delete next.checkedBy;
  delete next.doneByCheck;
  if (task.doneByCheck) delete next.done;
  if (checks.length === 0) return next;
  next.checkedBy = [...new Set(checks.map((c) => c.author))];
  if (!next.done) {
    next.done = checks.reduce((a, b) => (compareInstants(b.createdAt, a.createdAt) < 0 ? b : a)).createdAt;
    next.doneByCheck = true;
  }
  return next;
}

/**
 * Check off a task in a shared list by writing a check record to the user's
 * repo. Any member can check off any task. Returns the check as written.
 */
export async function checkTask(
  did: string,
  space: string,
  task: { author: string; rkey: string },
): Promise<Check> {
  const key = checkKey(task.author, task.rkey);
  const check: Check = {
    rkey: key,
    keys: [key],
    author: did,
    task: taskUriIn(space, task.author, task.rkey),
    createdAt: new Date().toISOString(),
  };
  // writeIn refuses if the user is no longer a member, so no orphan check is written.
  await writeIn(did, space, (f, where) =>
    putSpaceRecord(f, {
      space: where,
      repo: did,
      collection: CHECK_COLLECTION,
      rkey: check.rkey,
      record: { $type: CHECK_COLLECTION, task: check.task, createdAt: check.createdAt },
    }),
  );
  return check;
}

/**
 * Remove the user's checks from a task: every key read back (another client
 * may use a different one) plus the key checkTask writes, in case a new
 * check has not been read back yet. Other members' checks and the task's
 * own `done` are unchanged.
 */
export async function uncheckTask(
  did: string,
  space: string,
  task: { author: string; rkey: string },
  check?: Pick<Check, "rkey" | "keys">,
): Promise<void> {
  const keys = [...new Set([...(check?.keys ?? (check ? [check.rkey] : [])), checkKey(task.author, task.rkey)])];
  await writeIn(
    did,
    space,
    async (f, where) => {
      for (const rkey of keys) {
        // A missing record is fine (for example, checkTask's key when another
        // client wrote the check).
        await deleteSpaceRecord(f, { space: where, repo: did, collection: CHECK_COLLECTION, rkey }).catch((e) => {
          if (!isRecordNotFound(e)) throw e;
        });
      }
    },
    { mustRead: false },
  );
}
