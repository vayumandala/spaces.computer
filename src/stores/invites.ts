"use client";

/**
 * Invites to chats, calendars, lists and folders. Pending invites come from
 * the syncer. Requests are saved in the home space and may come from any
 * device. An invite is trusted only after the space host issues a credential
 * for the space.
 */

import { create } from "zustand";

export interface Invite {
  /**
   * For a pending invite, the syncer id used to acknowledge it. For a saved
   * request, "saved:" plus its home-space record key (isSavedInvite). Saved
   * requests are not acknowledged.
   */
  id: string;
  /** Sender. Always the space owner. */
  from: string;
  /** The space's URI. */
  space: string;
  /** When the syncer received it, ms since epoch. */
  at: number;
}

interface InvitesState {
  /** Received but not yet checked with the space host. */
  pending: Invite[];
  /** Verified invites that don't open automatically (opensOnItsOwn), waiting to be accepted or ignored. */
  requests: Invite[];
  /** Why each pending invite hasn't gone through yet, by id. */
  trouble: Record<string, string>;
  /**
   * Pending invites paused after failing, by id. They show their trouble and
   * aren't checked again until a manual retry, a redelivery, or a stream
   * reconnect.
   */
  stuck: Record<string, true>;
  /** Invites the user dismissed, by id. They stay hidden if the syncer redelivers them after a failed ack. */
  dismissed: Record<string, true>;
  /** Remove a pending invite for good, even if the syncer sends it again. */
  dismiss: (id: string) => void;
  receive: (invite: Invite) => void;
  /** Adds a batch with a single state update. */
  receiveMany: (invites: Invite[]) => void;
  remove: (id: string) => void;
  /** Move a verified invite into requests, or update it if it is already there. */
  request: (invite: Invite) => void;
  /** Remove a request after it is accepted or ignored. */
  resolve: (id: string) => void;
  /** Set why an invite is held up, or clear it with null. */
  note: (id: string, why: string | null) => void;
  /** Pause checks on a pending invite. It stays listed with its trouble. */
  stick: (id: string) => void;
  /** Resume checks on an invite. */
  unstick: (id: string) => void;
  /** Resume checks on every paused invite. */
  unstickAll: () => void;
  clear: () => void;
}

export const useInvites = create<InvitesState>((set) => ({
  pending: [],
  requests: [],
  trouble: {},
  stuck: {},
  dismissed: {},
  dismiss: (id) => {
    useInvites.getState().remove(id);
    useInvites.setState((s) => ({ dismissed: { ...s.dismissed, [id]: true } }));
  },
  receive: (invite) => useInvites.getState().receiveMany([invite]),
  receiveMany: (invites) =>
    set((s) => {
      const known = new Set([...s.pending.map((p) => p.id), ...s.requests.map((r) => r.id)]);
      const fresh: Invite[] = [];
      let stuck: Record<string, true> | null = null;
      for (const invite of invites) {
        if (s.dismissed[invite.id]) continue;
        if (known.has(invite.id)) {
          // Redelivered while paused, so check it again.
          if (s.stuck[invite.id]) {
            stuck ??= { ...s.stuck };
            delete stuck[invite.id];
          }
          continue;
        }
        known.add(invite.id);
        fresh.push(invite);
      }
      if (fresh.length === 0 && !stuck) return s;
      return {
        ...(fresh.length > 0 ? { pending: [...s.pending, ...fresh] } : {}),
        ...(stuck ? { stuck } : {}),
      };
    }),
  remove: (id) =>
    set((s) => {
      const trouble = { ...s.trouble };
      delete trouble[id];
      const stuck = { ...s.stuck };
      delete stuck[id];
      return { pending: s.pending.filter((p) => p.id !== id), trouble, stuck };
    }),
  request: (invite) =>
    set((s) => {
      const stuck = { ...s.stuck };
      delete stuck[invite.id];
      return {
        pending: s.pending.filter((p) => p.id !== invite.id),
        // Replace an existing request in place so it picks up the new time.
        requests: s.requests.some((r) => r.id === invite.id)
          ? s.requests.map((r) => (r.id === invite.id ? invite : r))
          : [...s.requests, invite],
        stuck,
      };
    }),
  resolve: (id) =>
    set((s) => {
      const trouble = { ...s.trouble };
      delete trouble[id];
      return { requests: s.requests.filter((r) => r.id !== id), trouble };
    }),
  note: (id, why) =>
    set((s) => {
      const trouble = { ...s.trouble };
      if (why) trouble[id] = why;
      else delete trouble[id];
      return { trouble };
    }),
  stick: (id) =>
    set((s) => (s.pending.some((p) => p.id === id) && !s.stuck[id] ? { stuck: { ...s.stuck, [id]: true } } : s)),
  unstick: (id) =>
    set((s) => {
      if (!s.stuck[id]) return s;
      const stuck = { ...s.stuck };
      delete stuck[id];
      return { stuck };
    }),
  unstickAll: () => set((s) => (Object.keys(s.stuck).length === 0 ? s : { stuck: {} })),
  clear: () => set({ pending: [], requests: [], trouble: {}, stuck: {}, dismissed: {} }),
}));
