"use client";

/**
 * A shared space is a calendar, list or folder shared with chosen people.
 * Each is its own space, owned by its creator, with those people on its
 * member list. The user's shared spaces are tracked as computer.spaces.mount
 * records in the home space, one per space.
 */

import { useCallback, useMemo } from "react";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useActiveSession, useAuthStore } from "@/stores/auth";
import { useWindows } from "@/stores/windows";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import {
  spaceAccessQueryOptions,
  spaceContentsQueryOptions,
  useLastData,
  retainedContents,
  useSpaceAccess,
  useSpaceContents,
  type SpaceAccessState,
  type SpaceRecord,
} from "@/lib/hooks/use-spaces";
import {
  collectRepoPages,
  createSpace,
  createSpaceRecord,
  deleteSpace,
  deleteSpaceRecord,
  describeSpace,
  getRecord,
  interpretMintFailure,
  listMembers,
  listPublishedMembers,
  listWriters,
  publishMemberList,
  addMember,
  listAllMembers,
  putMember,
  putSpaceRecord,
  readRepoRecords,
  recordJson,
  removeMember,
} from "./client";
import { forgetSpaceCredential, getSpaceCredential, type SessionFetch } from "./credential";
import { Refusal, XrpcError, isRecordGone, isRepoAbsent } from "./errors";
import { deleteHalfMade } from "./half-made";
import { hideVolume, unhideVolume } from "./leftovers";
import { HOME_TYPE, MOUNT_COLLECTION, homeReadError, homeSpaceUri, readHomeRecords, withHomeSpace } from "./home";
import { notifyMemberRemoved, sendInvite } from "./live";
import { CHAT_TYPE, fnv1a, rkeySafe, spacePointerKey } from "./chat";
import { compareInstants, tidToDate } from "./tid";
import { formatSpaceUri, parseAtIdentifier } from "./uri";
import { plainLabel } from "@/lib/plain-text";

export const CALENDAR_TYPE = "computer.spaces.calendar";
export const LIST_TYPE = "computer.spaces.list";
export const FOLDER_TYPE = "computer.spaces.folder";
/** A shared space's name, in its owner's repo, key self. */
export const ABOUT_COLLECTION = "computer.spaces.about";

export type SharedKind = "calendar" | "list" | "folder";

const TYPE_OF: Record<SharedKind, string> = {
  calendar: CALENDAR_TYPE,
  list: LIST_TYPE,
  folder: FOLDER_TYPE,
};

/** Display noun for each kind, as in "Priya shared a calendar". */
export const KIND_NOUN: Record<SharedKind, string> = {
  calendar: "calendar",
  list: "list",
  folder: "folder",
};

/** Name length limits for the about record. */
export const MAX_NAME_GRAPHEMES = 64;
export const MAX_NAME_BYTES = 640;

/** The shared kind for a space type, or null if it is not one. */
export function sharedKindOfType(type: string): SharedKind | null {
  if (type === CALENDAR_TYPE) return "calendar";
  if (type === LIST_TYPE) return "list";
  if (type === FOLDER_TYPE) return "folder";
  return null;
}

/**
 * What a mount can point at: a shared calendar, list or folder, or a space
 * of another type the user was added to ("space"), which opens in the space
 * window. Chats and home spaces are excluded.
 */
export type MountKind = SharedKind | "space";

/** The mountable space a URI names, or null for a chat, a home space or a non-space URI. */
export function mountedSpaceOf(
  space: string,
): { uri: string; authority: string; skey: string; spaceType: string; kind: MountKind } | null {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space") return null;
  if (parsed.spaceType === CHAT_TYPE || parsed.spaceType === HOME_TYPE) return null;
  return {
    uri: parsed.uri,
    authority: parsed.authority.raw,
    skey: parsed.skey,
    spaceType: parsed.spaceType,
    kind: sharedKindOfType(parsed.spaceType) ?? "space",
  };
}

/** The shared space a URI names, or null if it is not one. */
export function sharedSpaceOf(
  space: string,
): { uri: string; authority: string; skey: string; kind: SharedKind } | null {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space") return null;
  const kind = sharedKindOfType(parsed.spaceType);
  if (!kind) return null;
  return { uri: parsed.uri, authority: parsed.authority.raw, skey: parsed.skey, kind };
}

async function requireSessionFetch(did: string): Promise<SessionFetch> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  return f;
}

/** Maximum age of a cached access check before a write to a shared space. */
export const RECENT_ACCESS_MS = 30_000;

