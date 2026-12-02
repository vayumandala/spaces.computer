"use client";

/**
 * Status of the live-update stream, shown in the Chat footer, Settings, and
 * the menu bar when the user needs to sign in again. Set by subscribeLive.
 */

import { create } from "zustand";

export type LiveState =
  | "off" // signed out, or nothing subscribed
  | "connecting"
  | "open"
  | "reconnecting"
  | "denied"; // the session can't get a token; the user must sign in again

interface LiveStatusState {
  state: LiveState;
  /** Last error message, when reconnecting or denied. */
  detail: string | null;
  /**
   * The account whose host refused a syncer token. Cleared once a token is
   * issued again, which takes a new sign-in. Kept across resubscribes so the
   * UI doesn't flicker.
   */
  refusedDid: string | null;
  /** Increments on each new refusal so state from an earlier one can be discarded. */
  refusal: number;
  set: (state: LiveState, detail?: string | null) => void;
  refuse: (did: string | null) => void;
}

/**
 * The stream's status as the Chat footer and Settings word it. `asked` is
 * false for a sign-in that never asks for the syncer grant (read-only, or
 * a host without spaces). It has no stream, and that is not a fault.
 */
export function liveLabel(state: LiveState, asked: boolean): string {
  if (!asked || state === "denied") return "live updates off";
  if (state === "open") return "live";
  return state === "off" ? "not connected" : state;
}

export const useLiveStatus = create<LiveStatusState>((set) => ({
  state: "off",
  detail: null,
  refusedDid: null,
  refusal: 0,
  set: (state, detail = null) => set({ state, detail }),
  // A repeat refusal for the same account (from a resubscribe) isn't counted.
  refuse: (did) => set((s) => (s.refusedDid === did ? s : { refusedDid: did, refusal: s.refusal + 1 })),
}));
