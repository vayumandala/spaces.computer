"use client";

/**
 * Chat preferences, stored as one computer.spaces.preferences record (rkey
 * `self`) in the home space. The record holds who may invite you, blocked
 * accounts, muted chats, removed chats, and messages hidden after a report.
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { useSpaceAccess, useSpaceContents } from "@/lib/hooks/use-spaces";
import { resolveIdentity } from "@/lib/identity/resolve";
import { getRecord, interpretMintFailure, putSpaceRecord } from "./client";
import { forgetSpaceCredential, getSpaceCredential } from "./credential";
import { isRecordNotFound, Refusal, XrpcError } from "./errors";
import { extraFields } from "./extra";
import { homeSpaceUri, PREFERENCES_COLLECTION, withHomeSpace } from "./home";
import { normalizeSpaceUri } from "./uri";

/**
 * Who may invite you. "open" is "anyone" without the request step: every
 * chat invite from an account that is not blocked opens at once, like a
 * contact's. It suits accounts such as a feedback inbox. Calendars, lists
 * and folders always wait in Invites, whatever the reach (opensOnItsOwn in
 * invitations.ts).
 */
export type InviteReach = "anyone" | "contacts" | "nobody" | "open";

/** The reach options, in display order. */
export const INVITE_REACHES: readonly InviteReach[] = ["anyone", "contacts", "nobody", "open"];

/** Labels and descriptions for the reach options, used in the Chats privacy panel and Settings. */
export const INVITE_REACH_CHOICES: readonly { value: InviteReach; label: string; meaning: string }[] = [
  {
    value: "anyone",
    label: "anyone",
    meaning: "Chats from contacts open. Everything else waits in Invites.",
  },
  {
    value: "contacts",
    label: "only my contacts",
    meaning: "Chats from contacts open. Their calendars, lists and folders wait in Invites. Others are dropped.",
  },
  {
    value: "nobody",
    label: "nobody",
    meaning: "Every invite is dropped.",
  },
  {
    value: "open",
    label: "anyone, opened right away",
    meaning: "Every chat opens right away. Calendars, lists and folders wait in Invites.",
  },
];

export interface Preferences {
  /** Who may start a chat with you. */
  inviteReach: InviteReach;
  /** Accounts (DIDs) whose invites are dropped without being shown. */
  ignored: string[];
  /** Chat space URIs that do not count as unread or badge the desktop. */
  mutedChats: string[];
  /**
   * Chat space URIs removed from the chat list. Kept because writing into a
   * chat adds it to the account's spaces, which would list it again.
   */
  removedChats: string[];
  /**
   * Message and shared-folder file URIs hidden after a report. The records
   * stay as they are and are not displayed.
   */
  hiddenMessages: string[];
  /**
   * A reach value from another client that this app does not recognize.
   * It is treated as "nobody" and written back unchanged until the user
   * picks a reach here.
   */
  reachAsWritten?: string;
  /** When the record was last written. Absent until the first write. */
  updatedAt?: string;
  /** This save's own random id. */
  write?: string;
  /**
   * The `write` ids of earlier records this one was based on, newest last,
   * at most SEEN_LENGTH. If a save's id appears here or as `write`, the
   * current record was written after that save.
   */
  seen?: string[];
  /** Fields from other clients that this app does not use, written back unchanged. */
  extra?: Record<string, unknown>;
}

export const DEFAULT_PREFERENCES: Readonly<Preferences> = Object.freeze({
  inviteReach: "anyone",
  ignored: [],
  mutedChats: [],
  removedChats: [],
  hiddenMessages: [],
});

/** The lexicon's cap on each list. */
export const MAX_LIST_LENGTH = 1000;

/** How many earlier write ids a record keeps in `seen`. */
export const SEEN_LENGTH = 32;

/** The record as written. Every field is included so a read returns the full record. */
interface PreferencesValue {
  $type: string;
  /** A known reach, or another client's value written back unchanged. */
  inviteReach: string;
  ignored: string[];
  mutedChats: string[];
  removedChats: string[];
  hiddenMessages: string[];
  updatedAt: string;
  write?: string;
  seen?: string[];
}

const isReach = (v: unknown): v is InviteReach =>
  v === "anyone" || v === "contacts" || v === "nobody" || v === "open";

