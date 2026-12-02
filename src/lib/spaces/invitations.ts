"use client";

/**
 * Pending invites, stored in the home space as computer.spaces.invitation
 * records. The syncer delivers the notification, and the invite is saved
 * here once it arrives. At most MAX_SAVED_INVITES are kept.
 */

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveSession } from "@/stores/auth";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { useSpaceAccess, useSpaceContents, wasRead } from "@/lib/hooks/use-spaces";
import { deleteSpaceRecord, putSpaceRecord } from "./client";
import { CHAT_TYPE } from "./chat";
import { XrpcError } from "./errors";
import { INVITATION_COLLECTION, homeReadError, homeSpaceUri, readHomeRecords, withHomeSpace } from "./home";
import type { InviteReach } from "./preferences";
import { mountedSpaceOf, spaceListKey, type MountKind } from "./shared";
import { compareInstants } from "./tid";
import { parseAtIdentifier } from "./uri";

export type InvitationKind = "chat" | MountKind;

export interface Invitation {
  rkey: string;
  space: string;
  kind: InvitationKind;
  from: string;
  receivedAt: string;
}

/**
 * The kind of space an invite is for: a chat, a shared calendar, list or
 * folder, another space ("space"), or null for a home space or non-space.
 */
export function invitationKindOf(space: string): InvitationKind | null {
  const parsed = parseAtIdentifier(space);
  if (parsed.kind !== "space") return null;
  if (parsed.spaceType === CHAT_TYPE) return "chat";
  return mountedSpaceOf(parsed.uri)?.kind ?? null;
}

/**
 * Whether a valid invite is accepted automatically: a chat from a contact,
 * or any chat when reach is "open". Other spaces always wait in Invites,
 * even from contacts, because the sender can't vouch for the other members,
 * and accepting every chat shouldn't mean accepting every space.
 */
export function opensOnItsOwn(kind: InvitationKind, reach: InviteReach, fromContact: boolean): boolean {
  return kind === "chat" && reach !== "nobody" && (reach === "open" || fromContact);
}

/**
 * Whether a pending invite's sender can be resolved without contacting a
 * host they control. A did:plc resolves via the PLC directory and the app's
 * handle resolvers, but a did:web document is served by the sender's own
 * host. Until the invite is accepted, did:web senders are shown by DID.
 */
export function nameableUnasked(did: string): boolean {
  return did.startsWith("did:plc:");
}

/**
 * Parse an invitation record. The space must be a kind this app opens, and
 * the sender must be the space's owner, since only the owner can add members.
 */
export function invitationFromRecord(r: { rkey: string; value: unknown }): Invitation | null {
  const v = (typeof r.value === "object" && r.value !== null ? r.value : {}) as Record<string, unknown>;
  if (typeof v.space !== "string" || typeof v.from !== "string") return null;
  const parsed = parseAtIdentifier(v.space);
  if (parsed.kind !== "space" || parsed.authority.raw !== v.from || !v.from.startsWith("did:")) return null;
  const kind = invitationKindOf(parsed.uri);
  if (!kind) return null;
  return {
    rkey: r.rkey,
    space: parsed.uri,
    kind,
    from: v.from,
    receivedAt: typeof v.receivedAt === "string" ? v.receivedAt : "",
  };
}

const newestFirst = (a: Invitation, b: Invitation) => compareInstants(b.receivedAt, a.receivedAt);

/** Pending invites, for code outside React. */
export async function listInvitations(did: string): Promise<Invitation[]> {
  return (await readHomeRecords(did))
    .filter((r) => r.collection === INVITATION_COLLECTION)
    .map(invitationFromRecord)
    .filter((i): i is Invitation => i !== null)
    .sort(newestFirst);
}

/**
 * Pending invites, newest first. `complete` is true when the list has
 * everything saved: the home space was fully read, or there is no home
 * space (or none of my records in it) yet. A failed read gives an empty,
 * incomplete list that shouldn't be acted on.
 */
export function useInvitations(): {
  invitations: Invitation[];
  isLoading: boolean;
  complete: boolean;
  /** The load error, or null while loading or after a successful read. */
  error: unknown;
  refresh: () => void;
} {
  const session = useActiveSession();
  const queryClient = useQueryClient();
  const home = session ? homeSpaceUri(session.did) : null;
  const access = useSpaceAccess(home);
  const contents = useSpaceContents(home, access.data);
  const invitations = useMemo(
    () =>
      (contents.data?.records ?? [])
        .filter((r) => r.collection === INVITATION_COLLECTION && r.author === session?.did)
        .map(invitationFromRecord)
        .filter((i): i is Invitation => i !== null)
        .sort(newestFirst),
    [contents.data?.records, session?.did],
  );
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
        (q.queryKey[0] === "space-access" && q.queryKey[2] === home),
    });
  }, [queryClient, home]);
  const me = session?.did;
  const state = access.data?.state;
  const written = state === "ready" && access.data?.state === "ready" && access.data.repos.some((r) => r.did === me);
  const complete =
    state === "absent" ||
    (state === "ready" && !written) ||
    (written && !!me && !!contents.data && wasRead(contents.data, me));
  return {
    invitations,
    isLoading: access.isLoading || contents.isLoading,
    complete,
    error: homeReadError(me, access, contents),
    refresh,
  };
}