/**
 * Write to the user's own repo in the home space (created if needed) or a
 * shared space. Creates and updates first get a credential from the space's
 * host to confirm access. Deletes skip the check.
 */
export async function writeIn<T>(
  did: string,
  space: string | null | undefined,
  run: (f: SessionFetch, where: string) => Promise<T>,
  /**
   * `fresh` forces a new access check (used by moves). Otherwise a check
   * from the last 30 seconds is reused, so a series of saves checks once
   * and a removal takes effect within that time.
   */
  opts: { mustRead?: boolean; fresh?: boolean } = {},
): Promise<T> {
  if (!space || space === homeSpaceUri(did)) {
    return withHomeSpace(did, ({ fetch: f, space: home }) => run(f, home));
  }
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  if (opts.mustRead !== false) await getSpaceCredential(did, f, space, { maxAgeMs: opts.fresh ? 0 : RECENT_ACCESS_MS });
  return run(f, space);
}

/** Delays between writer-list checks after a copy is written. */
export const WRITER_WAITS_MS = [300, 1000, 2000];

/**
 * Whether the space's host lists the user as a writer. Readers find records
 * through that list. A read-only member can still write to their own repo,
 * but the host leaves those records out. Retries after each delay, since
 * the host may see the write a moment late. Throws if the last attempt
 * fails.
 */
export async function listedAsWriter(did: string, space: string): Promise<boolean> {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space") throw new XrpcError(400, "InvalidRequest", "Not a space.");
  const f = await requireSessionFetch(did);
  for (let attempt = 0; ; attempt++) {
    try {
      const credential = await getSpaceCredential(did, f, parsed.uri);
      const identity = await resolveIdentity(parsed.authority.raw);
      if (!identity?.spaceHost) throw new XrpcError(502, "ServiceNotResolvable", "Could not find the owner's host.");
      const { repos } = await collectRepoPages((cursor) =>
        listWriters(credential.fetch, identity.spaceHost, { space: parsed.uri, limit: 1000, cursor }),
      );
      if (repos.some((r) => r.did === did)) return true;
      if (attempt >= WRITER_WAITS_MS.length) return false;
    } catch (e) {
      if (attempt >= WRITER_WAITS_MS.length) throw e;
    }
    await new Promise((resolve) => setTimeout(resolve, WRITER_WAITS_MS[attempt]));
  }
}

/**
 * Before a move deletes the original, confirm the copy is visible. In a
 * shared space owned by someone else, that means the host lists the user as
 * a writer. If not, the move fails with `refusal` and both records stay.
 */
export async function confirmCopyListed(
  did: string,
  to: string | null | undefined,
  refusal: string,
): Promise<void> {
  if (!to || to === homeSpaceUri(did)) return;
  const parsed = parseAtIdentifier(to);
  if (parsed.kind === "space" && parsed.authority.raw === did) return;
  if (!(await listedAsWriter(did, to))) throw new Refusal(refusal);
}

/** A record version this window wrote: its cid, the cid it was written over, and what was written. */
export interface OwnWrite<T> {
  cid: string;
  from: string | undefined;
  value: T;
}

/**
 * The source versions a move may accept: the one its payload was built from,
 * and this window's later writes over an accepted version whose content is
 * the payload. A write that took in other changes (a newer record read
 * before writing) doesn't match the payload, so it isn't accepted.
 */
export function movableVersions<T>(
  built: string | undefined,
  writes: readonly OwnWrite<T>[],
  samePayload: (written: T) => boolean,
): string[] {
  const seen = built ? [built] : [];
  for (const w of writes) {
    if (w.from && seen.includes(w.from) && samePayload(w.value) && !seen.includes(w.cid)) seen.push(w.cid);
  }
  return seen;
}

/**
 * Before a move copies or deletes the source, check that the source is still
 * a version the payload was built from (`seen`, by cid). Throws a Refusal if
 * not. Returns the accepted versions, or "moved" if an earlier try finished.
 */
