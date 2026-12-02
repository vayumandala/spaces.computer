"use client";

/**
 * Window manager. Windows are client state on a single desktop page, not
 * routes. A link (/#at:space/…) opens the matching windows on mount, and
 * closing a window doesn't navigate.
 */

import { create } from "zustand";
import { FILE_COLLECTION } from "@/lib/spaces/home";
import type { NoteTarget } from "@/lib/spaces/notes";

export type OsWindowKind =
  | "space"
  | "folder"
  | "domain"
  | "record"
  | "info"
  | "lexicons"
  | "notes"
  | "file"
  | "drive"
  | "contacts"
  | "tasks"
  | "journal"
  | "calendar"
  | "bookmarks"
  | "console"
  | "chats"
  | "chat"
  | "invites"
  | "feedback"
  | "settings"
  | "preview"
  | "shared-folder";

export interface OsWin {
  id: string;
  kind: OsWindowKind;
  /** Domain windows only: the space-type domain (e.g. "computer.spaces.chat"). */
  domain?: string;
  spaceUri: string;
  /** Folder and record windows: the collection NSID. */
  collection?: string;
  /** Record windows only: the writer's DID and the record key. */
  author?: string;
  rkey?: string;
  /** Notes, Tasks and Calendar: increments on each pick so a repeated pick still registers. */
  pick?: number;
  /** Folder windows only: a compose-intent record to prefill the composer. */
  intent?: unknown;
  /**
   * Folder windows only: a record to select and scroll to. `n` increments
   * so revealing the same record twice still registers.
   */
  reveal?: { author: string; rkey: string; n: number };
  /** File windows: the filename, shown in the dock. */
  title?: string;
  /** Chat windows: the other person's DID. */
  peer?: string;
  /** Preview windows: the blob's media type. */
  mime?: string;
  /** Preview windows: the blob's size in bytes, if the record has it. */
  size?: number;
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  /** Fills the desktop. The stored rect is kept for restore. */
  max: boolean;
  /** Hidden from the desktop but still in the dock. */
  min?: boolean;
}

export function windowId(kind: OsWindowKind, spaceUri: string, collection?: string) {
  return collection ? `${kind}:${spaceUri}:${collection}` : `${kind}:${spaceUri}`;
}

interface WindowsState {
  wins: OsWin[];
  nextZ: number;
  /** Monotonic counter for cascade placement. */
  seq: number;
  /**
   * True during a sign-out or account switch. New windows are blocked so
   * none can pick up unsaved work after the last save check.
   */
  leaving: boolean;
  /**
   * Start leaving an account. Returns a function that ends it. Leaves can
   * overlap (a sign-out during a switch), and windows stay blocked until
   * all have ended. Calling the returned function again does nothing.
   */
  beginLeaving: () => () => void;
  openSpace: (spaceUri: string) => void;
  openFolder: (spaceUri: string, collection: string, intent?: unknown) => void;
  /** Open the record's folder with the record selected. */
  revealRecord: (spaceUri: string, author: string, collection: string, rkey: string) => void;
  openDomain: (domain: string) => void;
  openRecord: (spaceUri: string, author: string, collection: string, rkey: string) => void;
  openInfo: (spaceUri: string, author: string, collection: string, rkey: string) => void;
  openLexicons: () => void;
  /** Notes, optionally selecting a legacy home rkey or a source note. */
  openNotes: (target?: string | NoteTarget) => void;
  openDrive: () => void;
  openFile: (spaceUri: string, author: string, rkey: string, title: string) => void;
  /** Contacts, optionally selecting the contact with this DID. */
  openContacts: (subject?: string) => void;
  /**
   * Tasks, optionally selecting a task by record key. With a shared list
   * (and the task's writer), shows that list and selects the task in it.
   */
  openTasks: (rkey?: string, from?: { space: string; author?: string }) => void;
  /** Journal, optionally opening a day (YYYY-MM-DD, also the record key). */
  openJournal: (day?: string) => void;
  /**
   * Calendar, optionally showing a day (YYYY-MM-DD) or opening an event by
   * rkey. With a shared calendar (and the event's writer), shows that
   * calendar and opens the event in it.
   */
  openCalendar: (target?: string, from?: { space: string; author?: string }) => void;
  /** Bookmarks, optionally selecting a bookmark by record key. */
  openBookmarks: (rkey?: string) => void;
  /** The Console (single window). */
  openConsole: () => void;
  /** The conversation list. */
  openChats: () => void;
  /** A conversation. One window per chat space. */
  openChat: (spaceUri: string, peer: string) => void;
  /** All pending invites (single window). */
  openInvites: () => void;
  /** The feedback form, which starts a chat with the feedback account (single window). */
  openFeedback: () => void;
  /** Settings (single window). */
  openSettings: () => void;
  /** Preview a blob from a space, such as an image sent in a chat. */
  openPreview: (spaceUri: string, author: string, cid: string, title: string, mime: string, size?: number) => void;
  /** A shared folder, with files from all its members. */
  openSharedFolder: (spaceUri: string, title?: string) => void;
  close: (id: string) => void;
  /** Close every window for a space, including its files and previews. */
  closeSpace: (spaceUri: string) => void;
  closeAll: () => void;
  focus: (id: string) => void;
  move: (id: string, x: number, y: number) => void;
  resize: (id: string, w: number, h: number) => void;
  toggleMax: (id: string) => void;
  minimize: (id: string) => void;
}