/**
 * Max pending invites. The syncer holds at most 50 per person for a week
 * and drops each one once it's saved here, so the cap has to apply here
 * too or strangers could fill the home space. When full, the oldest invite
 * from the most frequent sender is dropped, as the syncer does. Keep equal
 * to the syncer's MAX_PENDING_PER_RECIPIENT.
 */
export const MAX_SAVED_INVITES = 50;

/** Public Suffix List lookup, loaded the first time a did:web sender is counted. */
let registrable: ((host: string) => string | null) | null = null;
let loadingRegistrable: Promise<void> | null = null;

/**
 * The identity a sender is counted under, matching the syncer. A did:plc
 * counts as itself. All did:webs under one registrable domain count as one,
 * because they are free to create. Keep equal to the syncer's holderOf.
 * The suffix list is large and did:web senders are rare, so it is loaded
 * lazily. Until it loads, a did:web counts by its host.
 */
export function senderHolder(did: string): string {
  if (!did.startsWith("did:web:")) return did;
  let host = did.slice("did:web:".length).split(":")[0];
  try {
    host = decodeURIComponent(host);
  } catch {
    // Use the raw host. It still identifies one holder.
  }
  host = host.split(":")[0].toLowerCase();
  if (!registrable) {
    loadingRegistrable ??= import("tldts").then(
      ({ getDomain }) => {
        registrable = (h) => getDomain(h, { allowPrivateDomains: true });
      },
      () => {
        // Load failed. Count did:webs by host from now on, without retrying.
        registrable = () => null;
      },
    );
    return `did:web:${host}`;
  }
  return `did:web:${registrable(host) ?? host}`;
}

/** Wait for the suffix list before dropping an invite, so every device picks the same one. */
export async function registrableReady(): Promise<void> {
  senderHolder("did:web:example.com");
  await loadingRegistrable;
}

/** Whether senders are counted the same way the syncer counts them: no did:web senders, or the list has loaded. */
export function holdersKnown(saved: { from: string }[]): boolean {
  return !!registrable || !saved.some((i) => i.from.startsWith("did:web:"));
}

/**
 * The next invite to drop: the oldest from the most frequent sender, with
 * did:web senders grouped by domain. Ties break by sender, then space, so
 * every device picks the same invite regardless of list order.
 */
function nextToShed<T extends { from: string; at: number; space?: string }>(saved: T[]): T | null {
  const counts = new Map<string, number>();
  for (const i of saved) counts.set(senderHolder(i.from), (counts.get(senderHolder(i.from)) ?? 0) + 1);
  let sender: string | null = null;
  for (const [from, n] of counts) {
    const best = sender === null ? -1 : (counts.get(sender) ?? 0);
    if (n > best || (n === best && sender !== null && from < sender)) sender = from;
  }
  const theirs = saved.filter((i) => senderHolder(i.from) === sender);
  if (theirs.length === 0) return null;
  return theirs.reduce((a, b) => (b.at < a.at || (b.at === a.at && (b.space ?? "") < (a.space ?? "")) ? b : a));
}

/** The invite to drop to make room for one more, or null if there is room. */
export function inviteToShed<T extends { from: string; at: number; space?: string }>(
  saved: T[],
  max = MAX_SAVED_INVITES,
): T | null {
  if (saved.length < max) return null;
  return nextToShed(saved);
}

/**
 * The invites to drop so at most `max` remain, in drop order. Two devices
 * saving at once can go over the cap, and the next full read of the home
 * space trims it back.
 */
export function invitesOverCap<T extends { from: string; at: number; space?: string }>(
  saved: T[],
  max = MAX_SAVED_INVITES,
): T[] {
  const left = [...saved];
  const out: T[] = [];
  while (left.length > max) {
    const next = nextToShed(left);
    if (!next) break;
    out.push(next);
    left.splice(left.indexOf(next), 1);
  }
  return out;
}

/**
 * Save an invite. The key is derived from the space, so a repeat invite
 * overwrites the same record. Pass `rkey` to rewrite an invite another
 * client saved under a different key, so it isn't duplicated.
 */
export async function saveInvitation(
  did: string,
  invite: { space: string; from: string; receivedAt?: string },
  rkey: string = spaceListKey(invite.space),
): Promise<string> {
  await withHomeSpace(did, ({ fetch: f, space: home }) =>
    putSpaceRecord(f, {
      space: home,
      repo: did,
      collection: INVITATION_COLLECTION,
      rkey,
      record: {
        $type: INVITATION_COLLECTION,
        space: invite.space,
        from: invite.from,
        receivedAt: invite.receivedAt ?? new Date().toISOString(),
      },
    }),
  );
  return rkey;
}

/**
 * Remove an accepted or ignored invite: every record for the space received
 * up to `upTo` (ms), if given. Later records are new invites (saved on
 * another device, for example) and are kept.
 */
export async function dropInvitation(did: string, space: string, upTo?: number): Promise<void> {
  const mine = (await listInvitations(did)).filter((i) => {
    if (i.space !== space) return false;
    const at = Date.parse(i.receivedAt);
    return upTo === undefined || !Number.isFinite(at) || at <= upTo;
  });
  if (mine.length === 0) return;
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const home = homeSpaceUri(did);
  for (const i of mine) {
    await deleteSpaceRecord(f, { space: home, repo: did, collection: INVITATION_COLLECTION, rkey: i.rkey });
  }
}
