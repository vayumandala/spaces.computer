"use client";

import { create } from "zustand";
import type { NoteAutomation, NoteReceipt } from "@/lib/spaces/note-processing";

export interface NoteAutomationState {
  config?: NoteAutomation;
  receipts: Record<string, NoteReceipt>;
  running: boolean;
  saving: boolean;
  error: string | null;
  retry: number;
}

export const EMPTY_NOTE_AUTOMATION: NoteAutomationState = {
  receipts: {}, running: false, saving: false, error: null, retry: 0,
};

/** Ephemeral display state only. Settings and receipts live in the home space. */
export const useNoteAutomation = create<{
  accounts: Record<string, NoteAutomationState>;
  patch: (did: string, patch: Partial<NoteAutomationState>) => void;
  received: (did: string, receipt: NoteReceipt) => void;
  retry: (did: string) => void;
}>((set) => ({
  accounts: {},
  patch: (did, patch) => set((s) => ({ accounts: {
    ...s.accounts, [did]: { ...(s.accounts[did] ?? EMPTY_NOTE_AUTOMATION), ...patch },
  } })),
  received: (did, receipt) => set((s) => {
    const state = s.accounts[did] ?? EMPTY_NOTE_AUTOMATION;
    return { accounts: { ...s.accounts, [did]: {
      ...state, receipts: { ...state.receipts, [receipt.source]: receipt },
    } } };
  }),
  retry: (did) => set((s) => {
    const state = s.accounts[did] ?? EMPTY_NOTE_AUTOMATION;
    return { accounts: { ...s.accounts, [did]: { ...state, error: null, retry: state.retry + 1 } } };
  }),
}));