/** Minimum window sizes. Resize clamps to these. */
export const MIN_SIZE: Record<OsWindowKind, { w: number; h: number }> = {
  space: { w: 400, h: 340 },
  folder: { w: 480, h: 380 },
  domain: { w: 340, h: 300 },
  record: { w: 380, h: 340 },
  info: { w: 340, h: 320 },
  lexicons: { w: 400, h: 340 },
  notes: { w: 420, h: 320 },
  file: { w: 360, h: 300 },
  drive: { w: 420, h: 320 },
  contacts: { w: 360, h: 400 },
  tasks: { w: 420, h: 380 },
  journal: { w: 420, h: 360 },
  calendar: { w: 560, h: 420 },
  bookmarks: { w: 420, h: 360 },
  console: { w: 480, h: 300 },
  chats: { w: 340, h: 360 },
  chat: { w: 340, h: 320 },
  invites: { w: 340, h: 300 },
  feedback: { w: 420, h: 420 },
  settings: { w: 400, h: 420 },
  preview: { w: 320, h: 260 },
  "shared-folder": { w: 360, h: 320 },
};

const DEFAULT_SIZE: Record<OsWindowKind, { w: number; h: number }> = {
  space: { w: 640, h: 460 },
  folder: { w: 980, h: 600 },
  domain: { w: 560, h: 400 },
  record: { w: 680, h: 620 },
  info: { w: 440, h: 540 },
  lexicons: { w: 640, h: 560 },
  notes: { w: 760, h: 560 },
  file: { w: 720, h: 560 },
  drive: { w: 780, h: 520 },
  contacts: { w: 580, h: 540 },
  tasks: { w: 720, h: 560 },
  journal: { w: 760, h: 560 },
  calendar: { w: 860, h: 600 },
  bookmarks: { w: 760, h: 520 },
  console: { w: 720, h: 460 },
  chats: { w: 400, h: 520 },
  chat: { w: 460, h: 520 },
  invites: { w: 420, h: 460 },
  feedback: { w: 520, h: 560 },
  settings: { w: 520, h: 600 },
  preview: { w: 720, h: 560 },
  "shared-folder": { w: 640, h: 520 },
};

function cascade(seq: number, kind: OsWindowKind): { x: number; y: number } {
  const step = (seq % 7) * 28;
  return kind === "space"
    ? { x: 56 + step, y: 40 + step }
    : { x: 180 + step, y: 90 + step };
}

/** Renumber z when it gets high so windows stay below overlays (dock 50, dialogs 70, menus 90). */
function capZ(s: { wins: OsWin[]; nextZ: number }): { wins: OsWin[]; nextZ: number } {
  if (s.nextZ <= 45) return s;
  const sorted = [...s.wins].sort((a, b) => a.z - b.z);
  const remap = new Map(sorted.map((w, i) => [w.id, i + 1]));
  return {
    wins: s.wins.map((w) => ({ ...w, z: remap.get(w.id)! })),
    nextZ: sorted.length + 1,
  };
}

/** State update that adds a new window, positioned and on top. */
function place(
  s: { wins: OsWin[]; nextZ: number; seq: number },
  id: string,
  kind: OsWindowKind,
  fields: Partial<OsWin>,
  cascadeKind: OsWindowKind,
): { wins: OsWin[]; nextZ: number; seq: number } {
  return {
    seq: s.seq + 1,
    ...capZ({
      wins: [
        ...s.wins,
        {
          id,
          kind,
          spaceUri: "",
          ...fields,
          ...cascade(s.seq, cascadeKind),
          ...DEFAULT_SIZE[kind],
          max: false,
          z: s.nextZ,
        },
      ],
      nextZ: s.nextZ + 1,
    }),
  };
}

/** Number of leaves in progress. See `beginLeaving`. */
let leavers = 0;