/** Trimmed, non-empty, unique strings in first-seen order. */
function stringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** A list of space or space record URIs, normalized to the at:space/ form. */
function spaceUriList(v: unknown): string[] {
  return stringList(stringList(v).map(normalizeSpaceUri));
}

const PREFERENCES_FIELDS = [
  "$type",
  "inviteReach",
  "ignored",
  "mutedChats",
  "removedChats",
  "hiddenMessages",
  "updatedAt",
  "write",
  "seen",
] as const;

/**
 * Read a preferences record leniently. An unknown reach reads as "nobody"
 * and is kept to write back, a missing reach is "anyone", non-string
 * entries are dropped and duplicates removed. A non-object value gives the
 * defaults.
 */
export function preferencesFromRecord(r: { value: unknown }): Preferences {
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<
    string,
    unknown
  >;
  const extra = extraFields(v, PREFERENCES_FIELDS);
  return {
    inviteReach: isReach(v.inviteReach) ? v.inviteReach : v.inviteReach === undefined ? "anyone" : "nobody",
    ...(typeof v.inviteReach === "string" && !isReach(v.inviteReach) ? { reachAsWritten: v.inviteReach } : {}),
    ignored: stringList(v.ignored),
    // Normalize alpha-era URIs to the at:space/ form.
    mutedChats: spaceUriList(v.mutedChats),
    removedChats: spaceUriList(v.removedChats),
    hiddenMessages: spaceUriList(v.hiddenMessages),
    ...(typeof v.updatedAt === "string" && v.updatedAt ? { updatedAt: v.updatedAt } : {}),
    ...(typeof v.write === "string" && v.write ? { write: v.write } : {}),
    ...(Array.isArray(v.seen) ? { seen: stringList(v.seen).slice(-SEEN_LENGTH) } : {}),
    ...(extra ? { extra } : {}),
  };
}

/** The record for these preferences, as it should be written. */
export function preferencesRecord(p: Preferences): PreferencesValue {
  return {
    ...p.extra,
    $type: PREFERENCES_COLLECTION,
    // Keep another client's reach until the user picks one here.
    inviteReach: p.reachAsWritten !== undefined && p.inviteReach === "nobody" ? p.reachAsWritten : p.inviteReach,
    ignored: stringList(p.ignored),
    mutedChats: stringList(p.mutedChats),
    removedChats: stringList(p.removedChats),
    hiddenMessages: stringList(p.hiddenMessages),
    updatedAt: p.updatedAt || new Date().toISOString(),
    ...(p.write ? { write: p.write } : {}),
    ...(p.seen?.length ? { seen: p.seen.slice(-SEEN_LENGTH) } : {}),
  };
}

export function isMuted(prefs: Preferences, space: string): boolean {
  return prefs.mutedChats.includes(space);
}

export function isIgnored(prefs: Preferences, did: string): boolean {
  return prefs.ignored.includes(did);
}

/**
 * Whether an account may invite you, based on the reach setting and the
 * block list. Used for both invites and links.
 */
export function mayReach(prefs: Preferences, from: string, isContact: boolean): boolean {
  if (prefs.inviteReach === "nobody" || isIgnored(prefs, from)) return false;
  return prefs.inviteReach !== "contacts" || isContact;
}

/** Whether a message is hidden. `uri` is from messageUri in chat.ts. */
export function isHidden(prefs: Preferences, uri: string): boolean {
  return prefs.hiddenMessages.includes(uri);
}

// ---- reading ---------------------------------------------------------------

/**
 * The last preferences this session saved, by account. Stored on success so
 * every view (unread dots, badge, panel) updates without waiting for the
 * home space to be re-read. A newer record from another device wins.
 */
interface SavedState {
  byDid: Record<string, Preferences>;
  put: (did: string, prefs: Preferences) => void;
}
const useSavedPreferences = create<SavedState>((set) => ({
  byDid: {},
  put: (did, prefs) => set((s) => ({ byDid: { ...s.byDid, [did]: prefs } })),
}));

/**
 * The current time, or 1 ms after `previous` if this device's clock is
 * behind. Each save is stamped later than the one it was based on, which
 * the syncer relies on to order push filters.
 */
export function stampAfter(previous: string | undefined, now = Date.now()): string {
  const before = previous ? Date.parse(previous) : NaN;
  return new Date(Number.isFinite(before) && before >= now ? before + 1 : now).toISOString();
}

