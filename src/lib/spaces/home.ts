"use client";

/**
 * The home space is a private space, one per account, created on the first
 * write. All private per-account records live here. The collection
 * constants below list what it holds.
 */

import { getSessionFetch } from "@/lib/auth/oauth-client";
import { forgetSpaceCredential, getSpaceCredential } from "./credential";
import { createSpace, getRecord, interpretMintFailure, readRepoRecords, type LiveRecord } from "./client";
import { resolveIdentity } from "@/lib/identity/resolve";
import type { SessionFetch } from "./credential";
import { formatSpaceUri } from "./uri";
import { isRecordGone, XrpcError } from "./errors";
import { wasRead, type SpaceAccessState, type SpaceContents } from "@/lib/hooks/use-spaces";

export const HOME_TYPE = "computer.spaces.home";
export const NOTE_COLLECTION = "computer.spaces.note";
export const FILE_COLLECTION = "computer.spaces.file";
export const CONTACT_COLLECTION = "computer.spaces.contact";
export const TASK_COLLECTION = "computer.spaces.task";
export const JOURNAL_COLLECTION = "computer.spaces.journal";
/** An event on the calendar. */
export const EVENT_COLLECTION = "computer.spaces.event";
/** A bookmarked web address or at:// URI. */
export const BOOKMARK_COLLECTION = "computer.spaces.bookmark";
/** One record per chat: the chat space and the other person. */
export const CONVERSATION_COLLECTION = "computer.spaces.conversation";
/** Chat preferences (who can message you, blocks, mutes). One record, key self. */
export const PREFERENCES_COLLECTION = "computer.spaces.preferences";
/** One record per shared space you belong to (calendar, list or folder), pointing to it. */
export const MOUNT_COLLECTION = "computer.spaces.mount";
/** An invite to someone else's space, kept until accepted or ignored. */
export const INVITATION_COLLECTION = "computer.spaces.invitation";
/** A named group of people you share with. */
export const CIRCLE_COLLECTION = "computer.spaces.circle";

export function homeSpaceUri(did: string): string {
  return formatSpaceUri(did, HOME_TYPE, "self");
}

/**
 * Create the home space if needed and return a session fetch for it.
 * For a new account this is the first write.
 */
export async function ensureHomeSpace(did: string) {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const space = homeSpaceUri(did);
  try {
    await getSpaceCredential(did, f, space);
  } catch (e) {
    if (interpretMintFailure(e) !== "absent") throw e;
    // Share one create between concurrent first saves. SpaceAlreadyExists
    // (from another device) counts as success.
    let creating = homesCreating.get(did);
    if (!creating) {
      creating = createSpace(f, {
        type: HOME_TYPE,
        skey: "self",
        policy: { kind: "members" }, // no members = private to its owner
      })
        .then(() => undefined)
        .catch((err: unknown) => {
          if (!(err instanceof XrpcError && err.error === "SpaceAlreadyExists")) throw err;
        })
        .finally(() => homesCreating.delete(did));
      homesCreating.set(did, creating);
    }
    await creating;
  }
  return { fetch: f, space };
}

/** In-progress home space creates, by account. */
const homesCreating = new Map<string, Promise<void>>();

/**
 * Run a write against the home space. If the space was deleted from another
 * client, a cached credential still looks valid, so the write's failure is
 * the first sign. In that case recreate the space and retry once.
 */
export async function withHomeSpace<T>(
  did: string,
  run: (ctx: { fetch: SessionFetch; space: string }) => Promise<T>,
): Promise<T> {
  const ctx = await ensureHomeSpace(did);
  try {
    return await run(ctx);
  } catch (e) {
    if (interpretMintFailure(e) !== "absent") throw e;
    forgetSpaceCredential(did, ctx.space);
    return run(await ensureHomeSpace(did));
  }
}

/**
 * Read every record in the home space directly from the repo, for code
 * outside React. (Hooks use the space's contents query instead.) Returns []
 * if there is no home space yet.
 */
export async function readHomeRecords(did: string): Promise<LiveRecord[]> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const home = homeSpaceUri(did);
  let credential;
  try {
    credential = await getSpaceCredential(did, f, home);
  } catch (e) {
    if (interpretMintFailure(e) === "absent") return [];
    throw e;
  }
  const identity = await resolveIdentity(did);
  if (!identity?.pds) throw new XrpcError(502, "ServiceNotResolvable", `No PDS for ${did}`);
  try {
    return (await readRepoRecords(credential.fetch, identity.pds, { space: home, repo: did })).records;
  } catch (e) {
    // A credential minted before the space was deleted elsewhere still
    // looks valid, so the read is where we find out.
    if (interpretMintFailure(e) !== "absent") throw e;
    forgetSpaceCredential(did, home);
    return [];
  }
}

/**
 * The error that made a home-space list incomplete, or null. No home space
 * yet means an empty, complete list. A space that couldn't be opened, or
 * where my records weren't read, may be missing items. A read via the
 * oplog counts as read, since hosts without listRecords only offer that.
 */
export function homeReadError(
  did: string | undefined,
  access: { data?: SpaceAccessState; error: unknown },
  contents: { data?: SpaceContents; error: unknown },
): unknown {
  const state = access.data;
  const ownFailure = contents.data?.failures.find((f) => f.did === did);
  const wroteHere = state?.state === "ready" && state.repos.some((r) => r.did === did);
  const read = !!did && !!contents.data && wasRead(contents.data, did);
  return (
    access.error ??
    contents.error ??
    (state && state.state !== "ready" && state.state !== "absent" && state.state !== "no-session"
      ? state.error
      : null) ??
    (ownFailure ? new Error(ownFailure.message) : null) ??
    (wroteHere && contents.data && !read ? new Error("Couldn't load your records.") : null)
  );
}

/**
 * Whether one of my records still exists in a space (home if none given).
 * Returns null if the host couldn't say. Reads with my own session.
 */
export async function ownRecordThere(
  did: string,
  space: string | null | undefined,
  collection: string,
  rkey: string,
): Promise<boolean | null> {
  try {
    const f = await getSessionFetch(did);
    if (!f) return null;
    await getRecord(f, null, { space: space ?? homeSpaceUri(did), repo: did, collection, rkey });
    return true;
  } catch (e) {
    // Only treat it as gone if the host names the record as missing.
    return isRecordGone(e) ? false : null;
  }
}