export const useWindows = create<WindowsState>((set, get) => ({
  wins: [],
  nextZ: 1,
  seq: 0,
  leaving: false,
  beginLeaving: () => {
    leavers += 1;
    set({ leaving: true });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      leavers -= 1;
      set({ leaving: leavers > 0 });
    };
  },

  openSpace: (spaceUri) => {
    if (get().leaving) return;
    const id = windowId("space", spaceUri);
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "space", { spaceUri }, "space"));
  },

  openFolder: (spaceUri, collection, intent) => {
    if (get().leaving) return;
    const id = windowId("folder", spaceUri, collection);
    const existing = get().wins.find((w) => w.id === id);
    if (existing) {
      // Pass the draft intent to the already-open folder.
      if (intent !== undefined) {
        set((s) => ({ wins: s.wins.map((w) => (w.id === id ? { ...w, intent } : w)) }));
      }
      return get().focus(id);
    }
    set((s) => place(s, id, "folder", { spaceUri, collection, intent }, "folder"));
  },

  revealRecord: (spaceUri, author, collection, rkey) => {
    if (get().leaving) return;
    get().openFolder(spaceUri, collection);
    const id = windowId("folder", spaceUri, collection);
    set((s) => ({
      wins: s.wins.map((w) =>
        w.id === id ? { ...w, reveal: { author, rkey, n: (w.reveal?.n ?? 0) + 1 } } : w,
      ),
    }));
  },

  openDomain: (domain) => {
    if (get().leaving) return;
    const id = `domain:${domain}`;
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "domain", { domain, spaceUri: "" }, "space"));
  },

  openDrive: () => {
    if (get().leaving) return;
    const id = "drive";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "drive", { spaceUri: "" }, "space"));
  },
  openSharedFolder: (spaceUri, title) => {
    if (get().leaving) return;
    const id = `shared-folder:${spaceUri}`;
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "shared-folder", { spaceUri, title }, "folder"));
  },
  openFile: (spaceUri, author, rkey, title) => {
    if (get().leaving) return;
    const id = `file:${spaceUri}/${author}/${rkey}`;
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "file", { spaceUri, author, collection: FILE_COLLECTION, rkey, title }, "folder"));
  },
  openRecord: (spaceUri, author, collection, rkey) => {
    if (get().leaving) return;
    const id = `record:${spaceUri}/${author}/${collection}/${rkey}`;
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "record", { spaceUri, author, collection, rkey }, "folder"));
  },

  openInfo: (spaceUri, author, collection, rkey) => {
    if (get().leaving) return;
    const id = `info:${spaceUri}/${author}/${collection}/${rkey}`;
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "info", { spaceUri, author, collection, rkey }, "space"));
  },

  openNotes: (target) => {
    if (get().leaving) return;
    const id = "notes";
    const existing = get().wins.find((w) => w.id === id);
    // Number each pick so picking the same note again (after viewing another)
    // reselects it instead of only focusing the window.
    const pick = (existing?.pick ?? 0) + 1;
    const selection = typeof target === "object"
      ? { spaceUri: target.spaceUri, author: target.author, collection: target.collection, rkey: target.rkey, pick }
      : { spaceUri: "", author: undefined, collection: undefined, rkey: target, pick };
    if (existing) {
      // The selection is stored on the window so the app can react to it.
      // A plain open clears it.
      set((s) => ({ wins: s.wins.map((w) => (w.id === id ? { ...w, ...selection } : w)) }));
      return get().focus(id);
    }
    set((s) => place(s, id, "notes", selection, "folder"));
  },

  openContacts: (subject) => {
    if (get().leaving) return;
    const id = "contacts";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) {
      // Like Notes: a plain open clears the selection, and each open bumps
      // `pick` so reopening the same contact or circle selects it again.
      set((s) => ({
        wins: s.wins.map((w) => (w.id === id ? { ...w, rkey: subject, pick: (w.pick ?? 0) + 1 } : w)),
      }));
      return get().focus(id);
    }
    set((s) => place(s, id, "contacts", { spaceUri: "", rkey: subject, pick: 1 }, "space"));
  },

  openTasks: (rkey, from) => {
    if (get().leaving) return;
    const id = "tasks";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) {
      // Like Notes, a plain open clears the selection.
      set((s) => ({
        wins: s.wins.map((w) =>
          w.id === id
            ? { ...w, rkey, spaceUri: from?.space ?? "", author: from?.author, pick: (w.pick ?? 0) + 1 }
            : w,
        ),
      }));
      return get().focus(id);
    }
    set((s) => place(s, id, "tasks", { spaceUri: from?.space ?? "", author: from?.author, pick: 1, rkey }, "folder"));
  },

  openJournal: (day) => {
    if (get().leaving) return;
    const id = "journal";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) {
      // Like Notes, a plain open clears the selected day.
      set((s) => ({ wins: s.wins.map((w) => (w.id === id ? { ...w, rkey: day } : w)) }));
      return get().focus(id);
    }
    set((s) => place(s, id, "journal", { spaceUri: "", rkey: day }, "folder"));
  },

  openCalendar: (target, from) => {
    if (get().leaving) return;
    const id = "calendar";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) {
      // Like Notes, a plain open clears the selected day or event.
      set((s) => ({
        wins: s.wins.map((w) =>
          w.id === id
            ? { ...w, rkey: target, spaceUri: from?.space ?? "", author: from?.author, pick: (w.pick ?? 0) + 1 }
            : w,
        ),
      }));
      return get().focus(id);
    }
    set((s) => place(s, id, "calendar", { spaceUri: from?.space ?? "", author: from?.author, pick: 1, rkey: target }, "folder"));
  },

  openBookmarks: (rkey) => {
    if (get().leaving) return;
    const id = "bookmarks";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) {
      // Like Notes, a plain open clears the selection.
      set((s) => ({ wins: s.wins.map((w) => (w.id === id ? { ...w, rkey } : w)) }));
      return get().focus(id);
    }
    set((s) => place(s, id, "bookmarks", { spaceUri: "", rkey }, "folder"));
  },
  openConsole: () => {
    if (get().leaving) return;
    const id = "console";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "console", { spaceUri: "" }, "folder"));
  },

  openChats: () => {
    if (get().leaving) return;
    const id = "chats";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "chats", { spaceUri: "" }, "space"));
  },

  openInvites: () => {
    if (get().leaving) return;
    const id = "invites";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "invites", { spaceUri: "" }, "space"));
  },

  openChat: (spaceUri, peer) => {
    if (get().leaving) return;
    const id = windowId("chat", spaceUri);
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "chat", { spaceUri, peer }, "folder"));
  },

  openSettings: () => {
    if (get().leaving) return;
    const id = "settings";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "settings", { spaceUri: "" }, "folder"));
  },

  openPreview: (spaceUri, author, cid, title, mime, size) => {
    if (get().leaving) return;
    const id = `preview:${spaceUri}/${author}/${cid}`;
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) =>
      place(s, id, "preview", {
        spaceUri,
        author,
        rkey: cid,
        title,
        mime,
        ...(size !== undefined ? { size } : {}),
      }, "folder"),
    );
  },

  openFeedback: () => {
    if (get().leaving) return;
    const id = "feedback";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "feedback", { spaceUri: "" }, "folder"));
  },

  openLexicons: () => {
    if (get().leaving) return;
    const id = "lexicons";
    const existing = get().wins.find((w) => w.id === id);
    if (existing) return get().focus(id);
    set((s) => place(s, id, "lexicons", { spaceUri: "" }, "space"));
  },

  close: (id) => set((s) => ({ wins: s.wins.filter((w) => w.id !== id) })),
  closeSpace: (spaceUri) => set((s) => ({ wins: s.wins.filter((w) => w.spaceUri !== spaceUri) })),
  closeAll: () => set({ wins: [] }),

  focus: (id) =>
    set((s) => {
      const win = s.wins.find((w) => w.id === id);
      if (!win) return s;
      // Focusing a minimized window brings it back.
      if (win.z === s.nextZ - 1 && !win.min) return s;
      return capZ({
        wins: s.wins.map((w) => (w.id === id ? { ...w, z: s.nextZ, min: false } : w)),
        nextZ: s.nextZ + 1,
      });
    }),

  move: (id, x, y) =>
    set((s) => ({
      wins: s.wins.map((w) => (w.id === id ? { ...w, x, y } : w)),
    })),

  resize: (id, w, h) =>
    set((s) => ({
      wins: s.wins.map((win) =>
        win.id === id
          ? {
              ...win,
              w: Math.max(MIN_SIZE[win.kind].w, w),
              h: Math.max(MIN_SIZE[win.kind].h, h),
            }
          : win,
      ),
    })),

  toggleMax: (id) =>
    set((s) => ({
      wins: s.wins.map((w) => (w.id === id ? { ...w, max: !w.max } : w)),
    })),

  minimize: (id) =>
    set((s) => ({
      wins: s.wins.map((w) => (w.id === id ? { ...w, min: true } : w)),
    })),
}));