export async function assertMoveSourceUnchanged(
  did: string,
  move: {
    from: string | null | undefined;
    to: string | null | undefined;
    collection: string;
    rkey: string;
    /** The copy to write. */
    record: object;
    /** The source record as it should be now. */
    source: object;
  },
  seen: readonly string[],
  noun: string,
  copied: boolean,
): Promise<readonly string[] | "moved"> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  let found: { cid?: string; value?: unknown };
  try {
    found = await getRecord(f, null, {
      space: move.from ?? homeSpaceUri(did),
      repo: did,
      collection: move.collection,
      rkey: move.rkey,
    });
  } catch (e) {
    if (!isRecordGone(e)) throw e;
    if (copied) throw new Refusal(`The ${noun} was deleted. The copy is kept.`);
    if (await moveCopyThere(did, move.to, move.collection, move.rkey, move.record)) return "moved";
    throw new Refusal(`The ${noun} was deleted.`);
  }
  const accepted =
    seen.length > 0
      ? !!found.cid && seen.includes(found.cid)
      : !!found.cid && sameMoveContent(found.value, move.source);
  if (!accepted) {
    throw new Refusal(
      copied
        ? `The ${noun} changed since you opened it. Both copies are kept.`
        : `The ${noun} changed since you opened it. Nothing was moved.`,
    );
  }
  return seen.length > 0 ? seen : [found.cid!];
}

/** Whether the destination holds this move's copy. False if it can't be read. */
async function moveCopyThere(
  did: string,
  to: string | null | undefined,
  collection: string,
  rkey: string,
  record: object,
): Promise<boolean> {
  try {
    const there = await writeIn(did, to, (f, where) => getRecord(f, null, { space: where, repo: did, collection, rkey }));
    return sameMoveContent(there.value, record);
  } catch {
    return false;
  }
}

/**
 * Write a move's copy at the destination under the record's own key. The
 * copy is only created, not overwritten, because a retried move may find a
 * copy from an earlier attempt that was edited since. If the existing copy
 * matches, the move continues. If it differs, nothing is written and both
 * records stay.
 */
export async function placeMoveCopy(
  did: string,
  to: string | null | undefined,
  collection: string,
  rkey: string,
  record: object,
): Promise<{ cid?: string }> {
  return writeIn(
    did,
    to,
    async (f, where) => {
      const read = async () => {
        try {
          return await getRecord(f, null, { space: where, repo: did, collection, rkey });
        } catch (e) {
          // A repo that has never written to the space has no record.
          if (isRecordGone(e) || isRepoAbsent(e)) return null;
          throw e;
        }
      };
      const there = await read();
      if (there) {
        if (sameMoveContent(there.value, record)) return { cid: there.cid };
        throw new Refusal("The copy there was changed after an earlier move. Both copies are kept.");
      }
      try {
        return await createSpaceRecord(f, { space: where, repo: did, collection, rkey, record });
      } catch (e) {
        // The response may have been lost, or another tab may have written
        // first. Succeed only if the record matches this copy.
        const now = await read().catch(() => null);
        if (now && sameMoveContent(now.value, record)) return { cid: now.cid };
        throw e;
      }
    },
    { fresh: true },
  );
}

/**
 * Whether a record matches what a move would write, ignoring createdAt and
 * updatedAt. A record without createdAt gets a new one on each attempt, and
 * updatedAt alone is not a real edit.
 */
export function sameMoveContent(value: unknown, record: object): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const strip = (v: Record<string, unknown>) => {
    const { createdAt: _c, updatedAt: _u, ...rest } = v;
    return recordJson(rest);
  };
  return strip(value as Record<string, unknown>) === strip(record as Record<string, unknown>);
}

/**
 * Trim text to a lexicon's grapheme and UTF-8 byte limits without splitting
 * a grapheme. Hosts do not validate writes, so the client has to enforce
 * the limits.
 */
export function fitText(text: string, maxGraphemes: number, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (text.length <= maxGraphemes && encoder.encode(text).length <= maxBytes) return text;
  const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)]
    .slice(0, maxGraphemes)
    .map((s) => s.segment);
  let bytes = segments.reduce((n, s) => n + encoder.encode(s).length, 0);
  while (segments.length > 0 && bytes > maxBytes) bytes -= encoder.encode(segments.pop()!).length;
  return segments.join("");
}

/** A name cleaned, trimmed and fitted to the about record's limits. */
export function cleanName(name: string): string {
  return fitText(plainLabel(name), MAX_NAME_GRAPHEMES, MAX_NAME_BYTES).trim();
}

/**
 * The space's name, from the owner's about record only. Any member can
 * write an about record to their own repo, and those are ignored.
 */
export function nameFromRecords(records: SpaceRecord[], authority: string): string | null {
  for (const r of records) {
    if (r.collection !== ABOUT_COLLECTION || r.rkey !== "self" || r.author !== authority) continue;
    const v = r.value as { name?: unknown } | null;
    if (v && typeof v.name === "string" && plainLabel(v.name)) return plainLabel(v.name);
  }
  return null;
}

