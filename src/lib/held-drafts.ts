/**
 * Unsaved editor text, per account, app and record. An editor holds a draft
 * from the first keystroke until its save lands, and copies it to
 * localStorage. A copy left behind is restored when the same account opens
 * that record again. Keys are `os-unsaved:<did> <app> <id>`.
 */

import { moveLegacySpaceKeys } from "@/lib/legacy-space-keys";

export const HELD_PREFIX = "os-unsaved:";

/** ID for this page load. Stashes from other tabs or earlier loads are left alone. */
const PAGE = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** Days a stashed draft is kept if not reopened. */
export const STASH_DAYS = 30;

export const heldKey = (did: string, app: string, id: string) => `${HELD_PREFIX}${did} ${app} ${id}`;

/**
 * The stored draft if it matches the shape of `like`, else undefined. For
 * objects, keeps only the fields in `like` and requires matching types.
 */
export function fitDraft<D>(stored: unknown, like: D): D | undefined {
  if (typeof like !== "object" || like === null) return typeof stored === typeof like ? (stored as D) : undefined;
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(like)) {
    const s = (stored as Record<string, unknown>)[k];
    if (typeof s !== typeof v) return undefined;
    out[k] = s;
  }
  return out as D;
}

/**
 * The draft (and base) from a stored stash entry, shaped like `like`. When
 * `based`, an entry without a string base is rejected.
 */
export function fitStash<D>(stored: unknown, like: D, based: boolean): { value: D; base?: string } | undefined {
  if (typeof stored !== "object" || stored === null) return undefined;
  const { value, base } = stored as { value?: unknown; base?: unknown };
  const fit = fitDraft(value, like);
  if (fit === undefined) return undefined;
  if (!based) return typeof base === "string" ? { value: fit, base } : { value: fit };
  return typeof base === "string" ? { value: fit, base } : undefined;
}

export function stashDraft(did: string, app: string, id: string, value: unknown, base?: string): void {
  const key = heldKey(did, app, id);
  try {
    localStorage.setItem(key, JSON.stringify({ page: PAGE, at: Date.now(), value, base }));
  } catch {
    // Storage full. The window still holds the draft. Remove the older
    // stash, or it would outlive this save and restore stale text later.
    try {
      localStorage.removeItem(key);
    } catch {
      // storage unavailable
    }
  }
}

/** Keys of drafts, for any account, stashed more than STASH_DAYS before `now`. */
export function expiredDraftKeys(entries: [string, string | null][], now: number): string[] {
  const cutoff = now - STASH_DAYS * 24 * 60 * 60 * 1000;
  return entries
    .filter(([k, raw]) => {
      if (!k.startsWith(HELD_PREFIX)) return false;
      try {
        const at = (JSON.parse(raw ?? "") as { at?: unknown }).at;
        return typeof at !== "number" || at < cutoff;
      } catch {
        return true;
      }
    })
    .map(([k]) => k);
}

function storedEntries(): [string, string | null][] {
  moveLegacySpaceKeys();
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((k): k is string => k !== null)
    .map((k): [string, string | null] => [k, localStorage.getItem(k)]);
}

let pruned = false;
/** Remove stashes older than STASH_DAYS, once per page load. */
function pruneExpired(): void {
  if (pruned) return;
  pruned = true;
  try {
    for (const k of expiredDraftKeys(storedEntries(), Date.now())) localStorage.removeItem(k);
  } catch {
    // storage unavailable
  }
}

/** The stashed draft for this account's record, shaped like `like`. */
export function stashedDraft<D>(did: string, app: string, id: string, like: D): D | undefined {
  return stashedEntry(did, app, id, like, false)?.value;
}

/** The stashed draft for this account's record, with its base when `based` (see fitStash). */
export function stashedEntry<D>(
  did: string,
  app: string,
  id: string,
  like: D,
  based: boolean,
): { value: D; base?: string } | undefined {
  pruneExpired();
  moveLegacySpaceKeys();
  try {
    const raw = localStorage.getItem(heldKey(did, app, id));
    if (!raw) return undefined;
    return fitStash(JSON.parse(raw), like, based);
  } catch {
    return undefined;
  }
}