// ---- close guards ----------------------------------------------------------

/**
 * A window's guard saves its unsaved work and returns a release function,
 * or false on failure. A window that locks while saving stays locked until
 * release is called, and should unlock if the signal aborts on a timeout.
 */
export type CloseGuard = (signal: AbortSignal) => Promise<false | (() => void)>;

/** How long a window's guard has to save. */
const GUARD_TIMEOUT_MS = 15_000;

/**
 * A guard that asks the person, like "Discard unsaved changes?", has no
 * time limit. Asking guards run one after another so each prompt gets its
 * own answer, and once one is refused the rest are not asked.
 */
interface GuardEntry {
  guard: CloseGuard;
  asks: boolean;
}

const closeGuards = new Map<string, GuardEntry>();

/** Register a window's guard. Returns a function that removes it. */
export function registerCloseGuard(id: string, guard: CloseGuard, options?: { asks?: boolean }): () => void {
  const entry: GuardEntry = { guard, asks: options?.asks ?? false };
  closeGuards.set(id, entry);
  return () => {
    if (closeGuards.get(id) === entry) closeGuards.delete(id);
  };
}

/** Runs a saving guard with the time limit. Returns the window id if it failed. */
async function runTimed(id: string, guard: CloseGuard, releases: (() => void)[]): Promise<string | null> {
  try {
    // A guard that never settles counts as failed, so the user can still decide.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(false);
      }, GUARD_TIMEOUT_MS);
    });
    try {
      const done = await Promise.race([guard(controller.signal), gaveUp]);
      if (!done) return id;
      releases.push(done);
      return null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return id;
  }
}