// ---- mounts: the home space's list of shared spaces -----------------------

export interface Mount {
  rkey: string;
  space: string;
  kind: MountKind;
  /** The space's owner, who manages its members. */
  owner: string;
  /** The last known name, shown before the space loads. */
  name?: string;
  createdAt: string;
}

/**
 * Read a mount record. Returns null if it does not point at a mountable
 * space, so a bad record does not show up as a calendar that cannot open.
 */
export function mountFromRecord(r: { rkey: string; value: unknown }): Mount | null {
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<string, unknown>;
  if (typeof v.space !== "string") return null;
  const shared = mountedSpaceOf(v.space);
  if (!shared || !shared.authority.startsWith("did:")) return null;
  const name = typeof v.name === "string" && plainLabel(v.name) ? plainLabel(v.name) : undefined;
  return {
    rkey: r.rkey,
    space: shared.uri,
    kind: shared.kind,
    owner: shared.authority,
    ...(name ? { name } : {}),
    createdAt:
      typeof v.createdAt === "string" ? v.createdAt : (tidToDate(r.rkey)?.toISOString() ?? ""),
  };
}

const oldestFirst = (a: Mount, b: Mount) => compareInstants(a.createdAt, b.createdAt);

/** The mounts in the home space, for code outside React. */
export async function listMounts(did: string): Promise<Mount[]> {
  return (await readHomeRecords(did))
    .filter((r) => r.collection === MOUNT_COLLECTION)
    .map(mountFromRecord)
    .filter((m): m is Mount => m !== null)
    .sort(oldestFirst);
}

/** Mounts from the home space, oldest first, optionally filtered by kind. */
export function useMounts(kind?: MountKind): {
  mounts: Mount[];
  isLoading: boolean;
  /** The read error, if any. When set, an empty list does not mean there are no shared spaces. */
  error: unknown;
  /** True while refetching. A space just added may not be listed yet. */
  isFetching: boolean;
  refresh: () => void;
} {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const home = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(home);
  const contents = useSpaceContents(home, access.data);
  const mounts = useMemo(
    () =>
      (contents.data?.records ?? [])
        .filter((r) => r.collection === MOUNT_COLLECTION && r.author === session?.did)
        .map(mountFromRecord)
        .filter((m): m is Mount => m !== null && (!kind || m.kind === kind))
        .sort(oldestFirst)
        // One entry per space, even if several records point at it.
        .filter((m, i, all) => all.findIndex((x) => x.space === m.space) === i),
    [contents.data?.records, session?.did, kind],
  );
  // As in useConversations: the first mount can be my first record in the
  // home space, so access is refetched too until it lists me as a writer.
  const ready = access.data?.state === "ready" && access.data.repos.some((r) => r.did === session?.did);
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
        q.queryKey[0] === "my-spaces" ||
        (!ready && q.queryKey[0] === "space-access" && q.queryKey[2] === home),
    });
  }, [queryClient, home, ready]);
  return {
    mounts,
    isLoading: access.isLoading || contents.isLoading,
    error: homeReadError(session?.did, access, contents),
    isFetching: access.isFetching || contents.isFetching,
    refresh,
  };
}


/**
 * Add a mount for a space, or update its name. The key comes from the space
 * URI, so repeated calls write the same record. An existing mount keeps its
 * key, its createdAt (used for ordering) and, if no name is given, its name.
 */
export async function rememberMount(did: string, space: string, name?: string): Promise<void> {
  const shared = mountedSpaceOf(space);
  if (!shared) throw new Refusal("This space can't be added to your list.");
  const existing = (await listMounts(did)).find((m) => m.space === shared.uri);
  const clean = name ? cleanName(name) : (existing?.name ?? "");
  await withHomeSpace(did, ({ fetch: f, space: home }) =>
    putSpaceRecord(f, {
      space: home,
      repo: did,
      collection: MOUNT_COLLECTION,
      rkey: existing?.rkey ?? spaceListKey(shared.uri),
      record: {
        $type: MOUNT_COLLECTION,
        space: shared.uri,
        ...(clean ? { name: clean } : {}),
        createdAt: existing?.createdAt || new Date().toISOString(),
      },
    }),
  );
}

/**
 * The record key for a space's mount or saved invite in the home space.
 * Types other than chat, calendar, list and folder get "space:" plus the
 * escaped space URI. Keys over 512 characters are trimmed and end in a hash.
 */
