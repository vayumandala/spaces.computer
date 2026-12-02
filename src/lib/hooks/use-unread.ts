"use client";

/**
 * Unread state for chats, computed without reading messages. A chat is
 * unread when the others' newest rev is past the conversation's readUpTo.
 * A rev from a live notice only counts for a minute. Muted chats are never
 * unread.
 */

import { create } from "zustand";
import type { Conversation } from "@/lib/spaces/chat";
import { isMuted, usePreferences } from "@/lib/spaces/preferences";
import { plausibleRev } from "@/lib/spaces/tid";
import { useChatPeers } from "./use-chat-peers";

interface SignalsState {
  /** space → newest rev a live notice reported from another writer. */
  latest: Record<string, string>;
  bump: (space: string, rev: string) => void;
  clear: () => void;
}

/** How long a rev from the live stream counts. */
const SIGNAL_MS = 60_000;
const expiries = new Map<string, ReturnType<typeof setTimeout>>();

/** Revs from the live stream, fed by the desktop's write handler. */
export const useUnreadSignals = create<SignalsState>((set, get) => ({
  latest: {},
  bump: (space, rev) => {
    if (!plausibleRev(rev)) return;
    const held = get().latest[space];
    // A newer rev is already held. Keep it and its timer.
    if (held && held >= rev) return;
    set((s) => ({ latest: { ...s.latest, [space]: rev } }));
    clearTimeout(expiries.get(space));
    expiries.set(space, setTimeout(() => {
      expiries.delete(space);
      set((s) => {
        const { [space]: _gone, ...rest } = s.latest;
        return { latest: rest };
      });
    }, SIGNAL_MS));
  },
  clear: () => {
    for (const t of expiries.values()) clearTimeout(t);
    expiries.clear();
    set({ latest: {} });
  },
}));

export type UnreadMap = Record<string, boolean>;

/**
 * Which conversations have unseen messages. A chat whose host can't be
 * reached counts as read, so its badge can't get stuck. Muted chats count
 * as read too.
 */
export function useUnread(did: string | null, conversations: Conversation[]): UnreadMap {
  const signals = useUnreadSignals((s) => s.latest);
  const peers = useChatPeers(did, conversations);
  const { prefs } = usePreferences();
  const out: UnreadMap = {};
  conversations.forEach((c) => {
    if (isMuted(prefs, c.space)) {
      out[c.space] = false;
      return;
    }
    const fromList = peers[c.space]?.newest ?? null;
    const fromSignal = signals[c.space] ?? null;
    const newest = [fromList, fromSignal].filter((r): r is string => !!r).sort().pop() ?? null;
    out[c.space] = !!newest && (!c.readUpTo || newest > c.readUpTo);
  });
  return out;
}

/** Number of unread chats, for badges. */
export function useUnreadCount(did: string | null, conversations: Conversation[]): number {
  const map = useUnread(did, conversations);
  return Object.values(map).filter(Boolean).length;
}
