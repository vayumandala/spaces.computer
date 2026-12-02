import { recordJson, type RecordVersion } from "./client";

/**
 * A record a window saved, kept on screen until the list catches up.
 * `behind` holds labels of the versions the save replaced. Edit times are
 * never compared.
 */
export interface LocalCopy<T> {
  copy: T;
  behind: string[];
}

/** Versions to remember per record. A read in flight can only return a recent one. */
const MAX_BEHIND = 32;

/**
 * A label for one version of a record: its CID, or its stored value as JSON
 * for a host that sends no CID. `valueJson` is only called without a CID.
 */
export function versionLabel(cid: string | null | undefined, valueJson: () => string | undefined): string | undefined {
  if (cid) return `cid:${cid}`;
  const json = valueJson();
  return json === undefined ? undefined : `value:${json}`;
}

/**
 * The copy to hold after saving `copy` over `base`. `held` is the copy
 * held for the same record before this save, if any. `over` is the version
 * the host had when the save landed, as the save reported it. After a save
 * whose reply was lost, that is the unanswered save, not `base`.
 */
export function savedOver<T>(
  copy: T,
  base: T,
  held: LocalCopy<T> | undefined,
  label: (record: T) => string | undefined,
  over?: RecordVersion,
): LocalCopy<T> {
  const from = label(base);
  const replaced = over ? versionLabel(over.cid, () => recordJson(over.value)) : undefined;
  // If the base is this window's earlier save, the new save is also ahead
  // of everything that one replaced.
  const prior = held && from !== undefined && label(held.copy) === from ? held.behind : [];
  const behind = [...prior];
  for (const version of [from, replaced]) {
    if (version !== undefined && !behind.includes(version)) behind.push(version);
  }
  return { copy, behind: behind.slice(-MAX_BEHIND) };
}

/** The record to show for a listed one: the window's copy while the list is behind it. */
export function shownCopy<T>(listed: T, held: LocalCopy<T> | undefined, label: (record: T) => string | undefined): T {
  if (!held) return listed;
  const at = label(listed);
  return at !== undefined && held.behind.includes(at) ? held.copy : listed;
}

/**
 * The held copies without those the list has caught up with or passed.
 * A record the list does not have yet keeps its copy. Returns `copies`
 * itself if nothing was dropped.
 */
export function stillAhead<T>(
  copies: Record<string, LocalCopy<T>>,
  listed: ReadonlyMap<string, T>,
  label: (record: T) => string | undefined,
): Record<string, LocalCopy<T>> {
  const settled = Object.keys(copies).filter((key) => {
    const record = listed.get(key);
    return record !== undefined && shownCopy(record, copies[key], label) === record;
  });
  if (settled.length === 0) return copies;
  const next = { ...copies };
  for (const key of settled) delete next[key];
  return next;
}
