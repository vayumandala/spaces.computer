"use client";

/**
 * Adds conversation records for chats that have none. Watches the space
 * list and adds a conversation for each such chat space, the same way
 * accepting an invite does. Removed chats stay removed.
 */

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useMySpaces } from "@/lib/hooks/use-spaces";
import { acceptChatSpace, CHAT_TYPE, useConversations } from "@/lib/spaces/chat";
import { XrpcError } from "@/lib/spaces/errors";
import { homeSpaceUri } from "@/lib/spaces/home";
import { parseAtIdentifier } from "@/lib/spaces/uri";
import { isRemovedChat, usePreferences } from "@/lib/spaces/preferences";

/**
 * Whether a chat that could not be adopted is tried again on a later pass.
 * A refusal from the host (removed, deleted, no other members) will not
 * clear, so that chat is skipped. No answer, a host failure or a rate
 * limit can clear: a credential the host could not issue just then, or
 * preferences that could not be read.
 */
export function adoptLater(e: unknown): boolean {
  return !(e instanceof XrpcError) || e.status >= 500 || e.status === 429;
}

export function useAdoptChats(did: string | null): void {
  const spaces = useMySpaces();
  const { conversations, isLoading } = useConversations();
  const { prefs, isLoading: prefsLoading } = usePreferences();
  const queryClient = useQueryClient();
  /** Spaces already tried this session, so a failing chat is not retried in a loop. */
  const tried = useRef(new Set<string>());

  useEffect(() => {
    if (!did || !spaces.data || isLoading || prefsLoading) return;
    const known = new Set(conversations.map((c) => c.space));
    const missing: string[] = [];
    for (const s of spaces.data) {
      const p = parseAtIdentifier(s.uri);
      if (p.kind !== "space" || p.spaceType !== CHAT_TYPE) continue;
      if (known.has(p.uri) || tried.current.has(p.uri) || isRemovedChat(prefs, p.uri)) continue;
      missing.push(p.uri);
    }
    if (missing.length === 0) return;
    for (const uri of missing) tried.current.add(uri);
    void (async () => {
      let adopted = 0;
      for (const uri of missing) {
        try {
          await acceptChatSpace(did, uri, { restore: false });
          adopted += 1;
        } catch (e) {
          if (adoptLater(e)) tried.current.delete(uri);
        }
      }
      if (adopted === 0) return;
      const home = homeSpaceUri(did);
      void queryClient.invalidateQueries({
        predicate: (q) =>
          (q.queryKey[0] === "space-access" && q.queryKey[2] === home) ||
          (q.queryKey[0] === "space-contents" && q.queryKey[1] === home) ||
          q.queryKey[0] === "my-spaces",
      });
    })();
  }, [did, spaces.data, conversations, isLoading, prefs, prefsLoading, queryClient]);

  // Reset when the account changes.
  useEffect(() => {
    const seen = tried.current;
    return () => seen.clear();
  }, [did]);
}
