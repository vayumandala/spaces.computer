"use client";

/**
 * This browser's push subscription state. Kept separate from the actions in
 * push.ts so the live stream can read it without importing them. A
 * subscription belongs to the signed-in account. It is stored under that
 * DID, sent to the syncer with the event stream request, and removed on
 * sign-out.
 */

import { create } from "zustand";

/** The fields of a PushSubscription the syncer needs to send to it. */
export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Keyed per account so sign-out removes it with the account's other keys. */
export const pushKey = (did: string) => `os-push:${did}`;

/** Parses a stored subscription, or returns null if missing or malformed. */
export function parsePushRecord(raw: unknown): PushSubscriptionRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { endpoint, keys } = raw as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof endpoint !== "string" || !endpoint || typeof keys !== "object" || keys === null) return null;
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string" || !keys.p256dh || !keys.auth) return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** Fallback when storage cannot be written, so the syncer still gets the subscription this session. */
const unsaved = new Map<string, PushSubscriptionRecord | null>();

export function readLocalPush(did: string): PushSubscriptionRecord | null {
  if (unsaved.has(did)) return unsaved.get(did) ?? null;
  try {
    const raw = localStorage.getItem(pushKey(did));
    return raw ? parsePushRecord(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function writeLocalPush(did: string, record: PushSubscriptionRecord | null): void {
  try {
    if (record) localStorage.setItem(pushKey(did), JSON.stringify(record));
    else localStorage.removeItem(pushKey(did));
    unsaved.delete(did);
  } catch {
    // Storage unavailable. Keep it in memory until the page closes.
    unsaved.set(did, record);
  }
  usePushStatus.getState().touch();
}

/** Which invites may notify this account, from its preferences (see the syncer's push.mjs). */
export interface PushFilter {
  reach: string;
  blocked: string[];
  /** Chat spaces the account muted. */
  muted: string[];
  /** Set when a list is over the cap. The lists are sent empty and the syncer sends no pushes. */
  overflow?: true;
  /** The preferences' updatedAt. The syncer ignores filters older than the one it has. */
  rev?: string;
}
const filters = new Map<string, PushFilter>();
/** Same list cap as preferences (src/lib/spaces/preferences.ts MAX_LIST_LENGTH). */
const MAX_LIST = 1000;

/** Returns whether it changed. */
export function setPushFilter(did: string, filter: PushFilter): boolean {
  // Lists over the cap are not trimmed, since that would allow pushes from blocked or muted entries.
  const rev = filter.rev ? { rev: filter.rev } : {};
  const next: PushFilter =
    filter.blocked.length > MAX_LIST || filter.muted.length > MAX_LIST
      ? { reach: filter.reach, blocked: [], muted: [], overflow: true, ...rev }
      : { reach: filter.reach, blocked: filter.blocked, muted: filter.muted, ...rev };
  const same = JSON.stringify(filters.get(did)) === JSON.stringify(next);
  if (!same) filters.set(did, next);
  return !same;
}

/**
 * Per account, the filter revision the syncer has ("" for none), from its
 * last hello. null when the account has no push device at the syncer.
 */
const heldBySyncer = new Map<string, string | null>();
/** Per account, the filter revision the last reconnect was made to send. */
const resentFor = new Map<string, string>();

/**
 * Records the filter revision from the syncer's hello. Returns true when
 * this desktop has newer preferences for an account with push devices and
 * should reconnect once to send them. Otherwise other devices keep getting
 * pushes based on the old filter.
 */
export function noteSyncerFilter(did: string, held: unknown): boolean {
  const rev = typeof held === "string" ? held : null;
  heldBySyncer.set(did, rev);
  // No devices left. A device added later starts with no filter, so the
  // filter will need to be sent again.
  if (rev === null) resentFor.delete(did);
  const ours = filters.get(did)?.rev;
  if (rev === null || !ours || ours <= rev || resentFor.get(did) === ours) return false;
  resentFor.set(did, ours);
  return true;
}

/** Whether the account has push devices at the syncer, per its last hello. */
export function syncerHasPushDevices(did: string): boolean {
  return heldBySyncer.get(did) != null;
}

/** Clears the syncer filter state for an account on sign-out. */
export function forgetSyncerFilter(did: string): void {
  heldBySyncer.delete(did);
  resentFor.delete(did);
  filters.delete(did);
}

/**
 * The /events body fields for this account: this device's subscription,
 * plus the filter if the account has any push device. An account with no
 * push devices sends neither.
 */
export function pushBodyFields(did: string): { push?: PushSubscriptionRecord; pushFilter?: PushFilter } {
  const record = readLocalPush(did);
  if (!record && !syncerHasPushDevices(did)) return {};
  const push = record ? { push: record } : {};
  const pushFilter = filters.get(did);
  if (!pushFilter) return push;
  // The filter is sent in the /events request, which the syncer caps at
  // 256 KiB including the space proofs. A filter that is too long is sent
  // as an overflow filter, which stops pushes but keeps live updates working.
  if (JSON.stringify(pushFilter).length > MAX_FILTER_CHARS) {
    const rev = pushFilter.rev ? { rev: pushFilter.rev } : {};
    return { ...push, pushFilter: { reach: pushFilter.reach, blocked: [], muted: [], overflow: true, ...rev } };
  }
  return { ...push, pushFilter };
}

/** Space for the filter in the /events body, alongside up to 100 space proofs. */
export const MAX_FILTER_CHARS = 96_000;

/** Accounts other than `did` with a local subscription at `endpoint`, in storage or memory. */
function otherOwners(did: string, endpoint: string): string[] {
  const dids = new Set<string>(unsaved.keys());
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith("os-push:")) dids.add(key.slice("os-push:".length));
    }
  } catch {
    // Storage unavailable. Check only the in-memory copies.
  }
  return [...dids].filter((other) => other !== did && readLocalPush(other)?.endpoint === endpoint);
}