/** The later of two readings, by updatedAt. An undated record loses to the saved copy. */
function newer(record: Preferences, saved: Preferences | undefined): Preferences {
  if (!saved) return record;
  if (!record.updatedAt) return saved;
  return saved.updatedAt && saved.updatedAt > record.updatedAt ? saved : record;
}

/** The user's preferences from the home space, or the defaults if there is no record. */
export function usePreferences() {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const space = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(space);
  const contents = useSpaceContents(space, access.data);
  const saved = useSavedPreferences((s) => (session ? s.byDid[session.did] : undefined));

  const prefs = useMemo(() => {
    const record = contents.data?.records.find(
      (r) =>
        r.collection === PREFERENCES_COLLECTION && r.rkey === "self" && r.author === session?.did,
    );
    return newer(record ? preferencesFromRecord(record) : DEFAULT_PREFERENCES, saved);
  }, [contents.data?.records, session?.did, saved]);

  // The first save creates the home space. The contents query stays off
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

  // A missing home space is the normal first state.
  const accessError =
    access.data &&
    access.data.state !== "ready" &&
    access.data.state !== "absent" &&
    access.data.state !== "no-session"
      ? access.data.error
      : null;

  return {
    session,
    prefs,
    isLoading: access.isLoading || contents.isLoading,
    error: access.error ?? contents.error ?? accessError,
    refresh,
  };
}

/**
 * Fetch the current preferences from the host, for code outside React (the
 * invite handler). Returns the defaults if there is no home space or record.
 */
export async function readPreferences(did: string): Promise<Preferences> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const home = homeSpaceUri(did);
  let credential;
  try {
    credential = await getSpaceCredential(did, f, home);
  } catch (e) {
    if (interpretMintFailure(e) === "absent") return DEFAULT_PREFERENCES;
    throw e;
  }
  const identity = await resolveIdentity(did);
  if (!identity?.pds) {
    throw new XrpcError(502, "ServiceNotResolvable", `No PDS for ${did}`);
  }
  let out: { value?: unknown };
  try {
    out = await getRecord(credential.fetch, identity.pds, {
      space: home,
      repo: did,
      collection: PREFERENCES_COLLECTION,
      rkey: "self",
    });
  } catch (e) {
    // A cached credential can outlive a home space deleted on another
    // device. The read is what detects it.
    if (interpretMintFailure(e) === "absent") {
      forgetSpaceCredential(did, home);
      return DEFAULT_PREFERENCES;
    }
    if (isRecordNotFound(e)) return DEFAULT_PREFERENCES;
    throw e;
  }
  return preferencesFromRecord({ value: out.value });
}

// ---- writing ---------------------------------------------------------------

/**
 * Write the whole record with a new updatedAt, creating the home space if
 * needed. Returns what was written.
 */
export async function savePreferences(did: string, prefs: Preferences): Promise<Preferences> {
  const saved: Preferences = {
    inviteReach: prefs.inviteReach,
    ...(prefs.reachAsWritten !== undefined && prefs.inviteReach === "nobody" ? { reachAsWritten: prefs.reachAsWritten } : {}),
    ignored: stringList(prefs.ignored),
    mutedChats: stringList(prefs.mutedChats),
    removedChats: stringList(prefs.removedChats),
    hiddenMessages: stringList(prefs.hiddenMessages),
    updatedAt: stampAfter(prefs.updatedAt),
    write: crypto.randomUUID(),
    seen: [...(prefs.seen ?? []), ...(prefs.write ? [prefs.write] : [])].slice(-SEEN_LENGTH),
    ...(prefs.extra ? { extra: prefs.extra } : {}),
  };
  await withHomeSpace(did, ({ fetch: f, space }) =>
    putSpaceRecord(f, {
      space,
      repo: did,
      collection: PREFERENCES_COLLECTION,
      rkey: "self",
      record: preferencesRecord(saved),
    }),
  );
  useSavedPreferences.getState().put(did, saved);
  return saved;
}

/** Add an item to a list if absent. Throws a Refusal when the list is at the lexicon's cap. */
function added(list: string[], item: string, what: string): string[] {
  if (list.includes(item)) return list;
  if (list.length >= MAX_LIST_LENGTH) {
    throw new Refusal(`The ${what} list is full.`);
  }
  return [...list, item];
}

