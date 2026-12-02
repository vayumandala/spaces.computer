/**
 * Stored compose drafts for each chat, per account. A draft holds the
 * compose box text plus the text of every send still in flight. A send
 * that succeeds removes its text. One that fails puts it back at the start
 * of the box, in storage and in the open window if any, so closing the
 * window mid-send does not lose text.
 */

import { moveLegacySpaceKeys } from "@/lib/legacy-space-keys";

interface Stored {
  box: string;
  /** In-flight sends, by id. */
  sending: Record<string, string>;
}

export const CHAT_DRAFT_PREFIX = "os-chat-draft:";
export const draftKey = (did: string, space: string) => `${CHAT_DRAFT_PREFIX}${did}:${space}`;

/** Parses a stored draft. Anything malformed reads as empty. */
export function parseDraft(raw: string | null): Stored {
  const empty: Stored = { box: "", sending: {} };
  if (!raw) return empty;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (typeof v !== "object" || v === null) return empty;
  const o = v as { box?: unknown; sending?: unknown };
  const sending: Record<string, string> = {};
  if (typeof o.sending === "object" && o.sending !== null) {
    for (const [id, text] of Object.entries(o.sending)) {
      if (typeof text === "string" && text) sending[id] = text;
    }
  }
  return { box: typeof o.box === "string" ? o.box : "", sending };
}

/**
 * Drafts that localStorage rejected (full or disabled), kept in memory for
 * this page so a send's text can still be restored. Takes precedence over
 * the stored copy.
 */
const unstored = new Map<string, string>();

function read(key: string): Stored {
  moveLegacySpaceKeys();
  const kept = unstored.get(key);
  if (kept !== undefined) return parseDraft(kept);
  try {
    return parseDraft(localStorage.getItem(key));
  } catch {
    return parseDraft(null);
  }
}

function write(key: string, d: Stored): void {
  const raw = d.box || Object.keys(d.sending).length > 0 ? JSON.stringify(d) : null;
  try {
    if (raw) localStorage.setItem(key, raw);
    else localStorage.removeItem(key);
    unstored.delete(key);
  } catch {
    if (raw) unstored.set(key, raw);
    else unstored.delete(key);
  }
}

/** Puts a failed send's text before anything typed since. */
export function restoredText(text: string, box: string): string {
  return box && box !== text ? `${text}\n${box}` : text;
}

/** Identifies this page's sends. Sends from other pages are never settled here. */
const page = Math.random().toString(36).slice(2, 10);
let sent = 0;

const pageLock = (p: string) => `os-page:${p}`;

interface PageLocks {
  request(name: string, fn: () => Promise<unknown>): Promise<unknown>;
  query(): Promise<{ held?: { name?: string }[]; pending?: { name?: string }[] }>;
}

function pageLocks(): PageLocks | null {
  try {
    const locks = (globalThis.navigator as { locks?: PageLocks } | undefined)?.locks;
    return locks && typeof locks.request === "function" && typeof locks.query === "function" ? locks : null;
  } catch {
    return null;
  }
}

/**
 * Held while this page is open, so another page can tell an in-flight send
 * here from one whose page closed before it finished.
 */
let holding = false;
function holdPageLock(): void {
  if (holding) return;
  const locks = pageLocks();
  if (!locks) return;
  holding = true;
  void locks.request(pageLock(page), () => new Promise<never>(() => {})).catch(() => {});
}

/** A send id, unique across windows and pages. */
export function newSendId(): string {
  holdPageLock();
  return `${page}-${++sent}`;
}

/** The saved box text, without in-flight sends. */
export function readDraftBox(key: string): string {
  return read(key).box;
}

/**
 * Restores sends left by a page that closed before they finished, oldest
 * first, into the box and the open window. Sends from pages still open are
 * left alone. Without the Web Locks API, all other pages' sends are left
 * alone.
 */
export async function restoreAbandoned(key: string): Promise<void> {
  // Only consider sends stored before the query. A page that stores one
  // later may have taken its lock too late to show up.
  const candidates = Object.keys(read(key).sending).filter((id) => !id.startsWith(`${page}-`));
  if (candidates.length === 0) return;
  const locks = pageLocks();
  if (!locks) return;
  let open: Set<string>;
  try {
    const q = await locks.query();
    open = new Set([...(q.held ?? []), ...(q.pending ?? [])].map((l) => l.name ?? ""));
  } catch {
    return;
  }
  const d = read(key);
  const gone = candidates
    .filter((id) => id in d.sending && !open.has(pageLock(id.slice(0, id.lastIndexOf("-")))))
    .reverse();
  if (gone.length === 0) return;
  let box = d.box;
  const texts = gone.map((id) => d.sending[id]);
  for (const id of gone) {
    box = restoredText(d.sending[id], box);
    delete d.sending[id];
  }
  write(key, { ...d, box });
  const fn = restorers.get(key);
  if (fn) for (const text of texts) fn(text);
}

/** Saves the box text. In-flight sends are kept. */
export function writeDraftBox(key: string, box: string): void {
  write(key, { ...read(key), box });
}

/** Records a started send. Its text stays stored until it settles. `box` is what remains in the box. */
export function sendStarted(key: string, id: string, text: string, box: string): void {
  const d = read(key);
  write(key, { box, sending: text ? { ...d.sending, [id]: text } : d.sending });
}

/** Removes a successful send's text from the draft. */
export function sendLanded(key: string, id: string): void {
  const d = read(key);
  if (!(id in d.sending)) return;
  delete d.sending[id];
  write(key, d);
}

/** Deletes the draft when the chat is left or ended. */
export function dropDraft(key: string): void {
  unstored.delete(key);
  write(key, { box: "", sending: {} });
}

/** Callbacks for open windows, called when a failed send's text is restored. */
const restorers = new Map<string, (text: string) => void>();

/**
 * Puts a failed send's text back at the start of the box and notifies the
 * open window, if any. Returns the text.
 */
export function sendFailed(key: string, id: string): string | null {
  const d = read(key);
  const text = d.sending[id];
  if (!text) return null;
  delete d.sending[id];
  write(key, { ...d, box: restoredText(text, d.box) });
  restorers.get(key)?.(text);
  return text;
}

/** Registers `fn` to receive restored text for a draft. Returns an unsubscribe function. */
export function onDraftRestore(key: string, fn: (text: string) => void): () => void {
  restorers.set(key, fn);
  return () => {
    if (restorers.get(key) === fn) restorers.delete(key);
  };
}

/**
 * Tracks a window's in-flight writes, each resolving to whether it
 * succeeded. A chat window waits on these before closing, since a send's
 * files exist only in the window.
 */
export class Going {
  private now = new Set<Promise<boolean>>();
  /** For each waiter, the writes it still has to wait for. */
  private waiters = new Set<Set<Promise<boolean>>>();

  add(p: Promise<boolean>): Promise<boolean> {
    this.now.add(p);
    for (const w of this.waiters) w.add(p);
    void p.finally(() => this.now.delete(p));
    return p;
  }

  /**
   * Waits for all in-flight writes, including ones started while waiting,
   * and keeps waiting after a failure. Returns true if all succeeded.
   */
  async allLanded(): Promise<boolean> {
    const left = new Set(this.now);
    this.waiters.add(left);
    try {
      let ok = true;
      while (left.size > 0) {
        const batch = [...left];
        if (!(await Promise.all(batch)).every(Boolean)) ok = false;
        for (const p of batch) left.delete(p);
      }
      return ok;
    } finally {
      this.waiters.delete(left);
    }
  }
}