export function spaceListKey(space: string): string {
  const shared = mountedSpaceOf(space);
  if (shared?.kind !== "space") return spacePointerKey(space);
  const whole = `${shared.authority}/${shared.spaceType}/${shared.skey}`;
  const key = `space:${rkeySafe(whole)}`;
  if (key.length <= 512) return key;
  const head = "spacecut:";
  const tail = `~${fnv1a(whole)}`;
  return `${head}${rkeySafe(whole).slice(0, 512 - head.length - tail.length)}${tail}`;
}

/** Remove every mount record for a space, whatever its key. */
export async function forgetMount(did: string, space: string): Promise<void> {
  const mine = (await listMounts(did)).filter((m) => m.space === space);
  if (mine.length === 0) return;
  const f = await requireSessionFetch(did);
  const home = homeSpaceUri(did);
  for (const m of mine) {
    await deleteSpaceRecord(f, { space: home, repo: did, collection: MOUNT_COLLECTION, rkey: m.rkey });
  }
}

// ---- making, naming, sharing ------------------------------------------------

/**
 * Create a shared calendar, list or folder: the space, its name, its
 * members, a mount in the home space, and an invite to each person through
 * the syncer. Returns the space URI and anyone whose invite failed (they
 * are still members and can open it from a link).
 */
export async function createShared(
  did: string,
  kind: SharedKind,
  name: string,
  people: string[],
): Promise<{ space: string; notInvited: string[] }> {
  const clean = cleanName(name);
  if (!clean) throw new Refusal("Give it a name.");
  const f = await requireSessionFetch(did);
  // Publish the member list so members can see each other.
  const created = await createSpace(f, { type: TYPE_OF[kind], policy: { kind: "members", publishMembers: true } });
  const shared = created.uri ? sharedSpaceOf(created.uri) : null;
  if (!shared || shared.kind !== kind) {
    // Delete a space of the wrong kind.
    if (created.uri) await deleteSpace(f, created.uri).catch(() => {});
    throw new XrpcError(502, "InvalidResponse", "Could not create it.");
  }
  const others = [...new Set(people)].filter((p) => p !== did);
  try {
    await putSpaceRecord(f, {
      space: shared.uri,
      repo: did,
      collection: ABOUT_COLLECTION,
      rkey: "self",
      record: { $type: ABOUT_COLLECTION, name: clean, createdAt: new Date().toISOString() },
    });
    for (const p of others) await putMember(f, { space: shared.uri, did: p, read: true, write: true });
    await rememberMount(did, shared.uri, clean);
  } catch (e) {
    // Delete the partial space so retries do not leave one behind each
    // time, and remove its mount in case that write succeeded. If the
    // delete fails, keep the mount so the space shows in Calendar or Tasks
    // and can be deleted from there.
    if (await deleteHalfMade(did, f, shared.uri)) await forgetMount(did, shared.uri).catch(() => {});
    else await rememberMount(did, shared.uri, clean).catch(() => {});
    throw e;
  }
  return { space: shared.uri, notInvited: await inviteAll(did, shared.uri, others) };
}

/**
 * Invite each person through the syncer and return those whose invite
 * failed. Stops trying after a daily limit (429) or a sign-in that cannot
 * send invites, since the rest would fail the same way.
 */
async function inviteAll(did: string, space: string, people: string[]): Promise<string[]> {
  const notInvited: string[] = [];
  let stopped = false;
  for (const p of people) {
    if (stopped) {
      notInvited.push(p);
      continue;
    }
    try {
      await sendInvite(did, p, space);
    } catch (e) {
      notInvited.push(p);
      // Timeouts and network errors affect only this request. A plain
      // Error means the sign-in cannot get a token, and 429 is the daily cap.
      const transient = e instanceof DOMException || e instanceof TypeError;
      if (e instanceof XrpcError ? e.status === 429 : !transient) stopped = true;
    }
  }
  return notInvited;
}

/** Resend an invite to one person. */
export async function inviteAgain(did: string, space: string, person: string): Promise<void> {
  await sendInvite(did, person, space);
}