/**
 * Remove a record's stash. With `value`, only if the stash still holds that
 * value, since another window or tab may have stashed newer text.
 */
export function unstashDraft(did: string, app: string, id: string, value?: unknown): void {
  try {
    const key = heldKey(did, app, id);
    if (value !== undefined) {
      const raw = localStorage.getItem(key);
      if (!raw || JSON.stringify((JSON.parse(raw) as { value?: unknown }).value) !== JSON.stringify(value)) return;
    }
    localStorage.removeItem(key);
  } catch {
    // storage unavailable
  }
}

/** Keys of drafts this page stashed for the account. */
export function pageDraftKeys(entries: [string, string | null][], did: string, page = PAGE): string[] {
  const prefix = `${HELD_PREFIX}${did} `;
  return entries
    .filter(([k, raw]) => {
      if (!k.startsWith(prefix) || !raw) return false;
      try {
        return (JSON.parse(raw) as { page?: unknown }).page === page;
      } catch {
        return false;
      }
    })
    .map(([k]) => k);
}

/**
 * Remove the drafts this page stashed for an account, after they were saved
 * or discarded. Other tabs' drafts are kept.
 */
export function forgetPageDrafts(did: string): void {
  try {
    for (const k of pageDraftKeys(storedEntries(), did)) localStorage.removeItem(k);
  } catch {
    // storage unavailable
  }
}

/** Per account, how many times discardPageDrafts ran on this page. */
const discards = new Map<string, number>();

/**
 * Discard this page's drafts for an account. Removes the stashes, and every
 * editor holding drafts for the account clears them and stops holding new
 * ones, so closing writes nothing.
 */
export function discardPageDrafts(did: string): void {
  discards.set(did, (discards.get(did) ?? 0) + 1);
  forgetPageDrafts(did);
}

/**
 * How many times this page discarded drafts for an account. An editor with
 * its own drafts reads this on open. If it changes, the editor must not
 * write anything it holds.
 */
export function discardCount(did: string): number {
  return discards.get(did) ?? 0;
}

/**
 * One editor's held drafts, by record id. Kept in memory for the window's
 * guard to write, and stashed when there is an account.
 */
export class HeldDrafts<D> {
  private held = new Map<string, D>();
  /**
   * What each held draft was typed over: the text when `based`, otherwise
   * the record's draft as JSON. Used to avoid restoring a stash over a
   * record that has changed.
   */
  private bases = new Map<string, string>();
  private readonly since: number;
  constructor(
    private readonly app: string,
    private readonly did: string | null,
    /** Each draft is held with its base. A stash without one is ignored. */
    private readonly based = false,
  ) {
    this.since = did ? (discards.get(did) ?? 0) : 0;
  }

  /** True if drafts were discarded since this editor opened. Clears what it holds. */
  private discarded(): boolean {
    if (!this.did || (discards.get(this.did) ?? 0) === this.since) return false;
    this.held.clear();
    this.bases.clear();
    return true;
  }

  /** The held or stashed draft for a record, shaped like `like`. */
  kept(id: string, like: D, opts: { keepOnConflict?: boolean } = {}): D | undefined {
    if (this.discarded()) return undefined;
    const inHand = this.held.get(id);
    if (inHand !== undefined) return inHand;
    if (!this.did) return undefined;
    const stashed = stashedEntry(this.did, this.app, id, like, this.based);
    if (stashed === undefined) return undefined;
    // The stash was typed over an older version of the record (usually
    // changed on another device). Keep the record and drop the stash.
    if (!opts.keepOnConflict && !this.based && stashed.base !== undefined && stashed.base !== JSON.stringify(like)) {
      unstashDraft(this.did, this.app, id, stashed.value);
      return undefined;
    }
    // Hold it as if it were typed in this window.
    this.hold(id, stashed.value, stashed.base);
    return stashed.value;
  }

