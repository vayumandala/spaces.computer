"use client";

/**
 * Members of each chat and their newest revs, from the space's writer list
 * (listWriters), which every member can read. The conversation record only
 * stores who the chat was started with, and the owner may have added
 * people since.
 */

import { useQueries } from "@tanstack/react-query";
import { getSessionFetch } from "@/lib/auth/oauth-client";
import { resolveIdentity } from "@/lib/identity/resolve";
import { getSpaceCredential } from "@/lib/spaces/credential";
import { collectRepoPages, listWriters } from "@/lib/spaces/client";
import { authorityOf, type Conversation } from "@/lib/spaces/chat";
import { plausibleRev } from "@/lib/spaces/tid";

export interface ChatPeers {
  /** Everyone in the chat except me, starting with the original peer. */
  others: string[];
  /** Newest rev across the other members' repos, or null. */
  newest: string | null;
  /** Newest rev across all repos including mine, i.e. when the chat last changed. */
  latest: string | null;
}

async function readPeers(did: string, c: Conversation): Promise<ChatPeers> {
  const f = await getSessionFetch(did);
  if (!f) throw new Error("Sign in again");
  const credential = await getSpaceCredential(did, f, c.space);
  const authority = authorityOf(c.space);
  const identity = await resolveIdentity(authority);
  if (!identity?.spaceHost) throw new Error("Couldn't find the space's host");
  // Read every page, since the newest rev may be on a later one.
  const { repos } = await collectRepoPages((cursor) =>
    listWriters(credential.fetch, identity.spaceHost, {
      space: c.space,
      limit: 100,
      cursor,
    }),
    { maxPages: 20 },
  );
  const others: string[] = [];
  const seen = new Set<string>([did]);
  const add = (d: string) => {
    if (seen.has(d)) return;
    seen.add(d);
    others.push(d);
  };
  add(c.peer);
  let newest: string | null = null;
  let latest: string | null = null;
  const now = Date.now();
  for (const r of repos) {
    // Skip revs in the future, or they would stay newest forever.
    const rev = plausibleRev(r.repoRev, now) ? r.repoRev : null;
    if (rev && (!latest || rev > latest)) latest = rev;
    if (r.did === did) continue;
    add(r.did);
    if (rev && (!newest || rev > newest)) newest = rev;
  }
  return { others, newest, latest };
}

/** Per space, the other members and their newest rev. */
export function useChatPeers(
  did: string | null,
  conversations: Conversation[],
): Record<string, ChatPeers | undefined> {
  const queries = useQueries({
    queries: conversations.map((c) => ({
      queryKey: ["chat-peers", did, c.space],
      enabled: !!did,
      retry: false,
      staleTime: 60_000,
      queryFn: () => readPeers(did!, c),
    })),
  });
  const out: Record<string, ChatPeers | undefined> = {};
  conversations.forEach((c, i) => {
    out[c.space] = queries[i]?.data ?? { others: [c.peer], newest: null, latest: null };
  });
  return out;
}
