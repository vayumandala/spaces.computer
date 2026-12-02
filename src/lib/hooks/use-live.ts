"use client";

/**
 * Subscribes open spaces to the syncer's event stream and refetches a space
 * when one of its writers commits. The stream also carries chat invites, so
 * it stays open even when no spaces are watched.
 */

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { subscribeLive } from "@/lib/spaces/live";
import { useInvites } from "@/stores/invites";
import { useAuthStore } from "@/stores/auth";

/** Invite frames are batched into the store after this delay. */
const INVITE_BATCH_MS = 50;

/** Minimum time between refetches of a space. */
const REFETCH_GAP_MS = 2_000;
/** Minimum time between desktop signals for a space. */
const SIGNAL_GAP_MS = 5_000;

/**
 * Rate-limits work triggered by notices. Per space, one refetch runs at a
 * time with at most one queued, spaced at least REFETCH_GAP_MS apart.
 * `signal` fires at most once per SIGNAL_GAP_MS.
 */
export function createNoticeGate(
  refetch: (space: string) => void | Promise<unknown>,
  signal: (space: string, repo: string | null, repoRev: string | null) => void,
) {
  interface State { running: boolean; queued: boolean; timer: ReturnType<typeof setTimeout> | null; lastRun: number }
  const states = new Map<string, State>();
  const signaled = new Map<string, number>();
  let disposed = false;
  const stateOf = (space: string) => {
    let st = states.get(space);
    if (!st) states.set(space, (st = { running: false, queued: false, timer: null, lastRun: -Infinity }));
    return st;
  };
  const run = (space: string, st: State) => {
    st.timer = null;
    st.queued = false;
    st.running = true;
    st.lastRun = Date.now();
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(refetch(space));
    } catch {
      pending = Promise.resolve();
    }
    void pending
      .catch(() => {})
      .finally(() => {
        st.running = false;
        if (st.queued && !disposed) start(space, st);
      });
  };
  const start = (space: string, st: State) => {
    if (st.timer) return;
    const wait = st.lastRun + REFETCH_GAP_MS - Date.now();
    if (wait <= 0) run(space, st);
    else st.timer = setTimeout(() => run(space, st), wait);
  };
  return {
    refetch(space: string) {
      const st = stateOf(space);
      if (st.running) st.queued = true;
      else start(space, st);
    },
    signal(space: string, repo: string | null, repoRev: string | null) {
      const now = Date.now();
      const last = signaled.get(space);
      if (last !== undefined && now - last >= 0 && now - last < SIGNAL_GAP_MS) return;
      signaled.set(space, now);
      signal(space, repo, repoRev);
    },
    dispose() {
      disposed = true;
      for (const st of states.values()) if (st.timer) clearTimeout(st.timer);
      states.clear();
      signaled.clear();
    },
  };
}

/** The watched set to connect with. Uses the settled set unless it belongs to another account. */
export function watchedKey(settled: { did: string | null; key: string }, did: string | null, key: string): string {
  return settled.did === did ? settled.key : key;
}

/**
 * @param onWrite Called for a write notice after the refetch is queued,
 *   with the space and the writer's DID, unless the space signaled in the
 *   last few seconds. The desktop uses it to open a chat window when the
 *   other person writes.
 */