  /**
   * A save landed while the held draft kept changing. Set its base to
   * `base`, the record's text after that save.
   */
  rebase(id: string, base: string): void {
    if (!this.based || this.discarded() || !this.held.has(id)) return;
    this.hold(id, this.held.get(id) as D, base);
  }

  /** The base of the held draft for a record, for editors that keep one. */
  base(id: string): string | undefined {
    return this.held.has(id) ? this.bases.get(id) : undefined;
  }

  has(id: string): boolean {
    return !this.discarded() && this.held.has(id);
  }

  hold(id: string, value: D, base?: string): void {
    if (this.discarded()) return;
    this.held.set(id, value);
    if (base !== undefined) this.bases.set(id, base);
    else this.bases.delete(id);
    if (this.did) stashDraft(this.did, this.app, id, value, base);
  }

  /**
   * A save of `value` landed. Release the draft unless it changed since.
   * With `later` (more saves of this record queued or in flight), keep it:
   * text matching this save may be newer than those, and the last save
   * decides.
   */
  landed(id: string, value: D, later = false, savedBase?: string): void {
    if (later && savedBase === undefined) return;
    // A shelved draft, or one from a closed window, exists only in the stash.
    const now = this.held.has(id) ? this.held.get(id) : this.did ? stashedDraft(this.did, this.app, id, value) : undefined;
    if (now === undefined) return;
    if (later || JSON.stringify(now) !== JSON.stringify(value)) {
      // Keep the version the remaining typing is based on after an autosave.
      if (savedBase !== undefined && this.held.has(id)) {
        this.bases.set(id, savedBase);
        const stash = this.did ? stashedDraft(this.did, this.app, id, now) : undefined;
        if (this.did && stash !== undefined && JSON.stringify(stash) === JSON.stringify(now)) {
          stashDraft(this.did, this.app, id, now, savedBase);
        }
        return;
      }
      // Changed since the save, so its base is stale. The editor sets the
      // new base on its next typed() call. Until then the stash has no
      // base, so a reload keeps the text. Only rewrite the stash if it
      // still holds this window's text, not another tab's.
      if (!this.based && this.held.has(id)) {
        this.bases.delete(id);
        const stash = this.did ? stashedDraft(this.did, this.app, id, now) : undefined;
        if (this.did && stash !== undefined && JSON.stringify(stash) === JSON.stringify(now)) {
          stashDraft(this.did, this.app, id, now);
        }
      }
      return;
    }
    this.held.delete(id);
    this.bases.delete(id);
    if (this.did) unstashDraft(this.did, this.app, id, value);
  }

  /**
   * The editor's text for a record is now `value`. If unsaved, hold it. If
   * it matches the saved text, release it (and the stash, if it is still
   * this window's copy), unless a save is in flight; then hold it until the
   * save lands. `base` is the text being typed over, for editors that keep
   * one. `over` is the record's draft as the window has it, for others.
   */
  typed(id: string, value: D, saved: boolean, saving: boolean, base?: string, over?: D): void {
    // For editors without their own base, set the base when typing starts
    // and reset it only after a save lands (landed() clears it). If the
    // record changes on another device while text is held, that change must
    // not become the base, or the stash would be restored over it.
    const typedOver = this.based
      ? base
      : this.bases.has(id) && this.held.has(id)
        ? this.bases.get(id)
        : over === undefined
          ? undefined
          : JSON.stringify(over);
    if (!saved || (saving && this.held.has(id))) return this.hold(id, value, typedOver);
    if (!this.held.has(id)) return;
    const was = this.held.get(id);
    this.held.delete(id);
    this.bases.delete(id);
    if (this.did) unstashDraft(this.did, this.app, id, was);
  }

  /** Remove a draft from memory and the stash, on discard or record delete. */
  drop(id: string): void {
    this.held.delete(id);
    this.bases.delete(id);
    if (this.did) unstashDraft(this.did, this.app, id);
  }

  /** Stop holding a draft whose record left the list. The stash stays for when it returns. */
  shelve(id: string): void {
    this.held.delete(id);
    this.bases.delete(id);
  }

  entries(): [string, D][] {
    if (this.discarded()) return [];
    return [...this.held];
  }
}