/** Rename a space the user owns by updating the owner's about record. */
export async function renameShared(did: string, space: string, name: string): Promise<void> {
  const shared = sharedSpaceOf(space);
  if (!shared || shared.authority !== did) {
    throw new Refusal("Only the owner can rename it.", 403, "NotSpaceAuthority");
  }
  const clean = cleanName(name);
  if (!clean) throw new Refusal("Give it a name.");
  const f = await requireSessionFetch(did);
  const now = new Date().toISOString();
  // Keep the original createdAt.
  let createdAt = now;
  try {
    const current = await getRecord(f, null, { space: shared.uri, repo: did, collection: ABOUT_COLLECTION, rkey: "self" });
    const was = (current.value as { createdAt?: unknown } | undefined)?.createdAt;
    if (typeof was === "string" && was) createdAt = was;
  } catch (e) {
    // A missing about record is fine. This is the first name.
    if (!(e instanceof XrpcError && e.error === "RecordNotFound")) throw e;
  }
  await putSpaceRecord(f, {
    space: shared.uri,
    repo: did,
    collection: ABOUT_COLLECTION,
    rkey: "self",
    record: { $type: ABOUT_COLLECTION, name: clean, createdAt, updatedAt: now },
  });
  await rememberMount(did, shared.uri, clean);
}

/**
 * Add people to a space the user owns, then invite them (the protocol does
 * not notify new members). The first failed add stops the rest, but
 * everyone added before it is still invited. Returns who was not invited,
 * who was not added, and the error that stopped it.
 */
export async function addPeople(
  did: string,
  space: string,
  people: string[],
): Promise<{ notInvited: string[]; notAdded: string[]; stopped?: unknown }> {
  const shared = sharedSpaceOf(space);
  if (!shared || shared.authority !== did) {
    throw new Refusal("Only the owner can add people.", 403, "NotSpaceAuthority");
  }
  const f = await requireSessionFetch(did);
  // Re-read the member list, since another session may have changed it
  // and the write has no precondition. Existing members keep their flags.
  const listed = new Set((await listAllMembers(f, shared.uri)).map((m) => m.did));
  const wanted = [...new Set(people)].filter((p) => p !== did && !listed.has(p));
  const added: string[] = [];
  let stopped: unknown;
  for (const p of wanted) {
    try {
      // If the response is lost, the add still counts once the list shows them.
      await addMember(f, { space: shared.uri, did: p, read: true, write: true });
      added.push(p);
    } catch (e) {
      stopped = e;
      break;
    }
  }
  const notAdded = wanted.filter((p) => !added.includes(p));
  const notInvited = added.length > 0 ? await inviteAll(did, shared.uri, added) : [];
  return added.length === wanted.length ? { notInvited, notAdded } : { notInvited, notAdded, stopped };
}

/**
 * Remove someone from a space the user owns. Their records stay in their
 * repo but drop out of the space's listings. Anyone who knows a record's key
 * can still fetch it, and the removed person's credential works until it
 * expires. Resolves once the host removes them. The syncer is notified
 * after, and `notified` resolves to whether that succeeded.
 */
export async function removePerson(
  did: string,
  space: string,
  person: string,
): Promise<{ notified: Promise<boolean> }> {
  const f = await requireSessionFetch(did);
  await removeMember(f, { space, member: person });
  return { notified: notifyMemberRemoved(did, space, person) };
}

/** Maximum member list pages to read (2,000 members). */
const MAX_MEMBER_PAGES = 20;

/** Owned spaces this page load has already asked to publish members for. */
const publishing = new Set<string>();

/**
 * Ask the host to publish the member list of an owned space created before
 * member lists were published. Best effort, once per page load.
 */
function publishOwnMembers(did: string, f: SessionFetch, space: string): void {
  const key = `${did}\n${space}`;
  if (publishing.has(key)) return;
  publishing.add(key);
  void describeSpace(f, null, space)
    .then(({ config }) => publishMemberList(f, space, config))
    .catch(() => publishing.delete(key));
}

/**
 * The people in a space. The owner reads the member list directly. Other
 * members read the published copy, or the writer list if none is
 * published. `fromMemberList` says which source was used.
 */
