"use client";

/**
 * Session metadata, persisted to localStorage with Zustand. Supports several
 * accounts through sessions[] and activeSessionDid. Tokens are stored
 * separately by the OAuth library in IndexedDB.
 */

import { useEffect, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { AUTH_STORAGE_KEY } from "@/lib/auth/constants";
import type { AuthSession } from "@/lib/auth/types";

interface AuthState {
  sessions: AuthSession[];
  activeSessionDid: string | null;
  addSession: (session: AuthSession) => void;
  updateSession: (did: string, patch: Partial<AuthSession>) => void;
  removeSession: (did: string) => void;
  setActiveSession: (did: string) => void;
}

/**
 * True while applying another tab's session list. Writing it back would
 * make the tabs echo the change to each other forever.
 */
let applyingRemote = false;

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      sessions: [],
      activeSessionDid: null,
      addSession: (session) =>
        set((state) => ({
          sessions: [
            ...state.sessions.filter((s) => s.did !== session.did),
            session,
          ],
          activeSessionDid: session.did,
        })),
      updateSession: (did, patch) =>
        set((state) => ({
          sessions: state.sessions.map((s) =>
            s.did === did ? { ...s, ...patch } : s,
          ),
        })),
      removeSession: (did) =>
        set((state) => {
          const sessions = state.sessions.filter((s) => s.did !== did);
          return {
            sessions,
            activeSessionDid:
              state.activeSessionDid === did
                ? (sessions[0]?.did ?? null)
                : state.activeSessionDid,
          };
        }),
      setActiveSession: (did) => set({ activeSessionDid: did }),
    }),
    {
      name: AUTH_STORAGE_KEY,
      version: 1,
      // localStorage is read inside this callback so that on the server, or
      // with storage blocked, nothing is persisted.
      storage: createJSONStorage(() => {
        const ls = window.localStorage;
        return {
          getItem: (name) => ls.getItem(name),
          setItem: (name, value) => {
            if (!applyingRemote) ls.setItem(name, value);
          },
          removeItem: (name) => ls.removeItem(name),
        };
      }),
      // v0 -> v1: v0 sessions were demo sessions and must not rehydrate as
      // real sign-ins.
      migrate: (persisted) => {
        const state = persisted as {
          sessions?: AuthSession[];
          activeSessionDid?: string | null;
        };
        const sessions = (state.sessions ?? []).filter(
          (s) =>
            s.handle !== "demo.spaces.computer" &&
            !s.did.startsWith("did:plc:demoaccount"),
        );
        return {
          ...state,
          sessions,
          activeSessionDid: sessions.some((s) => s.did === state.activeSessionDid)
            ? state.activeSessionDid
            : (sessions[0]?.did ?? null),
        };
      },
    },
  ),
);

/**
 * Returns null on the server and the first client render, then the persisted
 * session after mount. This keeps session-dependent components from
 * mismatching their server HTML.
 */
export function useActiveSession(): AuthSession | null {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const sessions = useAuthStore((s) => s.sessions);
  const active = useAuthStore((s) => s.activeSessionDid);
  if (!mounted) return null;
  return sessions.find((s) => s.did === active) ?? null;
}


/**
 * Merges another tab's session list into this tab's state. The stored list
 * wins, and this tab keeps its active account if it is still in the list.
 */
export function mergeStoredSessions(
  current: { sessions: AuthSession[]; activeSessionDid: string | null },
  stored: { sessions?: AuthSession[] } | null | undefined,
): { sessions: AuthSession[]; activeSessionDid: string | null } {
  if (!stored || !Array.isArray(stored.sessions)) return current;
  const sessions = stored.sessions;
  const active = sessions.some((s) => s.did === current.activeSessionDid)
    ? current.activeSessionDid
    : (sessions[0]?.did ?? null);
  return { sessions, activeSessionDid: active };
}

/**
 * Applies the raw stored session list to this tab. It runs synchronously so
 * nothing can change this tab's accounts between the read and the apply.
 * `onLeave` runs before the switch if the active account is no longer in
 * the list.
 */
export function applyStoredSessions(raw: string | null, onLeave: (did: string, last: boolean) => void): void {
  const parsed = raw ? (JSON.parse(raw) as { state?: { sessions?: AuthSession[] } }) : null;
  const state = useAuthStore.getState();
  const merged = mergeStoredSessions(state, parsed?.state ?? { sessions: [] });
  if (JSON.stringify(merged.sessions) === JSON.stringify(state.sessions)) return;
  // The active account signed out in another tab. Leave it like an account
  // switch: close windows and drop its caches. Unsaved drafts stay stashed
  // for that account (held-drafts.ts).
  if (state.activeSessionDid && merged.activeSessionDid !== state.activeSessionDid) {
    onLeave(state.activeSessionDid, merged.sessions.length === 0);
  }
  applyingRemote = true;
  try {
    useAuthStore.setState(merged);
  } finally {
    applyingRemote = false;
  }
}

/** Keeps this tab's session list and private caches in sync with another tab's sign-out. */
export function watchStoredSessions(queryClient: QueryClient): () => void {
  let watching = true;
  const sync = async () => {
    try {
      const read = () => window.localStorage.getItem(AUTH_STORAGE_KEY);
      // On mount the store usually already matches storage.
      if (!(useAuthStore.getState().sessions.length || read())) return;
      const [{ useWindows }, { forgetAccountCaches }] = await Promise.all([
        import("@/stores/windows"),
        import("@/lib/auth/end-session"),
      ]);
      if (!watching) return;
      // Read after the imports so a sign-in that just finished isn't overwritten.
      applyStoredSessions(read(), (left, last) => {
        useWindows.getState().closeAll();
        forgetAccountCaches(left, last);
        queryClient.clear();
      });
    } catch {
      // Storage unavailable or unreadable. Keep this tab's list.
    }
  };
  const onStorage = (e: StorageEvent) => {
    if ((e.key === AUTH_STORAGE_KEY || e.key === null) && e.storageArea === window.localStorage) void sync();
  };
  window.addEventListener("storage", onStorage);
  // Also catch a change between store hydration and mounting the provider.
  void sync();
  return () => {
    watching = false;
    window.removeEventListener("storage", onStorage);
  };
}