/** A browser has one subscription. The account that stored it last owns it, so remove other accounts' copies. */
export function releaseOtherOwners(did: string, endpoint: string): void {
  for (const other of otherOwners(did, endpoint)) writeLocalPush(other, null);
}

/** Accounts that are signing out. A subscription that completes for one of them is dropped. */
const leaving = new Set<string>();
export const markPushLeaving = (did: string) => void leaving.add(did);
export const clearPushLeaving = (did: string) => void leaving.delete(did);
export const isPushLeaving = (did: string) => leaving.has(did);

interface PushStatusState {
  /** The syncer's VAPID public key, from the last hello. */
  vapidKey: string | null;
  /** Incremented when the stored subscription changes, so the UI rereads it. */
  revision: number;
  setVapidKey: (key: string) => void;
  touch: () => void;
}

export const usePushStatus = create<PushStatusState>((set) => ({
  vapidKey: null,
  revision: 0,
  setVapidKey: (vapidKey) => set((s) => (s.vapidKey === vapidKey ? s : { vapidKey })),
  touch: () => set((s) => ({ revision: s.revision + 1 })),
}));

/** Push support in this browser. */
export type PushAvailability = "available" | "install" | "unsupported";

/**
 * Whether push can be turned on here. On iOS, push is only available to a
 * web app added to the Home Screen. A Safari tab has no PushManager, so the
 * answer there is "install".
 */
export function pushAvailability(env: {
  serviceWorker: boolean;
  pushManager: boolean;
  notification: boolean;
  ios: boolean;
  standalone: boolean;
}): PushAvailability {
  if (env.serviceWorker && env.pushManager && env.notification) return "available";
  if (env.ios && !env.standalone) return "install";
  return "unsupported";
}

export function browserPushAvailability(): PushAvailability {
  if (typeof window === "undefined") return "unsupported";
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia?.("(display-mode: standalone)").matches === true;
  return pushAvailability({
    serviceWorker: "serviceWorker" in navigator,
    pushManager: "PushManager" in window,
    notification: "Notification" in window,
    ios,
    standalone,
  });
}

/** Decodes the base64url key into the bytes subscribe() expects. */
export function urlBase64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Syncs the stored subscription with the browser's. Removes it if the user
 * or browser removed it, and stores the new one if the browser renewed it.
 * Without permission there is no subscription.
 */
export async function syncLocalPush(did: string): Promise<void> {
  const stored = readLocalPush(did);
  if (!stored || browserPushAvailability() !== "available") return;
  try {
    const sub =
      Notification.permission === "granted"
        ? await (await navigator.serviceWorker.getRegistration("/"))?.pushManager.getSubscription()
        : null;
    const current = sub ? parsePushRecord(sub.toJSON()) : null;
    // It may have changed while waiting for the browser.
    if (JSON.stringify(readLocalPush(did)) !== JSON.stringify(stored)) return;
    // Another account now owns the browser's subscription, so this copy is stale.
    if (current && otherOwners(did, current.endpoint).length > 0) writeLocalPush(did, null);
    else if (!current) writeLocalPush(did, null);
    else if (current.endpoint !== stored.endpoint || current.keys.p256dh !== stored.keys.p256dh || current.keys.auth !== stored.keys.auth) {
      writeLocalPush(did, current);
    }
  } catch {
    // Browser error. Keep the stored copy.
  }
}