export async function listPeople(
  did: string,
  space: string,
  canPublish: boolean,
): Promise<{ people: string[]; fromMemberList: boolean }> {
  const shared = sharedSpaceOf(space);
  if (!shared) return { people: [], fromMemberList: false };
  const f = await requireSessionFetch(did);
  if (shared.authority === did) {
    const out: string[] = [did];
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 1; ; page++) {
      const res = await listMembers(f, { space: shared.uri, limit: 100, cursor });
      for (const m of res.members) if ((m.read || m.write) && !out.includes(m.did)) out.push(m.did);
      if (!res.cursor) break;
      // A partial list would hide members the owner could not then see or
      // remove, so a repeated cursor or too many pages is an error.
      if (seen.has(res.cursor) || page >= MAX_MEMBER_PAGES) {
        throw new XrpcError(502, "MemberListTooLong", "Couldn't read the whole member list.");
      }
      seen.add(res.cursor);
      cursor = res.cursor;
    }
    if (canPublish) publishOwnMembers(did, f, shared.uri);
    return { people: out, fromMemberList: true };
  }
  const credential = await getSpaceCredential(did, f, shared.uri);
  const identity = await resolveIdentity(shared.authority);
  if (!identity?.spaceHost) throw new XrpcError(502, "ServiceNotResolvable", "Could not find the owner's host.");
  const published = await listPublishedMembers(credential.fetch, identity.spaceHost, {
    space: shared.uri,
    authority: shared.authority,
  }).catch(() => null);
  if (published) {
    const out = [shared.authority];
    for (const m of published) if ((m.read || m.write) && !out.includes(m.did)) out.push(m.did);
    return { people: out, fromMemberList: true };
  }
  const { repos } = await collectRepoPages((cursor) =>
    listWriters(credential.fetch, identity.spaceHost, { space: shared.uri, limit: 100, cursor }),
  );
  // Writers only, the most a member can see. The owner wrote the name
  // record, so they are always included.
  const out = [shared.authority, ...repos.map((r) => r.did).filter((d) => d !== shared.authority)];
  return { people: out, fromMemberList: false };
}

/**
 * Accept someone else's space from an invite or link. Adds the mount only
 * after the space's host issues a credential.
 */
export async function acceptShared(did: string, space: string, name?: string): Promise<string> {
  const shared = mountedSpaceOf(space);
  if (!shared) throw new Refusal("This space can't be added to your list.");
  let uri = shared.uri;
  if (!shared.authority.startsWith("did:")) {
    const identity = await resolveIdentity(shared.authority);
    if (!identity?.did) throw new Refusal(`No account found for ${shared.authority}.`);
    uri = formatSpaceUri(identity.did, shared.spaceType, shared.skey);
  }
  const f = await requireSessionFetch(did);
  // Force a fresh credential. A cached one may predate a removal, and an
  // old invite or link should not re-add a space the user was removed from.
  await getSpaceCredential(did, f, uri, { maxAgeMs: 0 });
  await rememberMount(did, uri, name);
  unhideVolume(did, uri);
  return uri;
}

/**
 * Leave a space someone else owns: delete the user's records in it, then
 * remove the mount. Records are read from the user's own repo, which works
 * even after removal or deletion of the space. Otherwise they would stay on
 * the PDS and reappear if the user were added back. The owner's member list
 * is unchanged until the owner removes the user.
 */
export async function leaveShared(did: string, space: string): Promise<void> {
  await whileEnding(space, async () => {
    const f = await requireSessionFetch(did);
    let records: { collection: string; rkey: string }[] = [];
    try {
      records = (await readRepoRecords(f, null, { space, repo: did })).records;
    } catch (e) {
      // Only a missing space means there is nothing to delete (a repo that
      // was never created returns an empty list). On any other error, keep
      // the mount since the records were not found.
      if (!isRepoAbsent(e)) throw e;
    }
    for (const r of records) {
      await deleteSpaceRecord(f, { space, repo: did, collection: r.collection, rkey: r.rkey });
    }
    await forgetMount(did, space);
    // The PDS may keep listing the space even with no records left.
    hideVolume(did, space);
  });
}

/** Delete a space the user owns, along with everyone's records in it. */
export async function endShared(did: string, space: string): Promise<void> {
  await whileEnding(space, async () => {
    const f = await requireSessionFetch(did);
    try {
      await deleteSpace(f, space);
    } catch (e) {
      if (interpretMintFailure(e) !== "absent") throw e;
    }
    forgetSpaceCredential(did, space);
    await forgetMount(did, space);
  });
}

/** Count of in-progress file uploads per shared folder. */
const adding = new Map<string, number>();
/** Spaces currently being deleted or left. */
const ending = new Set<string>();

/**
 * Mark a shared folder as receiving files. Deleting or leaving it is
 * refused until released, and no upload starts while it is being deleted
 * or left. Returns a release function that is safe to call twice.
 */