/**
 * Changes run one at a time per account. A promise chain serializes them
 * within a tab, and a Web Lock does the same across tabs. Each change is
 * rechecked later and applied again if the record was written without it.
 */
const chains = new Map<string, Promise<unknown>>();

/** Delays for the two rechecks after a save. */
export const RECHECK_AFTER_MS: readonly number[] = [4_000, 30_000];

function exclusive<T>(did: string, run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const locked = async (): Promise<T> =>
    locks ? await locks.request(`computer.spaces.preferences ${did}`, () => run()) : run();
  const next = (chains.get(did) ?? Promise.resolve()).catch(() => {}).then(locked);
  chains.set(did, next);
  return next;
}

/** Whether the record was written without seeing any of our saves of a change. */
export function wroteOver(now: Preferences, ours: readonly string[]): boolean {
  const seen = new Set([...(now.seen ?? []), ...(now.write ? [now.write] : [])]);
  return !ours.some((id) => seen.has(id));
}

/**
 * A token for the latest change to each key, per account. Shared across
 * tabs through localStorage, with this tab's memory as a fallback. Set
 * under the account's lock, including by changes that write nothing.
 */
const latest = new Map<string, string>();
const latestKey = (did: string, key: string) => `computer.spaces.preferences.latest ${did} ${key}`;

/** Keys whose marks could not be stored (storage full or blocked) and are held in memory. */
const unstored = new Set<string>();

function mark(did: string, keys: readonly string[], token: string): void {
  for (const k of keys) {
    const key = latestKey(did, k);
    latest.set(key, token);
    try {
      localStorage.setItem(key, token);
      unstored.delete(key);
    } catch {
      // Keep it in memory and clear any older stored mark, so no tab's
      // older recheck counts as current.
      unstored.add(key);
      try {
        localStorage.removeItem(key);
      } catch {
        // No storage at all.
      }
    }
  }
}

/**
 * The current mark for a key. localStorage wins when readable, including
 * when the mark is absent, so a tab that missed another's cleanup does not
 * use its own older mark. A mark this tab could not store is read from
 * memory until another tab stores a newer one.
 */
function latestOf(did: string, key: string): string | undefined {
  const k = latestKey(did, key);
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(k);
  } catch {
    return latest.get(k);
  }
  // Failing to store cleared the older mark, so a stored one is from
  // another tab's newer change.
  if (stored !== null) return stored;
  return unstored.has(k) ? latest.get(k) : undefined;
}

function current(did: string, keys: readonly string[], token: string): boolean {
  return keys.every((k) => latestOf(did, k) === token);
}

/** Clear the marks after the rechecks finish, unless a later change replaced them. */
function forget(did: string, keys: readonly string[], token: string): void {
  for (const k of keys) {
    if (latest.get(latestKey(did, k)) === token) {
      latest.delete(latestKey(did, k));
      unstored.delete(latestKey(did, k));
    }
    try {
      if (localStorage.getItem(latestKey(did, k)) === token) localStorage.removeItem(latestKey(did, k));
    } catch {
      // Nothing stored.
    }
  }
}

function recheck(
  did: string,
  keys: readonly string[],
  token: string,
  alter: (p: Preferences) => Preferences | null,
  ours: readonly string[],
  step: number,
): void {
  const wait = RECHECK_AFTER_MS[step];
  if (wait === undefined) return;
  setTimeout(() => {
    if (!current(did, keys, token)) return;
    exclusive(did, async () => {
      if (!current(did, keys, token)) return ours;
      const p = await readPreferences(did);
      const next = wroteOver(p, ours) ? alter(p) : null;
      // The change is already on the host. Track this record's id too, since
      // later records based on it include the change.
      if (!next) return p.write && !ours.includes(p.write) ? [...ours, p.write] : ours;
      const { write } = await savePreferences(did, next);
      return write ? [...ours, write] : ours;
    }).then(
      (ids) => recheck(did, keys, token, alter, ids, step + 1),
      // On failure (signed out, host down, list full), retry at the next step.
      () => recheck(did, keys, token, alter, ours, step + 1),
    );
  }, wait);
}

/**
 * Change the record. `keys` identify what the change affects, so a later
 * change to the same keys in any tab cancels this one's rechecks, even if
 * the later change had nothing to write.
 */