/**
 * Run the guards for the given windows (all by default). Returns the ids
 * that failed, whether the person refused a prompt, and a function that
 * releases every window that succeeded. A guard registered or replaced
 * while others run, like a composer that gets new typing during a prompt,
 * is run too.
 */
async function runGuards(ids?: string[]): Promise<{ failed: string[]; cancelled: boolean; release: () => void }> {
  const releases: (() => void)[] = [];
  const failed = new Set<string>();
  const ran = new Map<string, GuardEntry>();
  let cancelled = false;
  for (let pass = 0; pass < 5; pass++) {
    const entries = [...closeGuards].filter(
      ([id, e]) => (!ids || ids.includes(id)) && !failed.has(id) && ran.get(id) !== e,
    );
    if (entries.length === 0) break;
    for (const [id, e] of entries) ran.set(id, e);
    const timed = Promise.all(
      entries.filter(([, e]) => !e.asks).map(([id, e]) => runTimed(id, e.guard, releases)),
    );
    for (const [id, e] of entries.filter(([, x]) => x.asks)) {
      if (cancelled) {
        failed.add(id);
        continue;
      }
      try {
        const done = await e.guard(new AbortController().signal);
        if (done) releases.push(done);
        else {
          cancelled = true;
          failed.add(id);
        }
      } catch {
        failed.add(id);
      }
    }
    for (const id of await timed) if (id !== null) failed.add(id);
  }
  return { failed: [...failed], cancelled, release: () => releases.forEach((r) => r()) };
}

/** Focus the first window that failed to save. */
function showFailed(failed: string[]): void {
  if (failed.length > 0) useWindows.getState().focus(failed[0]);
}

/**
 * Save every window without closing any. `ok` is false if any failed, and
 * that window is focused showing its error. `cancelled` is true if the
 * person refused a discard prompt. Windows that saved stay locked until
 * `release` is called (call it if the user cancels).
 */
export async function saveWindows(): Promise<{ ok: boolean; cancelled: boolean; release: () => void }> {
  const { failed, cancelled, release } = await runGuards();
  showFailed(failed);
  return { ok: failed.length === 0, cancelled, release };
}

/** Save a window, then close it. Returns false if it stays open. */
export async function closeWindowSaved(id: string): Promise<boolean> {
  const { failed, release } = await runGuards([id]);
  if (failed.length > 0) {
    showFailed(failed);
    release();
    return false;
  }
  useWindows.getState().close(id);
  release();
  return true;
}

/**
 * Save and close every window. Windows that fail to save stay open, and
 * the result is false if any did. Saved windows stay locked until the whole
 * batch is decided, then close (or unlock, if opened in the meantime).
 */
export async function closeAllSaved(): Promise<boolean> {
  const open = useWindows.getState().wins.map((w) => w.id);
  const { failed, release } = await runGuards(open);
  // Close only windows that were open at the start. Ones opened meanwhile stay.
  const closing = new Set(open.filter((id) => !failed.includes(id)));
  useWindows.setState((s) => ({ wins: s.wins.filter((w) => !closing.has(w.id)) }));
  showFailed(failed);
  release();
  return failed.length === 0;
}
