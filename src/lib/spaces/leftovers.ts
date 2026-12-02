"use client";

/**
 * Records left on your side after a space is deleted. This module reads and
 * deletes those records. Cleaned-up spaces are hidden from the drive on
 * this device.
 */

import { useSyncExternalStore } from "react";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { deleteSpaceRecord, readRepoRecords, type LiveRecord } from "@/lib/spaces/client";
import { XrpcError } from "@/lib/spaces/errors";
import { normalizeSpaceUri } from "./uri";

/**
 * Stored per account, so hiding a space for one account doesn't hide it for
 * another on the same device. A list under the bare key (from before lists
 * were per account) still applies to every account.
 */
const HIDDEN_KEY = "os-hidden-volumes";
const hiddenKey = (did: string) => `${HIDDEN_KEY}:${did}`;

/** Bumped on every hidden-list change so dependents rebuild. */
let hiddenVersion = 0;
const hiddenListeners = new Set<() => void>();

function onHiddenChange(listener: () => void): () => void {
  hiddenListeners.add(listener);
  return () => hiddenListeners.delete(listener);
}

function hiddenChanged(): void {
  hiddenVersion += 1;
  for (const listener of hiddenListeners) listener();
}

/** Changes when a space is hidden or unhidden. Re-read hiddenVolumes() when it does. */
export function useHiddenVolumesVersion(): number {
  return useSyncExternalStore(onHiddenChange, () => hiddenVersion, () => 0);
}

function readHidden(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    // Older entries predate the at:space/ form, so normalize them.
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string").map(normalizeSpaceUri) : [];
  } catch {
    return [];
  }
}

/** Spaces hidden from this account's drive on this device. */
export function hiddenVolumes(did: string): Set<string> {
  return new Set([...readHidden(HIDDEN_KEY), ...readHidden(hiddenKey(did))]);
}

export function hideVolume(did: string, space: string): void {
  try {
    const next = new Set(readHidden(hiddenKey(did)));
    next.add(space);
    localStorage.setItem(hiddenKey(did), JSON.stringify([...next]));
  } catch {
    // Storage unavailable. The space will show again next time.
  }
  hiddenChanged();
}

/** Unhide a space, for example after rejoining it. */
export function unhideVolume(did: string, space: string): void {
  const mine = new Set(readHidden(hiddenKey(did)));
  if (!mine.delete(space)) return;
  try {
    localStorage.setItem(hiddenKey(did), JSON.stringify([...mine]));
  } catch {
    // Storage unavailable, so nothing was stored as hidden either.
  }
  hiddenChanged();
}

/** My own records in a space, read from my PDS with my session. */
export async function myLeftovers(did: string, space: string): Promise<LiveRecord[]> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const out = await readRepoRecords(f, null, { space, repo: did });
  return out.records;
}

/** Delete all my records in a space. Returns how many were deleted. */
export async function deleteLeftovers(did: string, space: string): Promise<number> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const records = await myLeftovers(did, space);
  for (const r of records) {
    await deleteSpaceRecord(f, { space, repo: did, collection: r.collection, rkey: r.rkey });
  }
  return records.length;
}