export function startAdding(space: string): () => void {
  if (ending.has(space)) throw new Refusal("This folder is being deleted or left.");
  adding.set(space, (adding.get(space) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (adding.get(space) ?? 1) - 1;
    if (left > 0) adding.set(space, left);
    else adding.delete(space);
  };
}

/** Run a delete or leave, refusing if files are uploading or one is already running. */
async function whileEnding(space: string, run: () => Promise<void>): Promise<void> {
  if (adding.has(space)) throw new Refusal("Wait for the files to finish adding.");
  if (ending.has(space)) throw new Refusal("Already being deleted or left.");
  ending.add(space);
  try {
    await run();
  } finally {
    ending.delete(space);
  }
}

/**
 * After a shared space is deleted or left, close its windows and drop its
 * cached queries. Skipped if a different account is now active.
 */
export function afterSharedGone(did: string, space: string, queryClient: QueryClient): void {
  if (useAuthStore.getState().activeSessionDid !== did) return;
  useWindows.getState().closeSpace(space);
  queryClient.removeQueries({ predicate: (q) => q.queryKey.includes(space) });
  void queryClient.invalidateQueries({ queryKey: ["my-spaces", did] });
}

// ---- reading many shared spaces at once ------------------------------------

export interface SharedView {
  mount: Mount;
  /** The owner's name, else the mount's, else a generic label. */
  name: string;
  access: SpaceAccessState | undefined;
  records: SpaceRecord[];
  /** Writers whose records could not be read and are missing from `records`. */
  failures: { did: string; message: string }[];
  /** Number of writers past the read limit, whose records are also missing. */
  truncated: number;
  isLoading: boolean;
  error: unknown;
}

/** A short note on what is missing from a view, or "" if nothing is. */
export function missingNote(view: Pick<SharedView, "failures" | "truncated">): string {
  const unread = view.failures.length;
  const parts: string[] = [];
  if (unread > 0) parts.push(`${unread} ${unread === 1 ? "person's" : "people's"} items could not be read`);
  if (view.truncated > 0) {
    parts.push(`items from ${view.truncated} more ${view.truncated === 1 ? "person are" : "people are"} not shown`);
  }
  return parts.join(" · ");
}

/**
 * Read every mounted space of one kind. A failure in one space is reported
 * on its view and does not affect the others.
 */
export function useSharedViews(kind: SharedKind): {
  views: SharedView[];
  isLoading: boolean;
  refresh: (space?: string) => void;
  refreshMounts: () => void;
  /** The error from reading the mounts. When set, missing views are unknown, not absent. */
  mountsError: unknown;
  /** True while the mounts are refetching. */
  mountsFetching: boolean;
} {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const {
    mounts,
    isLoading: mountsLoading,
    error: mountsError,
    isFetching: mountsFetching,
    refresh: refreshMounts,
  } = useMounts(kind);
  const accesses = useQueries({
    queries: mounts.map((m) => spaceAccessQueryOptions(session?.did, m.space)),
  });
  const contents = useQueries({
    queries: mounts.map((m, i) => spaceContentsQueryOptions(m.space, accesses[i]?.data)),
  });
  const contentData = useLastData(
    mounts.map((m) => `${session?.did}|${m.space}`),
    contents.map((c) => c.data),
  ).map((kept, i) => retainedContents(kept, contents[i]?.data, accesses[i]?.data));
  const views = mounts.map((mount, i): SharedView => {
    const access = accesses[i]?.data;
    const records = contentData[i]?.records ?? [];
    const failed =
      access && access.state !== "ready" && access.state !== "no-session" ? access.error : null;
    return {
      mount,
      name: nameFromRecords(records, mount.owner) ?? mount.name ?? `Shared ${KIND_NOUN[kind]}`,
      access,
      records,
      failures: contentData[i]?.failures ?? [],
      truncated: contentData[i]?.truncatedRepos ?? 0,
      isLoading: !!accesses[i]?.isLoading || !!contents[i]?.isLoading,
      error: accesses[i]?.error ?? contents[i]?.error ?? failed,
    };
  });
  const refresh = useCallback(
    (space?: string) => {
      void queryClient.invalidateQueries({
        predicate: (q) =>
          (q.queryKey[0] === "space-access" &&
            (space ? q.queryKey[2] === space : mounts.some((m) => m.space === q.queryKey[2]))) ||
          (q.queryKey[0] === "space-contents" &&
            (space ? q.queryKey[1] === space : mounts.some((m) => m.space === q.queryKey[1]))),
      });
    },
    [queryClient, mounts],
  );
  return {
    views,
    isLoading: mountsLoading || views.some((v) => v.isLoading && v.records.length === 0),
    refresh,
    refreshMounts,
    mountsError,
    mountsFetching,
  };
}

/** A record's URI inside a space. */
export function recordUriIn(space: string, author: string, collection: string, rkey: string): string {
  return `${space}/${author}/${collection}/${rkey}`;
}