function change(
  did: string,
  keys: readonly string[],
  alter: (p: Preferences) => Preferences | null,
): Promise<Preferences> {
  const token = crypto.randomUUID();
  return exclusive(did, async () => {
    mark(did, keys, token);
    const span = RECHECK_AFTER_MS.reduce((a, b) => a + b, 0);
    setTimeout(() => forget(did, keys, token), span + 60_000);
    const p = await readPreferences(did);
    const next = alter(p);
    if (!next) {
      // Nothing to write. Recheck against the record that already has it.
      if (p.write) recheck(did, keys, token, alter, [p.write], 0);
      return p;
    }
    const saved = await savePreferences(did, next);
    if (saved.write) recheck(did, keys, token, alter, [saved.write], 0);
    return saved;
  });
}

export function setInviteReach(did: string, reach: InviteReach): Promise<Preferences> {
  return change(did, ["reach"], (p) => {
    if (p.inviteReach === reach && p.reachAsWritten === undefined) return null;
    // A reach picked here replaces another client's value.
    const { reachAsWritten: _theirs, ...rest } = p;
    return { ...rest, inviteReach: reach };
  });
}

/** Block an account. Its invites are dropped from now on. */
export function ignoreAccount(did: string, who: string): Promise<Preferences> {
  return change(did, [`ignored ${who}`], (p) =>
    isIgnored(p, who) ? null : { ...p, ignored: added(p.ignored, who, "blocked") },
  );
}

export function unignoreAccount(did: string, who: string): Promise<Preferences> {
  return change(did, [`ignored ${who}`], (p) =>
    isIgnored(p, who) ? { ...p, ignored: p.ignored.filter((d) => d !== who) } : null,
  );
}

/** Mute a chat so it does not count as unread. Messages still arrive. */
export function muteChat(did: string, space: string): Promise<Preferences> {
  return change(did, [`muted ${space}`], (p) =>
    isMuted(p, space) ? null : { ...p, mutedChats: added(p.mutedChats, space, "muted") },
  );
}

export function unmuteChat(did: string, space: string): Promise<Preferences> {
  return change(did, [`muted ${space}`], (p) =>
    isMuted(p, space) ? { ...p, mutedChats: p.mutedChats.filter((s) => s !== space) } : null,
  );
}

export function isRemovedChat(prefs: Preferences, space: string): boolean {
  return prefs.removedChats.includes(space);
}

/**
 * Remove a chat from the list. It is also unmuted, and stays off the list
 * until accepted again from an invite or link.
 */
export function removeChat(did: string, space: string): Promise<Preferences> {
  return change(did, [`muted ${space}`, `removed ${space}`], (p) =>
    isRemovedChat(p, space) && !isMuted(p, space)
      ? null
      : {
          ...p,
          mutedChats: p.mutedChats.filter((s) => s !== space),
          // When the list is full, drop the oldest entry to make room.
          removedChats: added(
            p.removedChats.length >= MAX_LIST_LENGTH && !isRemovedChat(p, space)
              ? p.removedChats.slice(p.removedChats.length - MAX_LIST_LENGTH + 1)
              : p.removedChats,
            space,
            "removed chats",
          ),
        },
  );
}

/**
 * Chats the syncer should not push for: muted, removed, or left (leaving
 * does not remove a member from the owner's list). Not trimmed to the
 * syncer's cap, because a list over the cap makes the syncer push nothing,
 * which is safer than pushing a chat the user refused.
 */
export function pushMutedChats(prefs: Preferences): string[] {
  return [...new Set([...prefs.mutedChats, ...prefs.removedChats])];
}

/** Put a removed chat back on the list. */
export function restoreChat(did: string, space: string): Promise<Preferences> {
  return change(did, [`removed ${space}`], (p) =>
    isRemovedChat(p, space) ? { ...p, removedChats: p.removedChats.filter((s) => s !== space) } : null,
  );
}

/** Hide a message. The record on the writer's host is unchanged. */
export function hideMessage(did: string, uri: string): Promise<Preferences> {
  return change(did, [`hidden ${uri}`], (p) =>
    isHidden(p, uri) ? null : { ...p, hiddenMessages: added(p.hiddenMessages, uri, "hidden") },
  );
}

export function unhideMessage(did: string, uri: string): Promise<Preferences> {
  return change(did, [`hidden ${uri}`], (p) =>
    isHidden(p, uri) ? { ...p, hiddenMessages: p.hiddenMessages.filter((u) => u !== uri) } : null,
  );
}
