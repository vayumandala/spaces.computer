"use client";

/**
 * A chat space's member list, with each member's read and write flags.
 * The owner reads it from the host. Everyone else reads the copy the host
 * publishes in the owner's repo when publishMembers is on.
 */

import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { useAuthStore } from "@/stores/auth";
import { sessionCanCallSyncer, sessionCanManage, SYNCER_LXM_MEMBERS } from "@/lib/spaces/scopes";
import { listAllMembers, listPublishedMembers, publishMemberList, type SpaceMember } from "@/lib/spaces/client";
import { XrpcError } from "@/lib/spaces/errors";
import { sendRoster } from "@/lib/spaces/live";
import { CHAT_TYPE } from "@/lib/spaces/chat";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import type { SpaceAccessState } from "./use-spaces";

export const membersKey = (did: string, space: string) => ["members", did, space] as const;

type Ready = Extract<SpaceAccessState, { state: "ready" }>;

/** Whether a space is a chat. Chats are the only spaces whose members are sent to the syncer. */
export function isChat(space: string): boolean {
  const parsed = parseAtIdentifier(space);
  return parsed.kind === "space" && parsed.spaceType === CHAT_TYPE;
}

/** Members the syncer may push to about a chat (everyone with read access). */
export function rosterOf(members: Pick<SpaceMember, "did" | "read">[]): string[] {
  return members.filter((m) => m.read).map((m) => m.did);
}

function activeSessionFor(did: string) {
  const auth = useAuthStore.getState();
  return auth.activeSessionDid === did ? auth.sessions.find((s) => s.did === did) : null;
}

export async function readOwnerMembers(did: string, space: string): Promise<SpaceMember[]> {
  const f = await getSessionFetch(did);
  if (!f) throw new XrpcError(401, "SessionExpired", "Sign in again");
  const all = await listAllMembers(f, space);
  // The relay checks its own RPC grant, independently of PDS membership management.
  if (isChat(space) && sessionCanCallSyncer(activeSessionFor(did), SYNCER_LXM_MEMBERS)) {
    void sendRoster(did, space, rosterOf(all));
  }
  return all;
}

export function useChatMembers(did: string | null, space: string, owner: boolean) {
  return useQuery({
    queryKey: membersKey(did ?? "", space),
    enabled: !!did && owner,
    queryFn: () => readOwnerMembers(did!, space),
  });
}

/**
 * The member list a chat's host publishes, for members other than the
 * owner. Null when none is published or it can't be read, in which case
 * only the writer list is available. Refetched whenever the owner's repo
 * changes, since the host writes it there.
 */
export function usePublishedMembers(did: string | null, space: string, ready: Ready | null, enabled: boolean) {
  const authority = ready?.authorityDid ?? "";
  const rev = ready?.repos.find((r) => r.did === authority)?.repoRev ?? "";
  return useQuery({
    queryKey: [...membersKey(did ?? "", space), "published", rev],
    enabled: !!did && !!ready && enabled,
    // Keep the previous result while refetching, for the same account and chat only.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === (did ?? "") && prevQuery?.queryKey[2] === space ? prev : undefined,
    queryFn: async (): Promise<SpaceMember[] | null> => {
      try {
        return await listPublishedMembers(ready!.credential.fetch, ready!.spaceHost, { space, authority });
      } catch {
        return null;
      }
    },
  });
}

/** Chats whose member list this page has already asked to be published. */
const publishing = new Set<string>();

/**
 * For chats I own that were created before member publishing, asks the
 * host to publish the member list once per page load. Best effort, since
 * the chat works either way.
 */
export function usePublishOwnMembers(did: string | null, space: string, ready: Ready | null) {
  const config = ready && did && ready.authorityDid === did ? ready.config : null;
  useEffect(() => {
    if (!did || !config) return;
    const key = `${did}\n${space}`;
    if (publishing.has(key)) return;
    publishing.add(key);
    void (async () => {
      const f = await getSessionFetch(did);
      if (!f) throw new Error("signed out");
      if (!sessionCanManage(activeSessionFor(did))) {
        publishing.delete(key);
        return;
      }
      await publishMemberList(f, space, config);
    })().catch(() => publishing.delete(key));
  }, [did, space, config]);
}

/**
 * Whether someone can be added to a chat. Adding overwrites both flags, so
 * it needs the complete member list. Without it, a member with restricted
 * flags could be overwritten.
 */
export function addVerdict(listed: Pick<SpaceMember, "did">[] | undefined, who: string): "no-list" | "already" | "add" {
  if (!listed) return "no-list";
  return listed.some((m) => m.did === who) ? "already" : "add";
}