export function useLiveSpaces(
  did: string | null,
  spaces: string[],
  onWrite?: (space: string, repo: string | null, repoRev: string | null) => void,
) {
  const queryClient = useQueryClient();
  const onWriteRef = useRef(onWrite);
  onWriteRef.current = onWrite;
  // Keep the given order (open windows, then home, then chats). The syncer
  // caps how many spaces it accepts, so the ones in use come first.
  const key = [...new Set(spaces.filter(Boolean))].join("\n");
  // The watched set changes whenever a window opens or closes, and each
  // change needs a new connection, so debounce it. The first connection and
  // a sign-in connect immediately. The settled set is tied to its account so
  // one account's spaces are not requested under another.
  const [settled, setSettled] = useState({ did, key });
  const settledKey = watchedKey(settled, did, key);
  useEffect(() => {
    if (settled.did === did && settled.key === key) return;
    if (settled.did !== did || !settled.key) {
      setSettled({ did, key });
      return;
    }
    const t = setTimeout(() => setSettled({ did, key }), 1_500);
    return () => clearTimeout(t);
  }, [did, key, settled]);
  // A deletion refetches my whole space list, so deletions share one gate.
  // An in-flight read finishes and one more runs after it, since the first
  // may have started before the deletion. The gate is per account, so
  // changing the watched spaces doesn't drop a queued read.
  const mySpacesGate = useRef<ReturnType<typeof createNoticeGate> | null>(null);
  useEffect(() => {
    const key = ["my-spaces", did];
    const gate = createNoticeGate(async () => {
      if (queryClient.isFetching({ queryKey: key }) > 0) {
        await queryClient.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
      }
      await queryClient.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
    }, () => {});
    mySpacesGate.current = gate;
    return () => {
      gate.dispose();
      if (mySpacesGate.current === gate) mySpacesGate.current = null;
    };
  }, [did, queryClient]);
  useEffect(() => {
    if (!did) return;
    const watched = settledKey ? settledKey.split("\n") : [];
    /** Invite frames received since the last flush, and the pending flush timer. */
    const arriving: { id: string; from: string; space: string; at: number }[] = [];
    let flush: ReturnType<typeof setTimeout> | null = null;
    const refetchSpace = (space: string) =>
      queryClient.invalidateQueries({
        predicate: (q) =>
          (q.queryKey[0] === "space-access" && q.queryKey[2] === space) ||
          (q.queryKey[0] === "space-contents" && q.queryKey[1] === space) ||
          (q.queryKey[0] === "chat-peers" && q.queryKey[2] === space) ||
          (q.queryKey[0] === "chat-messages" && q.queryKey[1] === space),
      });
    const notices = createNoticeGate(refetchSpace, (space, repo, repoRev) => onWriteRef.current?.(space, repo, repoRev));
    const unsubscribe = subscribeLive(did, watched, (event) => {
      // "hello" arrives on every (re)connect. Delivery is best effort with no
      // replay, so writes made while disconnected were missed. Refetch every
      // watched space.
      if (event.kind === "hello") {
        // The syncer resends held invites on connect, so retry the ones this
        // desktop gave up on.
        if (useAuthStore.getState().activeSessionDid === did) useInvites.getState().unstickAll();
        for (const space of watched) notices.refetch(space);
        return;
      }
      // Invites are unverified until the invite handler checks them with the
      // space host. A backlog replay can send thousands of frames at once,
      // so they are batched into the store in one update.
      if (event.kind === "invite") {
        const { id, from, space, at } = event;
        if (
          typeof id === "string" &&
          typeof from === "string" &&
          typeof space === "string" &&
          typeof at === "number"
        ) {
          arriving.push({ id, from, space, at });
          if (flush === null) {
            flush = setTimeout(() => {
              flush = null;
              const batch = arriving.splice(0);
              // Drop the batch if a different account is now active.
              if (useAuthStore.getState().activeSessionDid === did) useInvites.getState().receiveMany(batch);
            }, INVITE_BATCH_MS);
          }
        }
        return;
      }
      const space = event.space;
      if (!space) return;
      notices.refetch(space);
      if (event.kind === "deleted") mySpacesGate.current?.refetch("my-spaces");
      // Skip your own writes. They open nothing and would use up the signal gap.
      if (event.kind === "write" && event.repo !== did) notices.signal(space, event.repo ?? null, event.repoRev ?? null);
    });
    return () => {
      // Flush pending invites before unsubscribing, but only for the same
      // account. On an account switch the invite handler has already cleared
      // the old account's invites, and these belong to it.
      if (flush !== null) {
        clearTimeout(flush);
        flush = null;
        const batch = arriving.splice(0);
        if (batch.length > 0 && useAuthStore.getState().activeSessionDid === did) {
          useInvites.getState().receiveMany(batch);
        }
      }
      unsubscribe();
      notices.dispose();
    };
  }, [did, settledKey, queryClient]);
}
